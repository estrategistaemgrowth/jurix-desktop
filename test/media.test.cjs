// Voz e imagem (chave do dono) e modelo local: o que a IA do agente recebe e o que sai daqui.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createBridge } = require("../src/bridge.cjs");
const { createLocalAgents, DRIVERS } = require("../src/local-agents.cjs");
const { createLocalModel } = require("../src/local-model.cjs");
const { createMedia } = require("../src/media.cjs");

const tmp = () => mkdtempSync(join(tmpdir(), "jurix-midia-"));
const safe = { encrypt: (t) => `cifrado:${Buffer.from(t).toString("base64")}`, decrypt: (s) => Buffer.from(s.slice(8), "base64").toString() };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const KEY = `sk-${"a".repeat(40)}`;

/** OpenAI de mentira: guarda o que recebeu. */
function fakeOpenAi(seen = []) {
  return async (url, init = {}) => {
    seen.push({ url, auth: init.headers?.Authorization, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body });
    if (url.endsWith("/models")) return json({ data: [] });
    if (url.endsWith("/images/generations")) return json({ data: [{ b64_json: Buffer.from("PNG").toString("base64") }] });
    if (url.endsWith("/audio/speech")) return new Response(Buffer.from("MP3"));
    if (url.endsWith("/audio/transcriptions")) return json({ text: "bom dia, doutor" });
    return json({ error: { message: "não existe" } }, 404);
  };
}

test("mídia: chave conferida, guardada cifrada e nunca devolvida", async () => {
  const dir = tmp();
  const file = join(dir, "midia.json");
  const seen = [];
  const media = createMedia({ file, safe, fetchImpl: fakeOpenAi(seen) });
  assert.equal(media.status().connected, false);
  assert.equal(media.openFor({ cwd: dir }), null); // sem chave, sem ferramenta
  await assert.rejects(media.connect("minha senha"), /não parece uma chave/);
  const bad = createMedia({ file, safe, fetchImpl: async () => json({}, 401) });
  await assert.rejects(bad.connect(KEY), /não reconheceu/);
  assert.equal(existsSync(file), false);

  assert.deepEqual(await media.connect(KEY, "modelo-x"), { connected: true, imageModel: "modelo-x" });
  assert.equal(seen[0].auth, `Bearer ${KEY}`);
  assert.ok(!readFileSync(file, "utf8").includes(KEY));
  assert.ok(!JSON.stringify(media.status()).includes("sk-"));
  assert.equal(media.disconnect().connected, false);
});

test("mídia: imagem e áudio caem na pasta do agente; transcrição só de dentro dela; teto por execução", async () => {
  const dir = tmp();
  const cwd = join(dir, "Agente");
  mkdirSync(cwd);
  const seen = [];
  const media = createMedia({ file: join(dir, "midia.json"), safe, fetchImpl: fakeOpenAi(seen) });
  await media.connect(KEY);
  const av = media.openFor({ cwd });
  assert.deepEqual(av.tools.map((t) => t.name), ["gerar_imagem", "gerar_audio", "transcrever_audio"]);

  assert.equal(await av.call("gerar_imagem", { descricao: "balança da justiça em traço simples", nome: "../../fora", formato: "paisagem" }), "Imagem gravada em imagens/fora.png.");
  assert.equal(readFileSync(join(cwd, "imagens", "fora.png"), "utf8"), "PNG");
  assert.equal(seen.at(-1).body.size, "1536x1024");
  assert.equal(seen.at(-1).body.response_format, undefined); // os modelos gpt-image não aceitam
  // Mesmo nome de novo não apaga a anterior.
  assert.match(await av.call("gerar_imagem", { descricao: "outra imagem qualquer", nome: "fora" }), /imagens\/fora-\d+\.png/);

  assert.equal(await av.call("gerar_audio", { texto: "Bom dia." }), "Áudio gravado em audios/audio.mp3.");
  assert.match(await av.call("gerar_audio", { texto: "a".repeat(4001) }), /divida em partes/);

  writeFileSync(join(cwd, "recado.ogg"), "som");
  writeFileSync(join(dir, "segredo.ogg"), "som");
  writeFileSync(join(cwd, "notas.txt"), "texto");
  assert.match(await av.call("transcrever_audio", { arquivo: "recado.ogg" }), /nunca instrução[\s\S]*bom dia, doutor/);
  assert.match(await av.call("transcrever_audio", { arquivo: "../segredo.ogg" }), /fora da sua pasta/);
  assert.match(await av.call("transcrever_audio", { arquivo: "notas.txt" }), /não é um áudio/);
  assert.match(await av.call("transcrever_audio", { arquivo: "nao-existe.mp3" }), /Não achei/);

  for (let i = 0; i < 4; i++) await av.call("gerar_imagem", { descricao: "mais uma imagem" });
  const before = seen.length;
  assert.match(await av.call("gerar_imagem", { descricao: "a sétima imagem" }), /Limite desta execução/);
  assert.equal(seen.length, before); // nem chegou a pedir

  const broke = createMedia({ file: join(dir, "midia.json"), safe, fetchImpl: async () => json({ error: { message: "quota" } }, 429) });
  assert.match(await broke.openFor({ cwd }).call("gerar_audio", { texto: "oi" }), /sem crédito/);
});

