// Canal Telegram da Vya. O advogado cria um bot (no @BotFather), cola o token
// aqui e manda do próprio Telegram o código que a tela mostra. É este computador que
// pergunta ao Telegram se chegou mensagem: nada fica exposto na internet, o token não
// sai daqui (fica cifrado) e só a conversa confirmada numa janela do sistema comanda.
const { randomBytes } = require("node:crypto");
const { readFileSync, writeFileSync, rmSync } = require("node:fs");

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // sem 0/O, 1/I/L
const CODE_RE = /^\s*(?:juvya|jurix)[\s:-]+([a-z0-9]{4})[\s-]?([a-z0-9]{4})\s*$/i;
const CODE_MS = 15 * 60_000;
const MAX_TEXT = 4000;
const MAX_VOICE_BYTES = 5 * 1024 * 1024;

const newCode = () => [...randomBytes(8)].map((b) => ALPHABET[b % ALPHABET.length]).join("");
/** Pedaços que cabem numa mensagem do Telegram. */
const chunks = (text) => String(text).match(/[\s\S]{1,4000}/g) || [];

/**
 * safe: { encrypt, decrypt } (cofre do sistema). api(corpo): /api/agentes com o login.
 * confirmChat({ name }) → boolean: janela do sistema. onRun(run): agente a iniciar aqui.
 * transcribe(Buffer) → texto | null: nota de voz.
 */
function createTelegram({ file, safe, api, confirmChat, onRun, transcribe = async () => null, fetchImpl = fetch, now = Date.now, log = console, pollSeconds = 25 }) {
  const load = () => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return {};
    }
  };
  const save = (patch) => writeFileSync(file, JSON.stringify({ ...load(), ...patch }), { mode: 0o600 });
  let pending = null; // { code, until }
  let running = false;
  let turn = 0; // desconectar e conectar em seguida não deixa duas voltas vivas
  let failure = "";

  const call = async (method, body, token = safe.decrypt(load().token)) => {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout((pollSeconds + 20) * 1000),
    });
    const json = await res.json().catch(() => ({}));
    if (!json.ok) throw Object.assign(new Error(json.description || `Telegram respondeu ${res.status}.`), { status: res.status });
    return json.result;
  };
  const send = async (text, chatId = load().chatId) => {
    if (!chatId) return;
    for (const part of chunks(text)) await call("sendMessage", { chat_id: chatId, text: part });
  };

  async function voiceText(voice) {
    if (!voice?.file_id || voice.file_size > MAX_VOICE_BYTES) return null;
    const info = await call("getFile", { file_id: voice.file_id });
    const res = await fetchImpl(`https://api.telegram.org/file/bot${safe.decrypt(load().token)}/${info.file_path}`);
    return res.ok ? transcribe(Buffer.from(await res.arrayBuffer())) : null;
  }

  async function handle(message) {
    const chat = message.chat || {};
    if (chat.type !== "private") return; // grupo nunca comanda
    const text = String(message.text || "").trim();
    const code = text.match(CODE_RE);
    if (code && pending && now() < pending.until && `${code[1]}${code[2]}`.toUpperCase() === pending.code) {
      pending = null;
      const name = [chat.first_name, chat.last_name].filter(Boolean).join(" ") || "sem nome";
      if (!(await confirmChat({ name: chat.username ? `${name} (@${chat.username})` : name }))) return;
      save({ chatId: chat.id, chatName: name });
      await send("Telegram conectado. Mande o pedido por aqui, do jeito que você falaria com a equipe. Lembre: o computador precisa ficar ligado com o Juvya aberto.", chat.id);
      return;
    }
    if (chat.id !== load().chatId) return;
    let request = text.slice(0, MAX_TEXT);
    if (!request && message.voice) {
      request = ((await voiceText(message.voice).catch(() => null)) || "").slice(0, MAX_TEXT);
      if (!request) return send("Não consegui ouvir esse áudio. Escreva o pedido.");
      await send(`Ouvi: "${request.slice(0, 300)}". Já estou trabalhando nisso.`);
    } else if (!request) return send("Eu leio texto e ouço áudio. Mande o pedido de um desses jeitos.");
    else await send("Recebi, já estou trabalhando nisso.");
    try {
      const answer = await api({ action: "canal", texto: request });
      await send(answer.text);
      for (const run of answer.runs || []) onRun(run);
    } catch (e) {
      await send(e.code === "NO_SESSION" ? "O Juvya do seu computador está sem login. Abra o Juvya e entre na conta." : "Não consegui terminar esse pedido agora. Tente de novo em alguns minutos.");
      if (e.code !== "NO_SESSION") log.error(`[jurix-desktop] telegram: ${e.message}`);
    }
  }

  async function loop() {
    if (running) return;
    running = true;
    const mine = ++turn;
    while (running && mine === turn && load().token) {
      try {
        const updates = await call("getUpdates", { timeout: pollSeconds, offset: load().offset || 0, allowed_updates: ["message"] });
        failure = "";
        for (const update of updates) {
          save({ offset: update.update_id + 1 }); // antes de atender: pedido que falha não repete para sempre
          if (update.message) await handle(update.message).catch((e) => log.error(`[jurix-desktop] telegram: ${e.message}`));
        }
      } catch (e) {
        // 401: token revogado; 409: outro programa usa este bot.
        failure = e.fatal ? e.message : e.status === 401 ? "O Telegram recusou o token do bot. Conecte de novo." : e.status === 409 ? "Outro programa está usando este bot. Crie um bot só para o Juvya." : "";
        if (failure) break;
        await new Promise((r) => setTimeout(r, 10_000));
      }
    }
    if (mine === turn) running = false;
  }

  return {
    start: () => void loop(),
    stop: () => (running = false),
    send,
    connected: () => Boolean(load().token && load().chatId),
    status() {
      const s = load();
      if (pending && now() >= pending.until) pending = null;
      return { bot: s.token ? s.bot : null, chat: s.chatName || null, code: pending ? `${pending.code.slice(0, 4)}-${pending.code.slice(4)}` : null, word: "JUVYA", error: failure || undefined };
    },
    /** Confere o token com o Telegram, guarda cifrado e gera o código da conversa. */
    async connect(token) {
      const clean = String(token || "").trim();
      if (!/^\d{6,12}:[\w-]{30,60}$/.test(clean)) throw new Error("Esse não parece um token de bot. Copie o que o @BotFather mostrou.");
      let me;
      try {
        me = await call("getMe", {}, clean);
      } catch {
        throw new Error("O Telegram não reconheceu esse token. Confira no @BotFather.");
      }
      writeFileSync(file, JSON.stringify({ token: safe.encrypt(clean), bot: me.username }), { mode: 0o600 });
      pending = { code: newCode(), until: now() + CODE_MS };
      failure = "";
      void loop();
      return this.status();
    },
    /** Código novo para trocar a conversa que comanda. */
    pair() {
      if (!load().token) throw new Error("Conecte o bot primeiro.");
      pending = { code: newCode(), until: now() + CODE_MS };
      void loop();
      return this.status();
    },
    disconnect() {
      running = false;
      pending = null;
      rmSync(file, { force: true });
      return this.status();
    },
  };
}

module.exports = { createTelegram, chunks };
