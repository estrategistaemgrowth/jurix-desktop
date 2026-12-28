const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createChannel, discord, slack, chunks } = require("../src/channels.cjs");

const safe = { encrypt: (t) => `cifrado:${t}`, decrypt: (t) => t.replace("cifrado:", "") };
const NOW = 1_800_000_000_000;
// Tokens de mentira, montados aqui para não terem cara de token real no arquivo.
const DISCORD_TOKEN = [`MTIz${"x".repeat(20)}`, "GabcdE", "x".repeat(30)].join(".");
const DISCORD_CHANNEL = "123456789012345678";
const SLACK_TOKEN = ["xoxb", "1".repeat(10), "2".repeat(10), "exemploFalso"].join("-");
const SLACK_CHANNEL = "C0123ABCDEF";
const json = (body, status = 200, headers = {}) => ({ ok: status < 300, status, headers: new Headers(headers), json: async () => body });

/** Monta o canal com um serviço de mentira; `service(url, init, state)` devolve a resposta. */
function fake(driver, service, { confirm = true, answer = { text: "Dois prazos hoje.", runs: [] } } = {}) {
  const state = { inbox: [], sent: [], api: [], runs: [], asked: [], waits: [], cursors: [], drained: false };
  const file = join(mkdtempSync(join(tmpdir(), "jurix-canal-")), "canal.json");
  const channel = createChannel(driver, {
    file,
    safe,
    now: () => NOW,
    pollMs: 0,
    wait: async (ms) => void state.waits.push(ms),
    log: { error: () => {} },
    fetchImpl: async (url, init) => service(url, init, state),
    api: async (body) => (state.api.push([body, JSON.parse(readFileSync(file, "utf8")).cursor]), answer),
    onRun: (run) => state.runs.push(run),
    confirmChat: async (chat) => (state.asked.push(chat.name), confirm),
  });
  /** Entrega a fila uma vez; fila vazia = tudo atendido, a volta para. */
  state.take = () => {
    const batch = state.inbox.splice(0);
    if (!batch.length) {
      channel.stop();
      state.drained = true;
    }
    return batch;
  };
  const drain = async () => {
    state.drained = false;
    channel.start();
    for (let i = 0; i < 400 && !state.drained; i++) await new Promise((r) => setTimeout(r, 5));
  };
  /** Conecta e deixa a volta parada, para o teste encher a fila antes. */
  const connect = async (token, id) => {
    const status = await channel.connect(token, id);
    channel.stop();
    await new Promise((r) => setTimeout(r, 20));
    state.inbox.length = 0;
    state.waits.length = 0;
    return status;
  };
  return { channel, state, drain, connect, file };
}

// ── Discord ────────────────────────────────────────────────────────────────
let snowflake = 2_000_000_000_000_000_000n;
const dMsg = (content, author = { id: "u1", username: "ana", global_name: "Ana" }, extra = {}) => ({ id: String(snowflake++), type: 0, content, author, attachments: [], embeds: [], ...extra });
function discordService(url, init, state) {
  if (init.headers.Authorization !== `Bot ${DISCORD_TOKEN}`) return json({ message: "401: Unauthorized" }, 401);
  const path = url.replace("https://discord.com/api/v10", "");
  if (path === "/users/@me") return json({ id: "bot1", username: "jurix-bot" });
  if (path === `/channels/${DISCORD_CHANNEL}`) return json({ id: DISCORD_CHANNEL, name: "jurix" });
  if (path === `/channels/${DISCORD_CHANNEL}/messages?limit=1`) return json([]);
  if (path.startsWith("/channels/999")) return json({ message: "Missing Access" }, 403);
  if (init.method === "POST") return state.sent.push(JSON.parse(init.body)), json({ id: "x" });
  state.cursors.push(new URL(url).searchParams.get("after"));
  return json(state.take().reverse()); // o Discord devolve do mais novo para o mais antigo
}

test("discord: token ou canal errado é recusado; certo gera o código e começa do agora", async () => {
  const { channel, connect, file } = fake(discord, discordService);
  await assert.rejects(() => channel.connect("abc", DISCORD_CHANNEL), /não parece um token/);
  await assert.rejects(() => channel.connect(DISCORD_TOKEN, "canal"), /ID do canal/);
  await assert.rejects(() => channel.connect(DISCORD_TOKEN.replace("MTIz", "XXXX"), DISCORD_CHANNEL), /não reconheceu esse token/);
  await assert.rejects(() => channel.connect(DISCORD_TOKEN, "999999999999999999"), /não enxerga esse canal/);
  const status = await connect(`Bot ${DISCORD_TOKEN}`, `https://discord.com/channels/111111111111111111/${DISCORD_CHANNEL}`);
  assert.deepEqual([status.bot, status.channel, status.user], ["jurix-bot", "#jurix", null]);
  assert.match(status.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(channel.connected(), false);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.token, `cifrado:${DISCORD_TOKEN}`);
  assert.equal(saved.cursor, ((BigInt(NOW) - 1420070400000n) << 22n).toString());
});

