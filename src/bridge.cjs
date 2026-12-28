// Ponte entre a IA que roda no computador e o Juvya da nuvem: um servidor MCP
// (HTTP) que só atende este computador (127.0.0.1). Cada execução ganha uma chave
// própria, que morre com ela. O login do usuário nunca chega ao CLI: quem fala com
// a nuvem é o processo do app.
const http = require("node:http");
const { randomBytes, timingSafeEqual } = require("node:crypto");

const MAX_BODY = 2_000_000;
const PROTOCOL = "2025-06-18";

const sameKey = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on("data", (d) => {
      size += d.length;
      if (size > MAX_BODY) {
        reject(new Error("grande demais"));
        req.destroy();
      } else parts.push(d);
    });
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", reject);
  });
}

/** Resposta a uma mensagem do protocolo; null = notificação (sem resposta). */
async function answer(message, session) {
  const { id, method, params } = message ?? {};
  if (id === undefined || id === null) return null;
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  if (method === "initialize")
    return ok({
      protocolVersion: params?.protocolVersion || PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: { name: "jurix", version: "1" },
    });
  if (method === "ping") return ok({});
  if (method === "tools/list")
    return ok({
      tools: session.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.parameters,
      })),
    });
  if (method === "tools/call") {
    const known = session.tools.some((t) => t.name === params?.name);
    try {
      if (!known) throw new Error("Ferramenta indisponível para este agente.");
      const text = await session.call(params.name, params.arguments ?? {});
      return ok({ content: [{ type: "text", text }] });
    } catch (e) {
      return ok({ content: [{ type: "text", text: e.message }], isError: true });
    }
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Método desconhecido." } };
}

/**
 * open({ tools, call }) → { url, key, close }: uma sessão por execução.
 * tools: [{ name, description, parameters }]; call(nome, argumentos) → texto.
 */
function createBridge() {
  const sessions = new Map(); // id público (no caminho) → { key, tools, call }
  let ready = null;

  const server = http.createServer(async (req, res) => {
    const end = (status, body) => {
      res.writeHead(status, body ? { "Content-Type": "application/json" } : {});
      res.end(body ? JSON.stringify(body) : undefined);
    };
    try {
      // Página aberta no navegador não fala com a ponte (DNS rebinding / CSRF).
      if (req.headers.origin || !/^127\.0\.0\.1:\d+$/.test(req.headers.host || "")) return end(403);
      const session = sessions.get((req.url || "").match(/^\/mcp\/([\w-]+)$/)?.[1]);
      const key = (req.headers.authorization || "").replace(/^Bearer /i, "");
      if (!session || !sameKey(key, session.key)) return end(401);
      if (req.method !== "POST") return end(405);
      const body = JSON.parse(await readBody(req));
      const replies = (
        await Promise.all((Array.isArray(body) ? body : [body]).map((m) => answer(m, session)))
      ).filter(Boolean);
      if (replies.length === 0) return end(202);
      return end(200, Array.isArray(body) ? replies : replies[0]);
    } catch {
      return end(400);
    }
  });

  const listen = () =>
    (ready ??= new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.unref();
        resolve(server.address().port);
      });
    }));

  return {
    async open({ tools, call }) {
      const port = await listen();
      const id = randomBytes(9).toString("base64url");
      const key = randomBytes(24).toString("base64url");
      sessions.set(id, { key, tools, call });
      return { url: `http://127.0.0.1:${port}/mcp/${id}`, key, close: () => sessions.delete(id) };
    },
    stop: () => server.close(),
  };
}

module.exports = { createBridge };