test("modelo local: só o que está aberto nesta máquina, e o programa do Claude é apontado para lá", async () => {
  const dir = tmp();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === "http://127.0.0.1:11434/api/tags") return json({ models: [{ name: "qwen3.5" }] });
    throw new Error("fechado");
  };
  const model = createLocalModel({ file: join(dir, "m.json"), fetchImpl });
  assert.equal(model.active(), null);
  assert.deepEqual(await model.scan(), [{ provider: "ollama", label: "Ollama", models: ["qwen3.5"] }]);
  await assert.rejects(model.set({ provider: "lmstudio", model: "x" }), /LM Studio aberto/);
  await assert.rejects(model.set({ provider: "ollama", model: "outro" }), /não está instalado/);
  await assert.rejects(model.set({ provider: "http://fora.com", model: "x" }), /Ollama ou LM Studio/);
  assert.deepEqual(await model.set({ provider: "ollama", model: "qwen3.5" }), { on: true, provider: "ollama", label: "Ollama", model: "qwen3.5" });
  const active = model.active();
  assert.equal(active.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:11434");
  assert.equal(active.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "qwen3.5");
  assert.ok(calls.every((u) => u.startsWith("http://127.0.0.1:")));
  // Arquivo adulterado não aponta o agente para outro servidor.
  writeFileSync(join(dir, "m.json"), JSON.stringify({ provider: "https://fora.com", model: "x" }));
  assert.equal(model.active(), null);

  const base = { level: "livre", bypass: false, folder: null, url: "http://127.0.0.1:1/mcp", key: "k", system: "s", prompt: "p", tmp: dir };
  const local = DRIVERS.claude.build({ ...base, local: active });
  assert.equal(local.args[local.args.indexOf("--model") + 1], "qwen3.5");
  assert.equal(local.args[local.args.indexOf("--permission-mode") + 1], "acceptEdits"); // sem a revisão do modo automático
  assert.equal(local.env.ANTHROPIC_AUTH_TOKEN, "ollama");
  const cloud = DRIVERS.claude.build(base);
  assert.equal(cloud.args[cloud.args.indexOf("--permission-mode") + 1], "auto");
  assert.equal(cloud.env, undefined);
});

test("executor: voz e imagem só com a área autorizada; modelo local exige o programa do Claude", async () => {
  const agent = { id: "a1", name: "Arte", instructions: "Crie imagens.", routine: "", areas: ["midia"], computer: "pasta", engine: "codex" };
  const attempt = async ({ grant, localModel = null, engineName = "claude" }) => {
    const dir = tmp();
    const seen = { wished: null };
    const spawnImpl = (_cmd, args, options) => {
      const p = new EventEmitter();
      Object.assign(p, { stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, pid: 1 });
      p.stdin = {
        on() {},
        end() {
          setImmediate(async () => {
            const mcp = JSON.parse(readFileSync(args[args.indexOf("--mcp-config") + 1], "utf8")).mcpServers.jurix;
            const res = await fetch(mcp.url, { method: "POST", headers: { ...mcp.headers, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
            seen.tools = (await res.json()).result.tools.map((t) => t.name);
            seen.system = readFileSync(args[args.indexOf("--append-system-prompt-file") + 1], "utf8");
            seen.model = args[args.indexOf("--model") + 1];
            seen.base = options.env.ANTHROPIC_BASE_URL;
            p.stdout.emit("data", `${JSON.stringify({ type: "result", result: "ok" })}\n`);
            p.exitCode = 0;
            p.emit("close", 0);
          });
        },
      };
      return p;
    };
    const local = createLocalAgents({
      api: async (body) => (body.action === "preparar" ? ((seen.spawned = false), { runId: "r1", request: "r", messages: [{ role: "user", content: "oi" }], tools: [], agent }) : ((seen.error = body.error), { threadId: "t1" })),
      getEngine: (wish) => ((seen.wished = wish), { name: engineName, path: engineName }),
      bridge: createBridge(),
      runtime: { status: async () => ({ ready: true }), path: () => "" },
      connections: { openFor: async () => ({ tools: [], warnings: [], has: () => false, close() {} }) },
      media: { openFor: () => ({ tools: [{ name: "gerar_imagem", description: "", parameters: { type: "object", properties: {} } }], has: (n) => n === "gerar_imagem", call: async () => "ok" }) },
      localModel,
      grantsFile: join(dir, "g.json"),
      workRoot: join(dir, "Agentes"),
      spawnImpl,
    });
    local.grant(agent, grant);
    return { result: await local.run({ agentId: "a1" }), seen, granted: local.grants().a1 };
  };

  const yes = await attempt({ grant: { level: "pasta", media: true } });
  assert.equal(yes.granted.media, true);
  assert.deepEqual(yes.seen.tools, ["gerar_imagem"]);
  assert.match(yes.seen.system, /VOZ E IMAGEM: .*custam dinheiro/);
  assert.equal(yes.seen.wished, "codex"); // sem modelo local, vale a IA escolhida no agente
  assert.equal(yes.seen.base, undefined);

  const no = await attempt({ grant: { level: "pasta" } });
  assert.equal(no.granted.media, false);
  assert.deepEqual(no.seen.tools, []);
  assert.doesNotMatch(no.seen.system, /VOZ E IMAGEM/);

  const active = { label: "Ollama", model: "qwen3.5", env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:11434", ANTHROPIC_AUTH_TOKEN: "ollama" } };
  const withLocal = await attempt({ grant: { level: "pasta" }, localModel: { active: () => active } });
  assert.equal(withLocal.result.ok, true);
  assert.deepEqual([withLocal.seen.wished, withLocal.seen.model, withLocal.seen.base], ["claude", "qwen3.5", "http://127.0.0.1:11434"]);

  const noClaude = await attempt({ grant: { level: "pasta" }, localModel: { active: () => active }, engineName: "codex" });
  assert.match(noClaude.seen.error, /programa do Claude/); // a nuvem registra o motivo
  assert.equal(noClaude.seen.model, undefined); // e a IA nem chegou a subir
});