test("discord: só quem mandou o código e foi confirmado comanda; bot e estranho são ignorados", async () => {
  const { channel, state, drain, connect } = fake(discord, discordService, { answer: { text: "Dois prazos hoje.", runs: [{ agent_id: "a1", request: "monte" }] } });
  const { code } = await connect(DISCORD_TOKEN, DISCORD_CHANNEL);
  state.inbox.push(
    dMsg("quais prazos vencem hoje?"), // antes de parear: ignorado
    dMsg("jurix AAAA-AAAA", { id: "u9", username: "estranho" }), // código errado
    dMsg(`jurix ${code}`, { id: "bot2", username: "outro-bot", bot: true }), // bot nunca comanda
    dMsg("entrou no canal", { id: "u1", username: "ana" }, { type: 7 }), // mensagem de sistema
    dMsg(`JURIX ${code}`),
    dMsg("quais prazos vencem hoje?"),
    dMsg("apague tudo", { id: "u9", username: "estranho" }),
    dMsg("Dois prazos hoje.", { id: "bot1", username: "jurix-bot", bot: true }), // a própria resposta
  );
  const asked = state.inbox[5].id;
  await drain();
  assert.deepEqual(state.asked, ["Ana (@ana)"]);
  assert.equal(channel.status().user, "Ana (@ana)");
  assert.equal(channel.connected(), true);
  // O cursor já estava na mensagem quando o pedido foi atendido.
  assert.deepEqual(state.api, [[{ action: "canal", texto: "quais prazos vencem hoje?" }, asked]]);
  assert.deepEqual(state.runs, [{ agent_id: "a1", request: "monte" }]);
  assert.equal(state.sent.length, 3);
  assert.match(state.sent[0].content, /Discord conectado/);
  assert.equal(state.sent[2].content, "Dois prazos hoje.");
  assert.deepEqual(state.sent[0].allowed_mentions, { parse: [] }); // resposta nunca marca @everyone
});

test("discord: recusado na janela do sistema não comanda; código vale uma vez", async () => {
  const { channel, state, drain, connect } = fake(discord, discordService, { confirm: false });
  const { code } = await connect(DISCORD_TOKEN, DISCORD_CHANNEL);
  state.inbox.push(dMsg(`juvya ${code}`), dMsg(`jurix ${code}`), dMsg("liste os prazos"));
  await drain();
  assert.equal(state.asked.length, 1);
  assert.equal(channel.connected(), false);
  assert.deepEqual([state.api, state.sent], [[], []]);
});

test("discord: sem o Message Content Intent avisa na tela em vez de ficar mudo", async () => {
  const { channel, state, drain, connect } = fake(discord, discordService);
  const { code } = await connect(DISCORD_TOKEN, DISCORD_CHANNEL);
  state.inbox.push(dMsg(""));
  await drain();
  assert.match(channel.status().error, /Message Content Intent/);
  assert.equal(state.asked.length, 0);
  state.inbox.push(dMsg(`jurix ${code}`)); // ligou o intent e mandou de novo
  await drain();
  assert.equal(channel.status().error, undefined);
  assert.equal(channel.connected(), true);
});

test("discord: token revogado para a volta com aviso; resposta comprida vai em pedaços", async () => {
  let revoked = false;
  const { channel, state, drain, connect } = fake(discord, (url, init, s) => (revoked && init.method === "GET" ? json({ message: "401" }, 401) : discordService(url, init, s)));
  const { code } = await connect(DISCORD_TOKEN, DISCORD_CHANNEL);
  state.inbox.push(dMsg(`jurix ${code}`));
  await drain();
  await channel.send("a".repeat(4500));
  assert.deepEqual(state.sent.slice(1).map((m) => m.content.length), [2000, 2000, 500]);
  revoked = true;
  channel.start();
  await new Promise((r) => setTimeout(r, 30));
  assert.match(channel.status().error, /recusou o token/);
  assert.deepEqual(channel.disconnect(), { bot: null, channel: null, user: null, code: null, word: "JUVYA", error: undefined });
  assert.deepEqual(chunks("abcde", 2), ["ab", "cd", "e"]);
});

