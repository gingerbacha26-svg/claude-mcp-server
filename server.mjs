import crypto from "node:crypto";
import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const GITHUB_API_BASE = (process.env.GITHUB_API_BASE ?? "https://api.github.com").replace(/\/$/, "");
const GITHUB_TOKEN = process.env.GITHUB_TOKEN?.trim() || "";
const GITHUB_OWNER = process.env.GITHUB_OWNER?.trim() || "";
const GITHUB_REPO = process.env.GITHUB_REPO?.trim() || "";
const GITHUB_BRANCH = process.env.GITHUB_BRANCH?.trim() || "main";
const API_KEY = (process.env.MCP_API_KEY || process.env.MCP_AUTH_TOKEN || "").trim();
const PORT = Number.parseInt(process.env.PORT ?? "3000", 10);

function checkGitHubConfig() {
  const missing = [];
  if (!GITHUB_TOKEN) missing.push("GITHUB_TOKEN");
  if (!GITHUB_OWNER) missing.push("GITHUB_OWNER");
  if (!GITHUB_REPO) missing.push("GITHUB_REPO");
  if (missing.length > 0) {
    throw new Error(
      `Missing Render environment variables: ${missing.join(", ")}. Add them in Render → Environment.`,
    );
  }
}

function encodeRepoPath(filePath) {
  return filePath
    .replace(/^\/+/, "")
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
}

async function ghRequest(endpoint, options = {}) {
  checkGitHubConfig();
  const res = await fetch(`${GITHUB_API_BASE}${endpoint}`, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      "User-Agent": "claude-mcp-github-bridge",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers ?? {}),
    },
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text };
  }
  return { ok: res.ok, status: res.status, data };
}

