import crypto from "node:crypto";
import http from "node:http";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const notes = new Map();

function createMcpServer() {
  const server = new McpServer({ name: "claude-mcp-server", version: "1.0.0" });

  server.registerTool(
    "ping",
    {
      title: "Ping Server",
      description: "Checks that the remote MCP server is reachable from Claude.",
      inputSchema: { message: z.string().optional().describe("Optional message to echo back.") },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ message }) => ({
      content: [{ type: "text", text: message ? `pong: ${message}` : "pong" }],
    }),
  );

  server.registerTool(
    "get_current_time",
    {
      title: "Get Current Time",
      description: "Returns the current date and time in an IANA timezone (default UTC).",
      inputSchema: { timezone: z.string().default("UTC") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      try {
        const formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: timezone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(new Date());
        return { content: [{ type: "text", text: `${formatted} (${timezone})` }] };
      } catch {
        return { isError: true, content: [{ type: "text", text: `Invalid timezone: "${timezone}"` }] };
      }
    },
  );

  server.registerTool(
    "save_note",
    {
      title: "Save Note",
      description: "Saves or updates a note by ID.",
      inputSchema: {
        id: z.string().min(1).regex(/^[a-zA-Z0-9_-]+$/),
        title: z.string().min(1),
        content: z.string(),
      },
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id, title, content }) => {
      const note = { id, title, content, updatedAt: new Date().toISOString() };
      notes.set(id, note);
      return { content: [{ type: "text", text: `Saved note "${title}" (id: ${id}).` }] };
    },
  );

  server.registerTool(
    "list_notes",
    {
      title: "List Notes",
      description: "Lists all saved notes.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const all = Array.from(notes.values());
      if (all.length === 0) return { content: [{ type: "text", text: "No notes saved yet." }] };
      return {
        content: [{ type: "text", text: all.map((n) => `- **${n.title}** (\`${n.id}\`): ${n.content}`).join("\n") }],
      };
    },
  );

  server.registerResource(
    "note",
    new ResourceTemplate("notes://{id}", {
      list: async () => ({
        resources: Array.from(notes.values()).map((n) => ({
          uri: `notes://${n.id}`,
          name: n.title,
          mimeType: "text/markdown",
        })),
      }),
    }),
    { title: "Saved Note", description: "Reads a saved note by ID.", mimeType: "text/markdown" },
    async (uri, { id }) => {
      const note = notes.get(Array.isArray(id) ? id[0] : id);
      return {
        contents: [{
          uri: uri.href,
          mimeType: "text/markdown",
          text: note ? `# ${note.title}\n\n${note.content}\n` : "Note not found.",
        }],
      };
    },
  );

  return server;
}

const authToken = process.env.MCP_AUTH_TOKEN?.trim() || undefined;
const port = Number.parseInt(process.env.PORT ?? "3000", 10);

function authorized(req) {
  if (!authToken) return true;
  const h = req.headers.authorization;
  if (!h || !h.startsWith("Bearer ")) return false;
  const a = Buffer.from(h.slice(7).trim(), "utf8");
  const b = Buffer.from(authToken, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");

  const url = new URL(req.url ?? "/", "http://localhost");
  const method = req.method?.toUpperCase() ?? "GET";

  if (method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  if (url.pathname === "/" || url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", server: "claude-mcp-server", mcpEndpoint: "/mcp" }));
    return;
  }

  if (url.pathname !== "/mcp") {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found. Use POST /mcp or GET /health." }));
    return;
  }

  if (!authorized(req)) {
    res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": 'Bearer realm="mcp"' });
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
    console.error("[claude-mcp-server] Error:", err);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null }));
    }
  }
});

server.listen(port, "0.0.0.0", () => {
  console.log(`[claude-mcp-server] Listening on http://0.0.0.0:${port}/mcp`);
});