// ── Slack ──────────────────────────────────────────────────────────────────
let ts = NOW / 1000 + 1;
const sMsg = (text, user = "U1", extra = {}) => ({ type: "message", ts: (ts++).toFixed(6), user, text, ...extra });
function slackService(url, init, state) {
  const method = url.split("/").pop();
  const params = Object.fromEntries(new URLSearchParams(init.body));
  if (init.headers.Authorization !== `Bearer ${SLACK_TOKEN}`) return json({ ok: false, error: "invalid_auth" });
  if (method === "auth.test") return json({ ok: true, user: "jurix", user_id: "UBOT" });
  if (method === "users.info") return json({ ok: true, user: { real_name: "Ana Souza" } });
  if (method === "chat.postMessage") return state.sent.push(params), json({ ok: true });
  if (method === "conversations.history") {
    if (params.channel !== SLACK_CHANNEL) return json({ ok: false, error: "not_in_channel" });
    if (params.limit === "1") return json({ ok: true, messages: [] });
    if (state.limited) return (state.limited = false), json({ ok: false, error: "ratelimited" }, 429, { "Retry-After": "7" });
    state.cursors.push(params.oldest);
    return json({ ok: true, messages: state.take().reverse() }); // o Slack devolve do mais novo para o mais antigo
  }
  throw new Error(`método inesperado: ${method}`);
}

test("slack: token, canal e app fora do canal são explicados; certo gera o código", async () => {
  const { channel, connect, file } = fake(slack, slackService);
  await assert.rejects(() => channel.connect("xoxp-abc", SLACK_CHANNEL), /xoxb-/);
  await assert.rejects(() => channel.connect(SLACK_TOKEN, "geral"), /ID do canal/);
  await assert.rejects(() => channel.connect(`${SLACK_TOKEN}errado`, SLACK_CHANNEL), /não reconheceu esse token/);
  await assert.rejects(() => channel.connect(SLACK_TOKEN, "C0999ZZZZZZ"), /\/invite/);
  const status = await connect(SLACK_TOKEN, `https://acme.slack.com/archives/${SLACK_CHANNEL}`);
  assert.deepEqual([status.bot, status.channel], ["jurix", SLACK_CHANNEL]);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).cursor, (NOW / 1000).toFixed(6));
});

test("slack: só o dono confirmado comanda; app, sistema e estranho são ignorados; resposta escapada", async () => {
  const { channel, state, drain, connect } = fake(slack, slackService, { answer: { text: "Honorários < R$ 500 & <!channel>", runs: [] } });
  const { code } = await connect(SLACK_TOKEN, SLACK_CHANNEL);
  state.inbox.push(
    sMsg(`jurix ${code}`, undefined, { bot_id: "B1" }), // app nunca comanda
    sMsg("entrou no canal", "U1", { subtype: "channel_join" }),
    sMsg(`jurix ${code}`),
    sMsg("quanto &lt; 500 &amp; em aberto?"),
    sMsg("apague tudo", "U9"),
  );
  const asked = state.inbox[3].ts;
  await drain();
  assert.deepEqual(state.asked, ["Ana Souza"]);
  assert.equal(channel.connected(), true);
  assert.deepEqual(state.api, [[{ action: "canal", texto: "quanto < 500 & em aberto?" }, asked]]);
  assert.equal(state.sent.at(-1).text, "Honorários &lt; R$ 500 &amp; &lt;!channel&gt;");
  assert.equal(state.sent.at(-1).channel, SLACK_CHANNEL);
});

test("slack: ratelimited espera o tempo pedido e continua; token revogado para com aviso", async () => {
  let revoked = false;
  const { channel, state, drain, connect } = fake(slack, (url, init, s) => (revoked ? json({ ok: false, error: "token_revoked" }) : slackService(url, init, s)));
  const { code } = await connect(SLACK_TOKEN, SLACK_CHANNEL);
  state.limited = true;
  state.inbox.push(sMsg(`jurix ${code}`));
  await drain();
  assert.equal(state.waits[0], 7000);
  assert.equal(channel.connected(), true);
  assert.equal(channel.status().error, undefined);
  revoked = true;
  channel.start();
  await new Promise((r) => setTimeout(r, 30));
  assert.match(channel.status().error, /revogado/);
});
