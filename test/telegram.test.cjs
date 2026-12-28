const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createTelegram, chunks } = require("../src/telegram.cjs");

const TOKEN = "123456789:AAExampleTokenWithEnoughCharacters_12345";
const safe = { encrypt: (t) => `cifrado:${t}`, decrypt: (t) => t.replace("cifrado:", "") };

/** Telegram de mentira: devolve as mensagens da fila uma vez e guarda o que o bot mandou. */
function fake({ confirm = true, answer = { text: "Dois prazos hoje.", runs: [] } } = {}) {
  const state = { updates: [], sent: [], api: [], runs: [], asked: [], id: 1 };
  const fetchImpl = async (url, init) => {
    const method = url.split("/").pop();
    const body = JSON.parse(init?.body || "{}");
    const ok = (result) => ({ ok: true, json: async () => ({ ok: true, result }) });
    if (!url.includes(TOKEN)) return { status: 401, json: async () => ({ ok: false, description: "Unauthorized" }) };
    if (method === "getMe") return ok({ username: "meu_bot" });
    if (method === "sendMessage") return state.sent.push([body.chat_id, body.text]), ok({});
    if (method === "getUpdates") {
      const batch = state.updates.splice(0);
      if (!batch.length) {
        telegram.stop(); // fila vazia: tudo que chegou já foi atendido
        state.drained = true;
      }
      return ok(batch.map((message) => ({ update_id: state.id++, message })));
    }
    throw new Error(`método inesperado: ${method}`);
  };
  const telegram = createTelegram({
    file: join(mkdtempSync(join(tmpdir(), "jurix-tg-")), "telegram.json"),
    safe,
    fetchImpl,
    pollSeconds: 0,
    log: { error: () => {} },
    api: async (body) => (state.api.push(body), answer),
    onRun: (run) => state.runs.push(run),
    confirmChat: async (chat) => (state.asked.push(chat.name), confirm),
  });
  const say = (text, chat = { id: 7, type: "private", first_name: "Ana", username: "ana" }) => state.updates.push({ chat, text });
  /** Espera o bot atender tudo que está na fila. */
  const drain = async () => {
    state.drained = false;
    telegram.start();
    for (let i = 0; i < 400 && !state.drained; i++) await new Promise((r) => setTimeout(r, 5));
  };
  return { telegram, state, say, drain };
}

test("telegram: token inválido é recusado antes de falar com o Telegram; token certo gera o código", async () => {
  const { telegram } = fake();
  await assert.rejects(() => telegram.connect("abc"), /não parece um token/);
  await assert.rejects(() => telegram.connect("999999999:AAOutroTokenQueOTelegramNaoConhece_1234"), /não reconheceu/);
  const status = await telegram.connect(TOKEN);
  telegram.stop();
  assert.equal(status.bot, "meu_bot");
  assert.match(status.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(status.chat, null);
  assert.equal(telegram.connected(), false);
});

test("telegram: só a conversa que mandou o código e foi confirmada no computador comanda", async () => {
  const { telegram, state, say, drain } = fake({ answer: { text: "Dois prazos hoje.", runs: [{ agent_id: "a1", request: "monte" }] } });
  const { code } = await telegram.connect(TOKEN);
  telegram.stop();
  await new Promise((r) => setTimeout(r, 20));
  say("quais prazos vencem hoje?"); // antes de conectar: ignorado
  say(`jurix ${code}`, { id: 9, type: "group", title: "Grupo" }); // grupo nunca comanda
  say(`JURIX ${code}`);
  say("quais prazos vencem hoje?");
  say("apague tudo", { id: 666, type: "private", first_name: "Estranho" });
  await drain();
  assert.deepEqual(state.asked, ["Ana (@ana)"]);
  assert.equal(telegram.status().chat, "Ana");
  assert.equal(telegram.connected(), true);
  assert.deepEqual(state.api, [{ action: "canal", texto: "quais prazos vencem hoje?" }]);
  assert.deepEqual(state.runs, [{ agent_id: "a1", request: "monte" }]);
  assert.deepEqual(state.sent.map(([chat]) => chat), [7, 7, 7]);
  assert.match(state.sent[0][1], /Telegram conectado/);
  assert.equal(state.sent[2][1], "Dois prazos hoje.");
});

test("telegram: conversa recusada na janela do sistema não comanda; código vale uma vez", async () => {
  const { telegram, state, say, drain } = fake({ confirm: false });
  const { code } = await telegram.connect(TOKEN);
  telegram.stop();
  await new Promise((r) => setTimeout(r, 20));
  say(`JUVYA ${code}`);
  say(`JURIX ${code}`);
  say("liste os prazos");
  await drain();
  assert.equal(state.asked.length, 1);
  assert.equal(telegram.connected(), false);
  assert.deepEqual([state.api, state.sent], [[], []]);
});

test("telegram: resposta comprida vai em pedaços; desconectar apaga o token", async () => {
  assert.deepEqual(chunks("a".repeat(9000)).map((c) => c.length), [4000, 4000, 1000]);
  const { telegram } = fake();
  await telegram.connect(TOKEN);
  assert.deepEqual(telegram.disconnect(), { bot: null, chat: null, code: null, word: "JUVYA", error: undefined });
});