function createMcpServer() {
  const server = new McpServer({ name: "claude-3d-github-bridge", version: "2.0.0" });

  server.registerTool(
    "ping",
    {
      title: "Ping Server",
      description: "Checks that the MCP server is awake and shows whether GitHub bridge env vars are configured.",
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const configured = Boolean(GITHUB_TOKEN && GITHUB_OWNER && GITHUB_REPO);
      const repo = configured ? `${GITHUB_OWNER}/${GITHUB_REPO}@${GITHUB_BRANCH}` : "NOT CONFIGURED";
      return {
        content: [{ type: "text", text: `pong — GitHub bridge: ${repo}` }],
      };
    },
  );

  server.registerTool(
    "list_files",
    {
      title: "List Repo Files",
      description: "Lists files and folders in the shared 3D project GitHub repository (keeps token usage tiny).",
      inputSchema: {
        path: z.string().default("").describe("Folder path inside the repo (leave empty for root)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ path: dirPath }) => {
      try {
        const encoded = encodeRepoPath(dirPath);
        const suffix = encoded ? `/${encoded}` : "";
        const { ok, status, data } = await ghRequest(
          `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents${suffix}?ref=${encodeURIComponent(GITHUB_BRANCH)}`,
        );
        if (!ok) {
          return { isError: true, content: [{ type: "text", text: `GitHub error (${status}): ${data?.message ?? "Unknown error"}` }] };
        }
        const items = Array.isArray(data) ? data : [data];
        const lines = items.map((item) =>
          item.type === "dir" ? `📁 ${item.path}/` : `📄 ${item.path} (${item.size ?? 0} bytes)`,
        );
        return { content: [{ type: "text", text: lines.join("\n") || "(empty folder)" }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: String(err.message ?? err) }] };
      }
    },
  );

  server.registerTool(
    "read_file",
    {
      title: "Read Repo File",
      description: "Reads a single text file from the shared GitHub repo (e.g., a storyboard, scene spec, or Three.js file).",
      inputSchema: {
        path: z.string().min(1).describe("File path inside the repo, e.g. 'briefs/scene-01.md'."),
        maxChars: z.number().int().min(200).max(50000).default(12000).describe("Max characters to return to save Claude tokens."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ path: filePath, maxChars }) => {
      try {
        const encoded = encodeRepoPath(filePath);
        const { ok, status, data } = await ghRequest(
          `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${encoded}?ref=${encodeURIComponent(GITHUB_BRANCH)}`,
        );
        if (!ok) {
          return { isError: true, content: [{ type: "text", text: `GitHub error (${status}): ${data?.message ?? "Not found"}` }] };
        }
        if (Array.isArray(data) || !data?.content) {
          return { isError: true, content: [{ type: "text", text: `"${filePath}" is a directory or has no text content.` }] };
        }
        const decoded = Buffer.from(data.content, "base64").toString("utf8");
        const truncated = decoded.length > maxChars
          ? `${decoded.slice(0, maxChars)}\n\n... [truncated ${decoded.length - maxChars} chars to save tokens]`
          : decoded;
        return { content: [{ type: "text", text: truncated }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: String(err.message ?? err) }] };
      }
    },
  );

  server.registerTool(
    "write_file",
    {
      title: "Write Repo File",
      description: "Creates or updates a file in the shared GitHub repo (e.g., save a scene brief, storyboard, or feedback for Antigravity).",
      inputSchema: {
        path: z.string().min(1).describe("File path inside the repo, e.g. 'briefs/scene-01.md'."),
        content: z.string().describe("Full text content to save."),
        commitMessage: z.string().optional().describe("Short commit message."),
      },
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ path: filePath, content, commitMessage }) => {
      try {
        const encoded = encodeRepoPath(filePath);
        const existing = await ghRequest(
          `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${encoded}?ref=${encodeURIComponent(GITHUB_BRANCH)}`,
        );
        const sha = existing.ok && !Array.isArray(existing.data) ? existing.data?.sha : undefined;

        const { ok, status, data } = await ghRequest(
          `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${encoded}`,
          {
            method: "PUT",
            body: JSON.stringify({
              message: commitMessage?.trim() || `Update ${filePath} from Claude`,
              content: Buffer.from(content, "utf8").toString("base64"),
              branch: GITHUB_BRANCH,
              ...(sha ? { sha } : {}),
            }),
          },
        );
        if (!ok) {
          return { isError: true, content: [{ type: "text", text: `GitHub write error (${status}): ${data?.message ?? "Failed"}` }] };
        }
        const shortSha = data?.commit?.sha?.slice(0, 7) ?? "ok";
        return {
          content: [{ type: "text", text: `Saved "${filePath}" to ${GITHUB_OWNER}/${GITHUB_REPO}@${GITHUB_BRANCH} (commit ${shortSha}).` }],
        };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: String(err.message ?? err) }] };
      }
    },
  );

  server.registerTool(
    "list_commits",
    {
      title: "List Recent Commits",
      description: "Shows the latest commits so Claude can see what Antigravity recently built without reading full files.",
      inputSchema: {
        limit: z.number().int().min(1).max(20).default(5),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ limit }) => {
      try {
        const { ok, status, data } = await ghRequest(
          `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/commits?sha=${encodeURIComponent(GITHUB_BRANCH)}&per_page=${limit}`,
        );
        if (!ok || !Array.isArray(data)) {
          return { isError: true, content: [{ type: "text", text: `GitHub error (${status}): ${data?.message ?? "Failed"}` }] };
        }
        const lines = data.map((c) => {
          const sha = c.sha?.slice(0, 7) ?? "";
          const msg = (c.commit?.message ?? "").split("\n")[0];
          const date = c.commit?.author?.date ?? "";
          return `- \`${sha}\` ${msg} (${date})`;
        });
        return { content: [{ type: "text", text: lines.join("\n") || "No commits yet." }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: String(err.message ?? err) }] };
      }
    },
  );

  return server;
}

function authorized(req) {
  if (!API_KEY) return true;
  const headerKey =
    (typeof req.headers["x-api-key"] === "string" && req.headers["x-api-key"].trim()) ||
    (typeof req.headers.authorization === "string" && req.headers.authorization.startsWith("Bearer ")
      ? req.headers.authorization.slice(7).trim()
      : "");
  if (!headerKey) return false;
  const a = Buffer.from(headerKey, "utf8");
  const b = Buffer.from(API_KEY, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, x-api-key, Mcp-Session-Id, MCP-Protocol-Version");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");

  const url = new URL(req.url ?? "/", "http://localhost");
  const method = req.method?.toUpperCase() ?? "GET";

  if (method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  if (url.pathname === "/" || url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        status: "ok",
        server: "claude-3d-github-bridge",
        mcpEndpoint: "/mcp",
        githubConfigured: Boolean(GITHUB_TOKEN && GITHUB_OWNER && GITHUB_REPO),
        apiKeyRequired: Boolean(API_KEY),
      }),
    );
    return;
  }

  if (url.pathname !== "/mcp") {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found. Use POST /mcp or GET /health." }));
    return;
  }

  if (!authorized(req)) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null }));
    return;
  }

  if (method !== "POST") {
    res.writeHead(405, { "Content-Type": "application/json", Allow: "POST, OPTIONS" });
    res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }));
    return;
  }

  const mcp = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { void transport.close(); void mcp.close(); });

  try {
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  } catch (err) {
    console.error("[claude-3d-github-bridge] Error:", err);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null }));
    }
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[claude-3d-github-bridge] Listening on http://0.0.0.0:${PORT}/mcp`);
});
