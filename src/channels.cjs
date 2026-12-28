// Canais Discord e Slack da Vya, no molde do Telegram (telegram.cjs). O advogado cria
// um bot só dele, convida para um canal dele e cola aqui o token e o canal. É este
// computador que pergunta ao serviço se chegou mensagem: nada fica exposto na internet,
// o token não sai daqui (fica cifrado) e só comanda a pessoa que mandou o código da tela
// e foi confirmada numa janela do sistema.
// ponytail: consulta periódica (poucos segundos de atraso, um pedido por volta). Gateway
// do Discord ou Socket Mode do Slack, se o atraso incomodar; pedem WebSocket no Electron.
const { randomBytes } = require("node:crypto");
const { readFileSync, writeFileSync, rmSync } = require("node:fs");

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // sem 0/O, 1/I/L
const CODE_RE = /^\s*(?:juvya|jurix)[\s:-]+([a-z0-9]{4})[\s-]?([a-z0-9]{4})\s*$/i;
const CODE_MS = 15 * 60_000;
const MAX_TEXT = 4000;
const RETRY_MS = 10_000;

const newCode = () => [...randomBytes(8)].map((b) => ALPHABET[b % ALPHABET.length]).join("");
const chunks = (text, size) => String(text).match(new RegExp(`[\\s\\S]{1,${size}}`, "g")) || [];
/** fatal: a volta para e o aviso aparece na tela. retryMs: espera e tenta de novo. */
const failure = (message, extra) => Object.assign(new Error(message), extra);

