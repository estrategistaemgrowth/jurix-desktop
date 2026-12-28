// Conexões do advogado com outros sistemas por MCP (Notion, Google, etc.). O Jurix
// é quem conversa com elas: a chave de acesso fica cifrada neste computador, nunca
// vai para a nuvem do Jurix nem para a IA, que só vê as ferramentas liberadas.
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join, dirname } = require("node:path");
const { cleanEnv } = require("./engines.cjs");

const MCP_REMOTE = "mcp-remote@0.20.0"; // endereço https → programa local, com login no navegador
const START_TIMEOUT_MS = 120_000; // a 1ª vez baixa o programa e pode pedir login
const CALL_TIMEOUT_MS = 120_000;
const MAX_CONNECTIONS = 10;
const MAX_TEXT = 60_000;

/**
 * Cadastro digitado na tela → { name, command, args } | { name, url }; lança erro
 * explicado. Programa local: só npx/uvx, sem shell, então nada de "&&" ou "|".
 */
function parseConnection({ name, target, token }) {
  const label = String(name || "").trim().slice(0, 40);
  const value = String(target || "").trim();
  if (label.length < 2) throw new Error("Dê um nome para a conexão.");
  const secret = String(token || "").trim();
  if (/[\r\n]/.test(secret) || secret.length > 4000) throw new Error("A chave de acesso não parece certa.");
  if (/^https?:\/\//i.test(value)) {
    let url;
    try {
      url = new URL(value);
    } catch {
      throw new Error("O endereço não parece certo.");
    }
    if (url.protocol !== "https:") throw new Error("Use um endereço que comece com https://.");
    if (url.username || url.password) throw new Error("Coloque a chave no campo de chave, não no endereço.");
    return { name: label, url: url.href, token: secret || null };
  }
  const parts = (value.match(/"[^"]*"|\S+/g) || []).map((p) => p.replace(/^"|"$/g, ""));
  if (!["npx", "uvx"].includes(parts[0]) || parts.length < 2)
    throw new Error("Cole o endereço https:// da conexão ou o comando dela, que começa com npx ou uvx.");
  if (/[&|;<>^%!`$\r\n]/.test(value)) throw new Error("O comando tem caracteres que não são aceitos.");
  return { name: label, command: parts[0], args: parts.slice(1, 40), token: secret || null };
}

/** Cliente MCP por entrada e saída do programa (uma mensagem JSON por linha). */
function openClient({ cmd, args, env }) {
  const p = spawn(cmd, args, { env, windowsHide: true });
  const waiting = new Map();
  let seq = 0;
  let buffer = "";
  let tail = "";
  const failAll = (message) => {
    for (const { reject } of waiting.values()) reject(new Error(message));
    waiting.clear();
  };
  p.stdout.on("data", (d) => {
    buffer += d;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue; // aviso do programa, não é mensagem
      }
      const pending = waiting.get(m.id);
      if (!pending || m.method) continue;
      waiting.delete(m.id);
      if (m.error) pending.reject(new Error(String(m.error.message || "erro").slice(0, 400)));
      else pending.resolve(m.result);
    }
  });
  p.stderr.on("data", (d) => (tail = (tail + d).slice(-600)));
  p.stdin.on("error", () => {});
  p.on("error", (e) => failAll(e.message));
  p.on("close", () => failAll(tail.trim().split("\n").pop() || "A conexão fechou."));
  const send = (message) => p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const request = (method, params, timeoutMs) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error("A conexão demorou demais para responder."));
      }, timeoutMs);
      const settle = (fn) => (v) => (clearTimeout(timer), fn(v));
      waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
      send({ id, method, params });
    });
  return {
    async start() {
      await request(
        "initialize",
        { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "jurix", version: "1" } },
        START_TIMEOUT_MS,
      );
      send({ method: "notifications/initialized" });
      const { tools = [] } = await request("tools/list", {}, CALL_TIMEOUT_MS);
      return tools;
    },
    call: (name, args) => request("tools/call", { name, arguments: args }, CALL_TIMEOUT_MS),
    close: () => p.kill(),
  };
}

const slug = (s) => s.normalize("NFD").replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_|_$/g, "").toLowerCase().slice(0, 20) || "conexao";

/** safe: safeStorage do Electron ({ encrypt(texto) → base64, decrypt }). */
function createConnections({ file, safe, runtime, open = openClient }) {
  const load = () => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return [];
    }
  };
  const save = (list) => writeFileSync(file, JSON.stringify(list), { mode: 0o600 });
  const publicView = ({ token, ...c }) => ({ ...c, hasToken: Boolean(token) });

  async function client(c) {
    const node = await runtime.node();
    const token = c.token ? safe.decrypt(c.token) : null;
    // Programa de fora não recebe as chaves de IA que estiverem no ambiente.
    // ponytail: "npx pacote" sem versão baixa a mais nova a cada execução (o padrão do
    // ecossistema MCP); fixar a versão ao conectar se alguém precisar dessa garantia.
    const env = { ...cleanEnv(), PATH: runtime.path() };
    delete env.Path;
    let args = c.args;
    if (c.url) {
      args = ["-y", MCP_REMOTE, c.url];
      if (token) {
        // Pelo ambiente: na linha de comando qualquer programa do computador veria a chave.
        env.JURIX_MCP_AUTH = `Bearer ${token}`;
        args.push("--header", "Authorization:${JURIX_MCP_AUTH}");
      }
    } else if (token) env.API_KEY = token;
    if (c.command === "uvx") return open({ cmd: "uvx", args, env });
    // npx direto pelo Node: no Windows o npx.cmd exigiria um shell.
    const cli = node && [join(dirname(node), "node_modules", "npm", "bin", "npx-cli.js"), join(dirname(node), "..", "lib", "node_modules", "npm", "bin", "npx-cli.js")].find((f) => existsSync(f));
    if (!cli) throw new Error("Prepare o computador para os agentes antes de conectar.");
    return open({ cmd: node, args: [cli, ...(args[0] === "-y" ? args : ["-y", ...args])], env });
  }

  const allowed = (c, tools) => tools.filter((t) => !c.readOnly || t.annotations?.readOnlyHint === true);

  return {
    list: () => load().map(publicView),
    /** Só salva se abrir de verdade: o advogado vê na hora se funciona. */
    async add(input) {
      const list = load();
      if (list.length >= MAX_CONNECTIONS) throw new Error(`O limite é de ${MAX_CONNECTIONS} conexões.`);
      const parsed = parseConnection(input);
      if (list.some((c) => slug(c.name) === slug(parsed.name))) throw new Error("Já existe uma conexão com esse nome.");
      const c = { id: randomUUID(), readOnly: input.readOnly !== false, ...parsed, token: parsed.token ? safe.encrypt(parsed.token) : null };
      const mcp = await client(c);
      try {
        const tools = await mcp.start();
        const usable = allowed(c, tools).length;
        if (usable === 0)
          throw new Error(
            tools.length ? "Esta conexão não informa quais ferramentas só consultam. Desligue “Só consultar” para usá-la." : "Esta conexão não oferece nenhuma ferramenta.",
          );
        c.tools = usable;
      } finally {
        mcp.close();
      }
      save([...list, c]);
      return publicView(c);
    },
    remove: (id) => save(load().filter((c) => c.id !== id)),
    /**
     * Ferramentas das conexões do agente, com o nome da conexão na frente. Conexão
     * fora do ar não impede o agente: vira um aviso.
     */
    async openFor(ids) {
      const chosen = load().filter((c) => ids.includes(c.id));
      const tools = [];
      const clients = [];
      const warnings = [];
      const routes = new Map();
      await Promise.all(
        chosen.map(async (c) => {
          let mcp;
          try {
            mcp = await client(c);
            clients.push(mcp);
            for (const t of allowed(c, await mcp.start()).slice(0, 60)) {
              // Nome estranho ou descrição de parâmetros gigante não chega à IA.
              if (!/^[\w.-]{1,60}$/.test(String(t.name))) continue;
              const schema = t.inputSchema && JSON.stringify(t.inputSchema).length <= 20_000 ? t.inputSchema : { type: "object", properties: {} };
              const name = `${slug(c.name)}__${t.name}`.slice(0, 64);
              routes.set(name, { mcp, name: t.name, connection: c.name });
              tools.push({ name, description: `[${c.name}] ${String(t.description || "").slice(0, 1000)}`, parameters: schema });
            }
          } catch (e) {
            warnings.push(`${c.name}: ${e.message}`);
          }
        }),
      );
      return {
        tools,
        warnings,
        has: (name) => routes.has(name),
        label: (name) => routes.get(name)?.connection,
        async call(name, args) {
          const route = routes.get(name);
          const result = await route.mcp.call(route.name, args);
          const text = (result?.content || []).map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
          if (result?.isError) throw new Error(text.slice(0, 1000) || "A conexão devolveu erro.");
          return text.slice(0, MAX_TEXT);
        },
        close: () => clients.forEach((c) => c.close()),
      };
    },
  };
}

module.exports = { createConnections, openClient, parseConnection };