// ── Discord ────────────────────────────────────────────────────────────────
const DISCORD_EPOCH = 1420070400000n;
const discord = {
  label: "Discord",
  pollMs: 3000,
  chunk: 2000,
  parseToken(raw) {
    const token = String(raw || "").trim().replace(/^Bot\s+/i, "");
    if (!/^[\w-]{20,}\.[\w-]{4,}\.[\w-]{20,}$/.test(token)) throw new Error("Esse não parece um token de bot do Discord. Copie o da página Bot, no portal de desenvolvedores.");
    return token;
  },
  parseChannel(raw) {
    const ids = String(raw || "").match(/\d{17,20}/g); // aceita o link do canal: o último número é o canal
    if (!ids) throw new Error("Cole o ID do canal (um número comprido) ou o link do canal.");
    return ids[ids.length - 1];
  },
  async call({ fetchImpl, token }, method, path, body) {
    const res = await fetchImpl(`https://discord.com/api/v10${path}`, {
      method,
      headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json", "User-Agent": "DiscordBot (https://jurix.work, 1)" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok) return json;
    if (res.status === 401) throw failure("O Discord recusou o token do bot. Conecte de novo.", { fatal: true, auth: true });
    if (res.status === 403 || res.status === 404)
      throw failure("O bot não enxerga esse canal. Convide o bot para o servidor, libere o canal para ele (ver canal, ler histórico e enviar mensagens) e conecte de novo.", { fatal: true });
    if (res.status === 429) throw failure("O Discord pediu para esperar.", { retryMs: Math.ceil((Number(json.retry_after) || 5) * 1000) });
    throw failure(json.message || `O Discord respondeu ${res.status}.`);
  },
  async me(ctx) {
    const me = await this.call(ctx, "GET", "/users/@me");
    return { bot: me.username, botId: me.id };
  },
  async channel(ctx) {
    const channel = await this.call(ctx, "GET", `/channels/${ctx.channelId}`);
    await this.call(ctx, "GET", `/channels/${ctx.channelId}/messages?limit=1`); // lê o histórico?
    return channel.name ? `#${channel.name}` : ctx.channelId;
  },
  /** Daqui em diante: o que já estava no canal não é pedido. */
  cursor: (nowMs) => ((BigInt(nowMs) - DISCORD_EPOCH) << 22n).toString(),
  async fetch(ctx, cursor) {
    const list = await this.call(ctx, "GET", `/channels/${ctx.channelId}/messages?after=${cursor}&limit=50`);
    return [...list]
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
      .map((m) => {
        const author = m.author || {};
        const text = String(m.content || "");
        return {
          cursor: m.id,
          userId: author.id,
          userName: author.global_name ? `${author.global_name} (@${author.username})` : `@${author.username}`,
          text,
          bot: author.bot === true || author.id === ctx.botId || Boolean(m.webhook_id),
          system: ![0, 19].includes(m.type), // 0 = mensagem comum, 19 = resposta
          // Sem o "Message Content Intent" o Discord entrega a mensagem de gente com tudo vazio.
          blind: !text && !m.attachments?.length && !m.embeds?.length && !m.sticker_items?.length && !m.poll,
        };
      });
  },
  blindHelp:
    "O bot recebe as mensagens sem o texto. No portal de desenvolvedores do Discord, abra o seu aplicativo, entre em Bot e ligue \"Message Content Intent\". Depois mande a mensagem de novo.",
  send: (ctx, text) => discord.call(ctx, "POST", `/channels/${ctx.channelId}/messages`, { content: text, allowed_mentions: { parse: [] } }),
};

// ── Slack ──────────────────────────────────────────────────────────────────
const SLACK_ERRORS = {
  invalid_auth: ["O Slack recusou o token do app. Conecte de novo.", { fatal: true, auth: true }],
  token_revoked: ["O token do app do Slack foi revogado. Conecte de novo.", { fatal: true, auth: true }],
  account_inactive: ["O app do Slack foi removido do workspace. Instale de novo e conecte.", { fatal: true, auth: true }],
  not_in_channel: ["O app não está no canal. No Slack, escreva /invite @nome-do-app dentro do canal e conecte de novo.", { fatal: true }],
  channel_not_found: ["O Slack não achou esse canal. Confira o ID e se o app foi convidado para ele.", { fatal: true }],
};
const unescapeSlack = (text) => String(text || "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const escapeSlack = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); // sem isso "<!channel>" avisaria todo mundo
const slack = {
  label: "Slack",
  pollMs: 5000,
  chunk: 3500,
  parseToken(raw) {
    const token = String(raw || "").trim();
    if (!/^xoxb-[\w-]{20,}$/.test(token)) throw new Error("Esse não parece um token de bot do Slack. Copie o \"Bot User OAuth Token\", que começa com xoxb-.");
    return token;
  },
  parseChannel(raw) {
    const id = String(raw || "").match(/\b[CDG][A-Z0-9]{8,}\b/); // aceita o link do canal; D = conversa direta com o app
    if (!id) throw new Error("Cole o ID do canal (começa com C) ou o link do canal.");
    return id[0];
  },
  async call({ fetchImpl, token }, method, params) {
    const res = await fetchImpl(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(20_000),
    });
    const json = await res.json().catch(() => ({}));
    if (json.ok) return json;
    if (res.status === 429 || json.error === "ratelimited")
      throw failure("O Slack pediu para esperar.", { retryMs: (Number(res.headers?.get?.("retry-after")) || 30) * 1000 });
    if (json.error === "missing_scope")
      throw failure(`Falta uma permissão no app do Slack: ${json.needed || "veja a lista na tela"}. Acrescente em OAuth & Permissions, reinstale o app e conecte de novo.`, { fatal: true });
    const known = SLACK_ERRORS[json.error];
    throw known ? failure(...known) : failure(json.error ? `O Slack respondeu: ${json.error}.` : `O Slack respondeu ${res.status}.`);
  },
  async me(ctx) {
    const me = await this.call(ctx, "auth.test", {});
    return { bot: me.user, botId: me.user_id };
  },
  async channel(ctx) {
    await this.call(ctx, "conversations.history", { channel: ctx.channelId, limit: 1 }); // lê o histórico?
    return ctx.channelId;
  },
  cursor: (nowMs) => (nowMs / 1000).toFixed(6),
  async fetch(ctx, cursor) {
    const { messages = [] } = await this.call(ctx, "conversations.history", { channel: ctx.channelId, oldest: cursor, limit: 50 });
    return [...messages]
      .sort((a, b) => Number(a.ts) - Number(b.ts))
      .map((m) => ({
        cursor: m.ts,
        userId: m.user,
        userName: m.user,
        text: unescapeSlack(m.text),
        bot: Boolean(m.bot_id) || m.user === ctx.botId,
        system: m.type !== "message" || (Boolean(m.subtype) && !["file_share", "thread_broadcast"].includes(m.subtype)),
        blind: false,
      }));
  },
  /** Nome de quem mandou o código, para a janela de confirmação (pede users:read; sem ela vai o ID). */
  async userName(ctx, userId) {
    const { user } = await this.call(ctx, "users.info", { user: userId });
    return user?.real_name || user?.name || userId;
  },
  send: (ctx, text) => slack.call(ctx, "chat.postMessage", { channel: ctx.channelId, text: escapeSlack(text), unfurl_links: "false" }),
};

/**
 * driver: discord | slack. safe: { encrypt, decrypt } (cofre do sistema).
 * api(corpo): /api/agentes com o login. confirmChat({ name, channel }) → boolean: janela
 * do sistema. onRun(run): agente a iniciar aqui. wait e pollMs existem para os testes.
 */
function createChannel(driver, { file, safe, api, confirmChat, onRun, fetchImpl = fetch, now = Date.now, log = console, pollMs = driver.pollMs, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const load = () => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return {};
    }
  };
  const save = (patch) => writeFileSync(file, JSON.stringify({ ...load(), ...patch }), { mode: 0o600 });
  const ctx = (s = load()) => ({ fetchImpl, token: safe.decrypt(s.token), channelId: s.channelId, botId: s.botId });
  let pending = null; // { code, until }
  let running = false;
  let turn = 0; // desconectar e conectar em seguida não deixa duas voltas vivas
  let error = "";
  let blind = false;

  const sendNow = async (text) => {
    for (const part of chunks(text, driver.chunk)) await driver.send(ctx(), part);
  };
  /** Só fala no canal depois que alguém foi confirmado como dono. */
  const send = async (text) => {
    if (load().userId) await sendNow(text);
  };

  async function handle(message) {
    if (message.bot || message.system || !message.userId) return;
    // Sem o texto não dá para saber nem se era o código: só avisa na tela.
    if (message.blind && driver.blindHelp) return void (blind = true);
    blind = false;
    const text = String(message.text || "").trim();
    const code = text.match(CODE_RE);
    if (code && pending && now() < pending.until && `${code[1]}${code[2]}`.toUpperCase() === pending.code) {
      pending = null;
      const name = (driver.userName && (await driver.userName(ctx(), message.userId).catch(() => null))) || message.userName || message.userId;
      if (!(await confirmChat({ name, channel: load().channelName }))) return;
      save({ userId: message.userId, userName: name });
      await sendNow(`${driver.label} conectado. Mande o pedido por aqui, do jeito que você falaria com a equipe. Lembre: o computador precisa ficar ligado com o Juvya aberto.`);
      return;
    }
    if (message.userId !== load().userId) return;
    const request = text.slice(0, MAX_TEXT);
    if (!request) return send("Por aqui eu só leio texto. Escreva o pedido.");
    await send("Recebi, já estou trabalhando nisso.");
    try {
      const answer = await api({ action: "canal", texto: request });
      await send(answer.text);
      for (const run of answer.runs || []) onRun(run);
    } catch (e) {
      await send(e.code === "NO_SESSION" ? "O Juvya do seu computador está sem login. Abra o Juvya e entre na conta." : "Não consegui terminar esse pedido agora. Tente de novo em alguns minutos.");
      if (e.code !== "NO_SESSION") log.error(`[jurix-desktop] ${driver.label}: ${e.message}`);
    }
  }

  async function loop() {
    if (running) return;
    running = true;
    const mine = ++turn;
    while (running && mine === turn && load().token) {
      let pause = pollMs;
      try {
        const messages = await driver.fetch(ctx(), load().cursor);
        error = "";
        for (const message of messages) {
          save({ cursor: message.cursor }); // antes de atender: pedido que falha não repete para sempre
          await handle(message).catch((e) => log.error(`[jurix-desktop] ${driver.label}: ${e.message}`));
        }
      } catch (e) {
        error = e.fatal ? e.message : "";
        if (e.fatal) break;
        pause = e.retryMs || RETRY_MS;
      }
      await wait(pause);
    }
    if (mine === turn) running = false;
  }

  const startCode = () => {
    pending = { code: newCode(), until: now() + CODE_MS };
    error = "";
    blind = false;
    void loop();
  };

  return {
    start: () => void loop(),
    stop: () => (running = false),
    send,
    connected: () => Boolean(load().token && load().userId),
    status() {
      const s = load();
      if (pending && now() >= pending.until) pending = null;
      return {
        bot: s.token ? s.bot : null,
        channel: s.token ? s.channelName : null,
        user: s.userName || null,
        code: pending ? `${pending.code.slice(0, 4)}-${pending.code.slice(4)}` : null,
        word: "JUVYA",
        error: error || (blind ? driver.blindHelp : "") || undefined,
      };
    },
    /** Confere o token e o canal com o serviço, guarda cifrado e gera o código. */
    async connect(token, channel) {
      const probe = { fetchImpl, token: driver.parseToken(token), channelId: driver.parseChannel(channel) };
      let me;
      try {
        me = await driver.me(probe);
      } catch (e) {
        throw new Error(e.auth ? `O ${driver.label} não reconheceu esse token. Confira e cole de novo.` : `Não consegui falar com o ${driver.label} agora. Tente de novo.`);
      }
      // Erro de canal já vem explicado (bot fora do canal, permissão faltando).
      const channelName = await driver.channel({ ...probe, botId: me.botId });
      writeFileSync(file, JSON.stringify({ token: safe.encrypt(probe.token), ...me, channelId: probe.channelId, channelName, cursor: driver.cursor(now()) }), { mode: 0o600 });
      startCode();
      return this.status();
    },
    /** Código novo para trocar a pessoa que comanda. */
    pair() {
      if (!load().token) throw new Error("Conecte o bot primeiro.");
      startCode();
      return this.status();
    },
    disconnect() {
      running = false;
      pending = null;
      error = "";
      blind = false;
      rmSync(file, { force: true });
      return this.status();
    },
  };
}

module.exports = { createChannel, discord, slack, chunks };
