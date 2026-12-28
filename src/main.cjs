// Juvya Desktop: o mesmo Juvya web numa janela, mais o motor de IA local.
// Login, telas e regras são os da nuvem; o app só executa as tarefas de IA do
// usuário logado na assinatura dele (Claude Code, Codex ou Antigravity).
const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  dialog,
  ipcMain,
  nativeImage,
  powerSaveBlocker,
  safeStorage,
  session,
  shell,
} = require("electron");
const { readFileSync, writeFileSync, existsSync, mkdirSync } = require("node:fs");
const { join } = require("node:path");
const {
  ENGINES,
  LIMIT_RE,
  findEngine,
  codexQuota,
  runJob,
  disposeWarm,
  loginStatus,
  startLogin,
  installEngine,
} = require("./engines.cjs");
const { createRpc, createWorker } = require("./worker.cjs");
const { readFolderDocuments } = require("./folder.cjs");
const { createAgentClock, createApi, createRemoteInbox, notificationFor } = require("./agents.cjs");
const { createBridge } = require("./bridge.cjs");
const { createBrowser } = require("./browser.cjs");
const { createConnections, parseConnection } = require("./connections.cjs");
const { createLocalAgents, fingerprint } = require("./local-agents.cjs");
const { createLocalModel } = require("./local-model.cjs");
const { createMedia } = require("./media.cjs");
const { createRuntime } = require("./runtime.cjs");
const { createTelegram } = require("./telegram.cjs");
const { createChannel, discord: discordDriver, slack: slackDriver } = require("./channels.cjs");

const TICK_MS = 1_000; // tempo máximo até o desktop pegar uma pergunta nova
const RESCAN_EVERY_MS = 15_000; // mesmo ritmo do heartbeat: "Localizar IAs" na web espera isso
const UPDATE_EVERY_MS = 2 * 60 * 60 * 1000;
const UPDATE_PAGE = join(__dirname, "update.html");
const ICON = join(__dirname, "..", "build", "icon.png");
const ONBOARDING = join(__dirname, "onboarding", "index.html");
const SPLASH = join(__dirname, "splash.html");
const ENGINE_LABEL = { claude: "Claude", codex: "ChatGPT", agy: "Gemini" };
const RELEASES = "https://github.com/estrategistaemgrowth-hub/jurix-desktop/releases/latest";

// Páginas oficiais de instalação de cada IA.
const INSTALL_PAGES = {
  claude: "https://docs.claude.com/pt/docs/claude-code/setup",
  codex: "https://developers.openai.com/codex/cli",
  agy: "https://antigravity.google",
};

// O app se chamava Jurix: quem já tinha instalado continua na mesma pasta de dados (login,
// agentes autorizados, chaves, Python e Node). Antes do bloqueio de janela única, que usa essa pasta.
const LEGACY_DATA = join(app.getPath("appData"), "Jurix");
if (existsSync(LEGACY_DATA)) app.setPath("userData", LEGACY_DATA);
// Ícone e grupo próprios na barra de tarefas do Windows (senão aparece o do Electron).
if (process.platform === "win32") app.setAppUserModelId("work.jurix.desktop");
// Uma janela só: abrir o atalho de novo traz a janela que já está aberta.
const isFirstInstance = app.requestSingleInstanceLock();
/** Aba Agentes da Vya. */
const AGENTS_PATH = "/jurix-ia?tab=agentes";
/** Aberto junto com o computador: fica só ao lado do relógio, sem janela na frente. */
const HIDDEN_ARG = "--segundo-plano";
const startHidden =
  process.argv.includes(HIDDEN_ARG) ||
  (process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin);
if (!isFirstInstance) {
  // Mac: a atualização é manual e o Jurix antigo, se estiver aberto, segura a pasta de dados.
  if (process.platform === "darwin" && existsSync("/Applications/Jurix.app")) {
    dialog.showErrorBox(
      "O Jurix agora é Juvya",
      "Se o Jurix antigo estiver aberto, saia dele (Cmd+Q). Depois apague o Jurix da pasta Aplicativos e abra o Juvya de novo.",
    );
  }
  app.quit();
}

// Config pública (as mesmas que vão no bundle do site); env sobrescreve.
function loadConfig() {
  const file = join(__dirname, "..", "config.json");
  const fromFile = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  return {
    appUrl: process.env.JURIX_URL || fromFile.appUrl || "https://jurix.work",
    supabaseUrl: process.env.JURIX_SUPABASE_URL || fromFile.supabaseUrl || "",
    supabaseKey: process.env.JURIX_SUPABASE_KEY || fromFile.supabaseKey || "",
    engine: process.env.JURIX_ENGINE || fromFile.engine || "",
  };
}

// Progresso do onboarding do app (fica na pasta de dados do usuário, não no instalador).
const statePath = () => join(app.getPath("userData"), "onboarding.json");
function readState() {
  try {
    return JSON.parse(readFileSync(statePath(), "utf8"));
  } catch {
    return {};
  }
}
function saveState(patch) {
  writeFileSync(statePath(), JSON.stringify({ ...readState(), ...patch }));
}

/** IAs instaladas no PC: { claude: "C:\\...\\claude.exe", ... }. */
function scanEngines() {
  const found = {};
  for (const name of ENGINES) {
    const path = findEngine(name);
    if (path) found[name] = path;
  }
  return found;
}

// Ordem: a escolhida pelo usuário em Configurações, a da config/env, a atual, a primeira encontrada.
function chooseEngine(installed, ...wishes) {
  return wishes.find((name) => name && installed[name]) || Object.keys(installed)[0] || null;
}

/** Notas do release (HTML ou lista do GitHub) em itens de texto para a janela. */
function releaseNotes(info) {
  const raw = Array.isArray(info.releaseNotes)
    ? info.releaseNotes.map((n) => n.note || "").join("\n")
    : String(info.releaseNotes || "");
  const items = raw
    .replace(/<\/(li|p|h\d)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .split("\n")
    .map((l) => l.replace(/^\s*[-*•#]+\s*/, "").trim())
    .filter((l) => l.length > 2)
    .slice(0, 8);
  return items.length > 0 ? items : ["Melhorias e correções para o Juvya funcionar melhor."];
}

// Atualização do app numa janela do Juvya: versão nova, o que mudou e progresso.
// Windows: baixa e instala ao reiniciar. Mac (sem assinatura da Apple não há
// instalação automática): abre o download do instalador novo.
function setupUpdates(win) {
  if (!app.isPackaged) return;
  let autoUpdater;
  try {
    ({ autoUpdater } = require("electron-updater"));
  } catch {
    return;
  }
  const mac = process.platform === "darwin";
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  let popup = null;
  let state = null;
  let dismissedVersion = null;
  const send = (patch) => {
    state = { ...state, ...patch };
    if (popup && !popup.isDestroyed()) popup.webContents.send("update:state", state);
  };
  function openPopup() {
    if (popup && !popup.isDestroyed()) return popup.focus();
    popup = new BrowserWindow({
      parent: win,
      modal: true,
      width: 440,
      height: 520,
      resizable: false,
      minimizable: false,
      maximizable: false,
      frame: false,
      show: false,
      backgroundColor: "#ffffff",
      icon: ICON,
      webPreferences: {
        preload: join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    popup.loadFile(UPDATE_PAGE);
    popup.webContents.on("did-finish-load", () => send({}));
    popup.once("ready-to-show", () => popup.show());
  }

  ipcMain.handle("update:start", () => {
    if (mac) {
      shell.openExternal(RELEASES);
      popup?.close();
      return;
    }
    send({ phase: "downloading", percent: 0 });
    autoUpdater.downloadUpdate().catch(() => send({ phase: "error" }));
  });
  ipcMain.handle("update:install", () => autoUpdater.quitAndInstall());
  ipcMain.handle("update:dismiss", () => {
    // "Depois" sem baixar: não insiste nesta versão até reabrir o app.
    if (state?.phase === "available") dismissedVersion = state.version;
    popup?.close();
  });

  autoUpdater.on("update-available", (info) => {
    if (info.version === dismissedVersion || state?.phase === "downloading") return;
    state = {
      phase: "available",
      current: app.getVersion(),
      version: info.version,
      notes: releaseNotes(info),
      manual: mac,
    };
    openPopup();
  });
  autoUpdater.on("download-progress", (p) =>
    send({ phase: "downloading", percent: p.percent, transferred: p.transferred, total: p.total }),
  );
  autoUpdater.on("update-downloaded", () => {
    send({ phase: "ready" });
    openPopup(); // reaparece pronta, mesmo se o usuário fechou durante o download
  });
  autoUpdater.on("error", (e) => {
    console.error("[jurix-desktop] atualização:", e.message);
    if (state?.phase === "downloading") send({ phase: "error" });
  });
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  check();
  setInterval(check, UPDATE_EVERY_MS);
}

app.whenReady().then(() => {
  if (!isFirstInstance) return;
  // Sem o menu padrão do Electron. No Mac fica o mínimo do sistema (barra do topo),
  // senão Cmd+C/Cmd+V/Cmd+Q deixam de funcionar.
  Menu.setApplicationMenu(
    process.platform === "darwin"
      ? Menu.buildFromTemplate([{ role: "appMenu" }, { role: "editMenu" }])
      : null,
  );

  if (process.platform === "darwin") app.dock.setIcon(ICON);

  const config = loadConfig();
  const appOrigin = new URL(config.appUrl).origin;
  /** Origem exata: "https://jurix.work.outro.com" começa igual e não é o Juvya. */
  const isApp = (url) => {
    try {
      return new URL(url).origin === appOrigin;
    } catch {
      return false;
    }
  };
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    title: "Juvya",
    icon: ICON,
    show: !startHidden,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Com a janela escondida a página segue viva: é ela que renova o login usado
      // pela IA local e pelos agentes.
      backgroundThrottling: false,
      preload: join(__dirname, "preload.cjs"),
    },
  });
  const showWindow = () => {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  app.on("second-instance", showWindow);
  app.on("activate", showWindow); // Mac: clique no ícone do Dock

  // O Google bloqueia login OAuth (Agenda, Drive, Meet) em navegador "embutido";
  // sem a marca do Electron no user agent, a janela é tratada como o Chrome que ela é.
  win.webContents.setUserAgent(
    win.webContents.getUserAgent().replace(/ (Electron|jurix-desktop)\/\S+/g, ""),
  );

  // Links para fora do Juvya abrem no navegador padrão, nunca dentro do app.
  // Só http/https vai para o navegador: "about:blank" (imprimir) abria no Windows
  // a tela "Obter um aplicativo para abrir este link".
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!isApp(url) && /^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: isApp(url) ? "allow" : "deny" };
  });

  // O app abre direto no login do Juvya (que manda para o /dashboard quem já está
  // logado), passando pela tela de abertura animada em vez de piscar em branco.
  const AUTH_URL = `${config.appUrl}/auth`;
  win.loadFile(SPLASH);
  win.webContents.once("did-finish-load", () => win.loadURL(AUTH_URL));

  // A landing page não aparece no app (ex.: depois de sair da conta): volta pro login.
  const isLanding = (url) => {
    try {
      const u = new URL(url);
      return u.origin === appOrigin && (u.pathname === "/" || u.pathname === "");
    } catch {
      return false;
    }
  };
  const skipLanding = (_e, url) => {
    if (isLanding(url)) win.loadURL(AUTH_URL);
  };
  win.webContents.on("did-navigate", skipLanding);
  win.webContents.on("did-navigate-in-page", skipLanding);

  setupUpdates(win);

  let lastStatus = "";
  const setStatus = (text) => {
    if (text === lastStatus || win.isDestroyed()) return;
    lastStatus = text;
    // Na janela só a marca Juvya; o motor (Claude, Codex...) fica no log.
    win.setTitle(/trabalhando/.test(text) ? "Juvya · Vya trabalhando" : "Juvya");
    console.log(`[jurix-desktop] IA local: ${text}`);
  };

  let installed = scanEngines();
  let preferred = null;
  let engine = chooseEngine(installed, config.engine);
  let lastScan = Date.now();
  function rescan() {
    installed = scanEngines();
    engine = chooseEngine(installed, preferred, config.engine, engine);
    lastScan = Date.now();
  }

  // Telas de onboarding (arquivos locais) → processo principal.
  ipcMain.handle("onboarding:scan", () => {
    rescan();
    return Object.keys(installed);
  });
  // Instala a IA sozinho (instalador oficial, sem terminal). Se não der, abre a
  // página oficial como plano B.
  ipcMain.handle("onboarding:install", async (_e, name) => {
    if (!ENGINES.includes(name)) return { ok: false, error: "IA desconhecida." };
    const result = await installEngine(name);
    rescan();
    // Saída do instalador fica em install-<ia>.log (pasta de dados do app) para suporte.
    try {
      writeFileSync(join(app.getPath("userData"), `install-${name}.log`), result.log || "");
    } catch {
      /* sem log não trava a instalação */
    }
    if (!result.ok && INSTALL_PAGES[name]) shell.openExternal(INSTALL_PAGES[name]);
    return { ok: result.ok, error: result.error };
  });
  // Estado de cada IA: instalada? conta conectada? (para a tela mostrar "Conectado").
  ipcMain.handle("onboarding:status", async () => {
    rescan();
    const entries = await Promise.all(
      ENGINES.map(async (name) => [
        name,
        installed[name]
          ? { installed: true, ...(await loginStatus(name, installed[name])) }
          : { installed: false, connected: false },
      ]),
    );
    return Object.fromEntries(entries);
  });
  // Login em segundo plano: sem terminal; o navegador abre na página de login da conta.
  ipcMain.handle("onboarding:login", async (_e, name) => {
    if (!installed[name]) return { connected: false };
    await startLogin(name, installed[name], (url) => shell.openExternal(url));
    return loginStatus(name, installed[name]);
  });
  // Python e Node dos agentes: confere e instala o que faltar, numa pasta só do Juvya.
  const dataDir = app.getPath("userData");
  // Pasta de trabalho dos agentes em Documentos: quem já tinha a "Jurix" continua nela.
  const workBrand = existsSync(join(app.getPath("documents"), "Jurix")) ? "Jurix" : "Juvya";
  const runtime = createRuntime({ root: join(dataDir, "ambiente") });
  const prepareComputer = (sender) =>
    runtime
      .prepare((p) => !sender.isDestroyed() && sender.send("computer:progress", p))
      .catch((e) => {
        console.error("[jurix-desktop] ambiente:", e.message);
        return { ready: false, error: "Não consegui preparar agora. Confira a internet e tente de novo." };
      });
  ipcMain.handle("onboarding:computer-status", () => runtime.status());
  ipcMain.handle("onboarding:prepare-computer", (event) => prepareComputer(event.sender));
  ipcMain.handle("onboarding:finish-ai", () => {
    saveState({ aiStepDone: true });
    rescan();
    win.loadURL(`${config.appUrl}/dashboard`);
  });

  // "Anexar pasta" da Vya. Só o Juvya (appOrigin) pode pedir, e nada é lido sem
  // o advogado escolher a pasta na janela do sistema.
  ipcMain.handle("files:pick-folder", async (event) => {
    if (new URL(event.senderFrame.url).origin !== appOrigin) return null;
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: "Escolha a pasta com os documentos",
      properties: ["openDirectory"],
    });
    return canceled || !filePaths[0] ? null : readFolderDocuments(filePaths[0]);
  });

  // "Abrir o Juvya junto com o computador" (tela Agentes). Só o Juvya pode mudar.
  const loginItem = process.platform === "win32" ? { args: [HIDDEN_ARG] } : {};
  const autoStart = () => app.getLoginItemSettings(loginItem).openAtLogin;
  const fromJurix = (event) => new URL(event.senderFrame.url).origin === appOrigin;
  ipcMain.handle("app:get-autostart", (event) => fromJurix(event) && autoStart());
  ipcMain.handle("app:set-autostart", (event, on) => {
    if (!fromJurix(event)) return false;
    // Em desenvolvimento registraria o electron.exe solto no Windows.
    if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: on === true, ...loginItem });
    return autoStart();
  });

  // Sessão do Supabase que o próprio Juvya web grava no localStorage (sb-<ref>-auth-token).
  async function readSession() {
    if (win.isDestroyed() || !isApp(win.webContents.getURL())) return null;
    return win.webContents.executeJavaScript(`(() => {
      const key = Object.keys(localStorage).find((k) => /^sb-[a-z0-9]+-auth-token$/.test(k));
      if (!key) return null;
      try {
        const s = JSON.parse(localStorage.getItem(key));
        return { ref: key.slice(3, -11), token: s.access_token || null };
      } catch { return null; }
    })()`);
  }

  // Primeira vez já dentro do sistema (depois do cadastro e do /boas-vindas da nuvem):
  // mostra a etapa "Conecte sua IA" uma única vez.
  function maybeShowAiStep(session) {
    if (!session?.token || readState().aiStepDone) return;
    const path = new URL(win.webContents.getURL()).pathname;
    if (["/auth", "/login", "/boas-vindas"].some((p) => path.startsWith(p))) return;
    win.loadFile(ONBOARDING);
  }

  // A chave pública (publishable) do Supabase é a mesma que o site manda em toda
  // requisição; o app a pega do tráfego do próprio Juvya em vez de exigir config.
  let apiKey = config.supabaseKey;
  // Um só listener por sessão (o Electron substitui o anterior): também marca as
  // chamadas à API do Juvya com X-Jurix-Desktop, para a nuvem usar a IA deste PC.
  // No navegador comum o cabeçalho não existe e a IA é a do escritório.
  win.webContents.session.webRequest.onBeforeSendHeaders(
    { urls: ["https://*.supabase.co/*", `${appOrigin}/api/*`] },
    (details, callback) => {
      const headers = details.requestHeaders;
      if (details.url.startsWith(appOrigin)) headers["X-Jurix-Desktop"] = app.getVersion();
      else if (!apiKey && headers.apikey) apiKey = headers.apikey;
      callback({ requestHeaders: headers });
    },
  );

  const rpc = createRpc({
    getApiKey: () => apiKey,
    getAuth: async () => {
      const session = await readSession();
      if (!session) return null;
      maybeShowAiStep(session);
      // Sem URL na config, ela sai da própria chave da sessão (sb-<ref>-auth-token).
      return {
        token: session.token,
        supabaseUrl: config.supabaseUrl || `https://${session.ref}.supabase.co`,
      };
    },
  });

  // Cota de cada IA para o seletor do chat: { claude: { windows, updatedAt, limited? }, ... }.
  // O Codex grava a cota nas próprias sessões; lê já na abertura.
  const status = {};
  const codexNow = codexQuota();
  if (codexNow) status.codex = codexNow;

  const worker = createWorker({
    rpc,
    heartbeat: () => ({ engine, available: Object.keys(installed), status }),
    onPreferred: (name) => {
      preferred = name;
      engine = chooseEngine(installed, preferred, engine);
    },
    // A conversa pode pedir uma IA específica (seletor do chat); se ela não estiver
    // instalada, usa a do computador. Motor fixado na hora de pegar a tarefa.
    execute: async (request, onPartial) => {
      const name = installed[request.engine] ? request.engine : engine;
      try {
        const { reply, quota } = await runJob(name, installed[name], request, onPartial);
        status[name] = quota || { ...status[name], limited: false };
        return { ...reply, engine: name };
      } catch (e) {
        if (LIMIT_RE.test(e.message)) {
          status[name] = { ...status[name], limited: true, updatedAt: Date.now() };
        }
        throw e;
      }
    },
  });

  const notes = new Set(); // sem referência o clique se perde na coleta de lixo
  function notify(result) {
    const text = notificationFor(result);
    if (!text || !Notification.isSupported()) return;
    const note = new Notification({ ...text, icon: ICON });
    notes.add(note);
    note.on("click", () => {
      notes.delete(note);
      showWindow();
      const thread = /^[0-9a-f-]{36}$/i.test(result.threadId || "") ? result.threadId : null;
      win.loadURL(`${config.appUrl}${thread ? `/jurix-ia?thread=${thread}` : AGENTS_PATH}`);
    });
    note.on("close", () => notes.delete(note));
    note.show();
  }

  // ── Agentes que trabalham neste computador ────────────────────────────────
  const api = createApi({ appUrl: config.appUrl, version: app.getVersion(), getAuth: readSession });
  // Chaves das conexões ficam no cofre do sistema (Credenciais do Windows / Keychain).
  const safe = {
    encrypt(text) {
      if (!safeStorage.isEncryptionAvailable())
        throw new Error("Este computador não tem cofre de senhas disponível para guardar a chave.");
      return safeStorage.encryptString(text).toString("base64");
    },
    decrypt(stored) {
      try {
        return safeStorage.decryptString(Buffer.from(stored, "base64"));
      } catch {
        // Cofre trocado (outro usuário do sistema, ou o Chaveiro do Mac depois da troca de nome do app).
        throw Object.assign(new Error("Não consegui ler a chave guardada neste computador. Desconecte e conecte de novo."), { fatal: true });
      }
    },
  };
  const connections = createConnections({ file: join(dataDir, "conexoes.json"), safe, runtime });
  const bridge = createBridge();
  const browser = createBrowser({ BrowserWindow, session, dialog });
  // Voz e imagem (chave da OpenAI do próprio advogado) e modelo que roda nesta máquina.
  const media = createMedia({ file: join(dataDir, "midia.json"), safe });
  const localModel = createLocalModel({ file: join(dataDir, "modelo-local.json") });
  const toPage = (channel, payload) => {
    if (!win.isDestroyed() && isApp(win.webContents.getURL())) win.webContents.send(channel, payload);
  };
  const local = createLocalAgents({
    api,
    bridge,
    runtime,
    connections,
    browser,
    media,
    localModel,
    grantsFile: join(dataDir, "agentes.json"),
    workRoot: join(app.getPath("documents"), workBrand, "Agentes"),
    getEngine: (wish) => {
      const name = installed[wish] ? wish : engine;
      return name ? { name, path: installed[name] } : null;
    },
    // Trabalho pedido pelo celular: de tempos em tempos conta por lá em que etapa está.
    onProgress: ({ agentId, runId, name, step, channel }) => {
      if (chats[channel]) void chats[channel].send(`${name} ainda está trabalhando: ${step.toLowerCase()}.`).catch(() => {});
      else void api({ action: "andamento", id: agentId, runId, texto: step }).catch(() => {});
    },
    onEvent: (event) => {
      toPage("agents:event", event);
      if (chats[event.channel] && event.state !== "working")
        void chats[event.channel].send(event.ok ? event.remote || `${event.name} terminou.` : `${event.name} não terminou: ${event.error}`).catch(() => {});
      if (event.state === "working") return setStatus(`${event.name} trabalhando (${event.step})`);
      // Com a janela na frente a própria tela avisa; escondida, vira notificação.
      if (event.trigger === "horario" || !win.isFocused())
        notify({ ...event, agent: event.name, status: event.ok ? 200 : 500 });
    },
  });

  /** Direto do banco (RLS), com o login do usuário: o que a página diz não vale como prova. */
  async function cloudRows(path, failure) {
    const session = await readSession();
    if (!session?.token || !apiKey) throw new Error("Entre no Juvya primeiro.");
    const base = config.supabaseUrl || `https://${session.ref}.supabase.co`;
    const res = await fetch(`${base}/rest/v1/${path}`, {
      headers: { apikey: apiKey, Authorization: `Bearer ${session.token}` },
    });
    if (!res.ok) throw new Error(failure);
    return res.json();
  }
  const cloudAgents = (filter = "") =>
    cloudRows(
      `ai_agents?select=id,name,role,instructions,routine,areas,computer,notes${filter}`,
      "Não consegui ler seus agentes agora.",
    );
  /** Janela do sistema; com o app só no ícone ao lado do relógio, abre solta. */
  const ask = (options) =>
    win.isVisible() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
  const clip = (text, max) =>
    text.length > max ? `${text.slice(0, max)}… (cortado aqui: o texto inteiro está na aba Agentes)` : text;
  const guard = (handler) => async (event, ...args) => {
    if (!fromJurix(event)) return { error: "Indisponível." };
    try {
      return await handler(event, ...args);
    } catch (e) {
      return { error: e.message };
    }
  };
  const isId = (v) => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v);

  ipcMain.handle(
    "agents:computer",
    guard(async () => {
      const cloud = await cloudAgents().catch(() => []);
      const granted = local.grants();
      return {
        runtime: await runtime.status(),
        engines: Object.keys(installed),
        running: local.running(),
        connections: connections.list(),
        media: media.status(),
        localModel: localModel.status(),
        // valid: a autorização é para o texto atual do agente.
        grants: Object.fromEntries(
          cloud
            .filter((a) => granted[a.id])
            .map((a) => [
              a.id,
              { ...granted[a.id], fingerprint: undefined, valid: fingerprint(a) === granted[a.id].fingerprint },
            ]),
        ),
      };
    }),
  );
  ipcMain.handle("agents:prepare", guard((event) => prepareComputer(event.sender)));
  const LEVEL_TEXT = {
    pasta:
      `Ele vai criar e alterar arquivos só na pasta de trabalho dele (Documentos › ${workBrand} › Agentes) e na pasta que você escolher. Com o Claude ele não usa o terminal; com o ChatGPT ou o Gemini, os comandos rodam na área protegida da própria IA.`,
    livre:
      "SEM TRAVA: ele vai usar o terminal, Python, a internet e os arquivos deste computador sem perguntar a cada passo. A IA mantém a revisão de segurança dela, mas um agente assim pode alterar ou apagar arquivos. Autorize só agentes cujas instruções você escreveu ou conferiu.",
  };
  // A autorização é sempre numa janela do sistema: uma página não autoriza a si mesma.
  ipcMain.handle(
    "agents:grant",
    guard(async (_e, id, options = {}) => {
      if (!isId(id)) return { error: "Agente não encontrado." };
      const [agent] = await cloudAgents(`&id=eq.${id}`);
      if (!agent) return { error: "Agente não encontrado." };
      if (agent.computer === "nao") {
        local.revoke(id);
        return { granted: false };
      }
      // A página diz quais conexões este agente usa; sem dizer, todas.
      // Autorizar de novo (caderno ou skill mudou) mantém a escolha anterior.
      const prior = local.grants()[id];
      const wanted = Array.isArray(options.connections)
        ? options.connections.map(String)
        : (prior?.connections ?? null);
      const available = connections.list().filter((c) => !wanted || wanted.includes(c.id));
      // Navegador: quem liga é o cadastro do agente (área "navegador"), nunca a página.
      const browses = agent.computer === "livre" && (agent.areas || []).includes("navegador");
      const speaks = (agent.areas || []).includes("midia");
      const { response, checkboxChecked } = await dialog.showMessageBox(win, {
        // Sem trava total: só marcando aqui, à mão, neste computador.
        ...(agent.computer === "livre" && {
          checkboxLabel: "Sem trava total: desligar também a revisão de segurança da IA (não recomendado)",
          checkboxChecked: prior?.bypass === true,
        }),
        type: agent.computer === "livre" ? "warning" : "question",
        buttons: ["Autorizar neste computador", "Cancelar"],
        defaultId: 1,
        cancelId: 1,
        title: "Juvya",
        message: `Autorizar ${agent.name} a trabalhar neste computador?`,
        detail: [
          LEVEL_TEXT[agent.computer],
          browses
            ? "NAVEGADOR: ele abre sites numa janela do Juvya, lê, clica e preenche formulários. Os logins que você fizer nessa janela ficam guardados só para ele, neste computador. Senha e captcha quem resolve é você; ele nunca digita senha. Não entre ali em banco nem em sistema onde um clique errado tenha consequência."
            : "",
          speaks
            ? "VOZ E IMAGEM: ele pode criar imagens e áudios e passar áudios para texto com a sua chave da OpenAI. O custo cai na sua conta da OpenAI, e o que ele manda para lá sai deste computador."
            : "",
          available.length
            ? `Ele também poderá usar as suas conexões: ${available.map((c) => c.name).join(", ")}.`
            : "",
          `Instruções dele:\n${clip(agent.instructions, 700)}`,
          agent.routine ? `O que ele faz sozinho, no horário:\n${clip(agent.routine, 400)}` : "",
          agent.notes?.length
            ? `Caderno dele (${agent.notes.length}):\n${clip(agent.notes.map((n) => `- ${n}`).join("\n"), 400)}`
            : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      });
      if (response !== 0) return { granted: false };
      let folder = local.grants()[id]?.folder ?? null;
      if (options.pickFolder) {
        const picked = await dialog.showOpenDialog(win, {
          title: `Pasta que ${agent.name} pode usar`,
          properties: ["openDirectory", "createDirectory"],
        });
        if (!picked.canceled && picked.filePaths[0]) folder = picked.filePaths[0];
      }
      // ponytail: toda conexão vale para todo agente autorizado; escolher por agente
      // quando alguém tiver conexão que não deva ir para todos.
      local.grant(agent, {
        level: agent.computer,
        folder,
        connections: available.map((c) => c.id),
        bypass: checkboxChecked === true,
        browser: browses,
        media: speaks,
      });
      return { granted: true, folder };
    }),
  );
  ipcMain.handle("agents:revoke", guard((_e, id) => (isId(id) && local.revoke(id), { granted: false })));
  // Pedido escrito que chega pela página a um agente sem trava: confirma aqui, mostrando
  // o pedido, uma vez por agente a cada abertura do app. Página adulterada (ou texto
  // plantado num documento) não manda um agente sem trava trabalhar sozinha.
  const trustedChat = new Set();
  ipcMain.handle(
    "agents:run",
    guard(async (_e, { agentId, request, trigger } = {}) => {
      if (!isId(agentId)) return { error: "Agente não encontrado." };
      const text = typeof request === "string" ? request.slice(0, 4000) : undefined;
      const grant = local.grants()[agentId];
      if (text && grant?.level === "livre" && !trustedChat.has(agentId)) {
        const { response } = await ask({
          type: "warning",
          buttons: ["Mandar e permitir até fechar o Juvya", "Cancelar"],
          defaultId: 1,
          cancelId: 1,
          title: "Juvya",
          message: `Mandar este pedido a ${grant.name || "este agente"}, que trabalha sem trava neste computador?`,
          detail: `${clip(text, 600)}\n\nPermitindo, os próximos pedidos que você escrever para ele seguem direto até você fechar o Juvya.`,
        });
        if (response !== 0) return { ok: false, error: "Você cancelou o pedido." };
        trustedChat.add(agentId);
      }
      return local.run({ agentId, trigger: trigger === "conversa" ? "conversa" : "manual", request: text });
    }),
  );
  ipcMain.handle("agents:stop", guard((_e, id) => ({ stopped: isId(id) && local.stop(id) })));
  ipcMain.handle(
    "agents:open-folder",
    guard(async (_e, id) => {
      const [agent] = isId(id) ? await cloudAgents(`&id=eq.${id}`) : [];
      if (!agent) return { error: "Agente não encontrado." };
      const dir = local.workDir(agent.name);
      mkdirSync(dir, { recursive: true });
      return { error: (await shell.openPath(dir)) || undefined };
    }),
  );
  // Conexão nova roda um programa de fora: também só com a janela do sistema.
  ipcMain.handle(
    "connections:add",
    guard(async (_e, input = {}) => {
      const parsed = parseConnection(input);
      const { response } = await dialog.showMessageBox(win, {
        type: "warning",
        buttons: ["Conectar", "Cancelar"],
        defaultId: 1,
        cancelId: 1,
        title: "Juvya",
        message: `Conectar "${parsed.name}" aos seus agentes?`,
        detail: [
          parsed.url
            ? `Endereço: ${parsed.url}`
            : `Programa que será baixado e executado neste computador:\n${parsed.command} ${parsed.args.join(" ")}`,
          input.readOnly === false
            ? "Os agentes poderão consultar E alterar dados nesse sistema."
            : "Os agentes só poderão consultar dados nesse sistema.",
          "Conecte apenas sistemas que você conhece: o que eles devolvem é lido pelos seus agentes.",
        ].join("\n\n"),
      });
      if (response !== 0) return { cancelled: true };
      await connections.add(input);
      return { connections: connections.list() };
    }),
  );
  ipcMain.handle(
    "connections:remove",
    guard((_e, id) => (connections.remove(String(id)), { connections: connections.list() })),
  );

  // Voz e imagem: a chave fica cifrada aqui; a página só manda guardar ou apagar.
  ipcMain.handle("media:connect", guard((_e, key, imageModel) => media.connect(key, imageModel)));
  ipcMain.handle("media:disconnect", guard(() => media.disconnect()));
  // Modelo local: ligar troca a IA de todos os agentes deste computador; confirma na janela do sistema.
  ipcMain.handle("local-model:scan", guard(() => localModel.scan()));
  ipcMain.handle("local-model:off", guard(() => localModel.off()));
  ipcMain.handle(
    "local-model:set",
    guard(async (_e, choice) => {
      const provider = String(choice?.provider || "");
      const model = String(choice?.model || "");
      const { response } = await dialog.showMessageBox(win, {
        type: "question",
        buttons: ["Usar o modelo local", "Cancelar"],
        defaultId: 1,
        cancelId: 1,
        title: "Juvya",
        message: `Usar o modelo local ${model} nos agentes deste computador?`,
        detail:
          "Os agentes que trabalham no computador passam a pensar nesse modelo, que roda nesta máquina: nada do que eles leem sai daqui e não gasta a sua assinatura. Modelo local costuma ser mais lento e errar mais que o Claude ou o ChatGPT: confira o resultado. O chat da Vya continua na sua assinatura.",
      });
      return response === 0 ? localModel.set({ provider, model }) : localModel.status();
    }),
  );

  const agents = createAgentClock({
    appUrl: config.appUrl,
    version: app.getVersion(),
    getAuth: readSession,
    onResult: notify,
    getLocal: local.granted,
    onRun: (run) => void local.run({ agentId: run.id, trigger: "horario" }),
  });
  // Celular que comanda este computador: só depois de confirmado AQUI, numa janela do
  // sistema. Quem roubou o login consegue conectar outro celular, mas não confirmar aqui.
  let refusedPhone = null;
  let askingPhone = null;
  async function checkPhone() {
    const [link] = await cloudRows(
      "ai_remote_links?select=phone&verified_at=not.is.null&limit=1",
      "Não consegui conferir o celular conectado.",
    );
    if (!link?.phone) return false;
    if (readState().remotePhone === link.phone) return true;
    if (refusedPhone === link.phone) return false;
    const { response } = await ask({
      type: "question",
      buttons: ["Atender este celular", "Não atender"],
      defaultId: 1,
      cancelId: 1,
      title: "Juvya",
      message: `Atender neste computador os pedidos do celular +${link.phone}?`,
      detail:
        "Esse celular foi conectado à sua Vya pelo WhatsApp. Confirme só se o número é seu: os pedidos que chegarem dele serão executados pelos seus agentes neste computador.",
    });
    if (response !== 0) {
      refusedPhone = link.phone;
      return false;
    }
    saveState({ remotePhone: link.phone });
    return true;
  }
  /** Uma janela só, mesmo com duas perguntas ao mesmo tempo. */
  const phoneAllowed = () => (askingPhone ??= checkPhone().finally(() => (askingPhone = null)));
  // Pedidos do WhatsApp do próprio advogado (só depois que ele conecta o celular).
  const remoteInbox = createRemoteInbox({
    rpc,
    api,
    allow: phoneAllowed,
    onRun: (run) =>
      void local.run({ agentId: run.agent_id, request: run.request, trigger: "manual", channel: "whatsapp" }),
  });

  // Telegram: bot do próprio advogado, consultado daqui. Só comanda a conversa que ele
  // confirmou numa janela deste computador.
  const telegram = createTelegram({
    file: join(dataDir, "telegram.json"),
    safe,
    api,
    onRun: (run) =>
      void local.run({ agentId: run.agent_id, request: run.request, trigger: "manual", channel: "telegram" }),
    confirmChat: async ({ name }) =>
      (
        await ask({
          type: "question",
          buttons: ["Atender esta conversa", "Não atender"],
          defaultId: 1,
          cancelId: 1,
          title: "Juvya",
          message: `Atender neste computador os pedidos do Telegram de ${name}?`,
          detail:
            "Essa conversa mandou o código que o Juvya mostrou. Confirme só se é você: os pedidos que chegarem dela serão executados pelos seus agentes neste computador.",
        })
      ).response === 0,
    // Nota de voz: a transcrição é a do escritório, a mesma do ditado da Vya.
    transcribe: async (buffer) => {
      const token = (await readSession())?.token;
      if (!token) return null;
      const form = new FormData();
      form.append("audio", new Blob([buffer], { type: "audio/ogg" }), "pedido.ogg");
      const res = await fetch(`${config.appUrl}/api/jurix-ia/transcribe`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "X-Jurix-Desktop": app.getVersion() },
        body: form,
      });
      return res.ok ? String((await res.json()).text || "").trim() || null : null;
    },
  });
  telegram.start();
  ipcMain.handle("telegram:status", guard(() => telegram.status()));
  ipcMain.handle("telegram:connect", guard((_e, token) => telegram.connect(token)));
  ipcMain.handle("telegram:pair", guard(() => telegram.pair()));
  ipcMain.handle("telegram:disconnect", guard(() => telegram.disconnect()));

  // Discord e Slack: bot do próprio advogado num canal dele, consultado daqui. Só comanda
  // a pessoa que mandou o código e foi confirmada numa janela deste computador.
  const chats = { telegram };
  for (const [id, driver] of [["discord", discordDriver], ["slack", slackDriver]]) {
    const chat = createChannel(driver, {
      file: join(dataDir, `${id}.json`),
      safe,
      api,
      onRun: (run) =>
        void local.run({ agentId: run.agent_id, request: run.request, trigger: "manual", channel: id }),
      confirmChat: async ({ name, channel }) =>
        (
          await ask({
            type: "question",
            buttons: ["Atender esta pessoa", "Não atender"],
            defaultId: 1,
            cancelId: 1,
            title: "Juvya",
            message: `Atender neste computador os pedidos de ${name} pelo ${driver.label}?`,
            detail: `Essa pessoa mandou no canal ${channel} o código que o Juvya mostrou. Confirme só se é você: os pedidos que chegarem dela serão executados pelos seus agentes neste computador. As respostas saem nesse canal, e quem estiver nele lê: use um canal privado, só seu.`,
          })
        ).response === 0,
    });
    chats[id] = chat;
    chat.start();
    ipcMain.handle(`${id}:status`, guard(() => chat.status()));
    ipcMain.handle(`${id}:connect`, guard((_e, token, channel) => chat.connect(token, channel)));
    ipcMain.handle(`${id}:pair`, guard(() => chat.pair()));
    ipcMain.handle(`${id}:disconnect`, guard(() => chat.disconnect()));
  }
  const chatConnected = () => Object.values(chats).some((chat) => chat.connected());

  // Ícone ao lado do relógio: fechar a janela não para os agentes que têm horário.
  // Quem não usa agentes continua como antes: fechar encerra o app.
  const tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
  let quitting = false;
  tray.setToolTip("Juvya");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Abrir o Juvya", click: showWindow },
      {
        label: "Agentes",
        click: () => {
          showWindow();
          win.loadURL(`${config.appUrl}${AGENTS_PATH}`);
        },
      },
      { type: "separator" },
      { label: "Sair", click: () => app.quit() },
    ]),
  );
  tray.on("click", showWindow);
  app.on("before-quit", () => {
    quitting = true;
  });
  win.on("close", (event) => {
    if (quitting || (agents.scheduled() === 0 && !agents.remote() && !chatConnected())) return;
    event.preventDefault();
    win.hide();
    if (readState().trayHintShown || !Notification.isSupported()) return;
    saveState({ trayHintShown: true });
    new Notification({
      title: "O Juvya continua trabalhando",
      body: "Seus agentes seguem trabalhando. Para encerrar, use o ícone ao lado do relógio.",
      icon: ICON,
    }).show();
  });

  ipcMain.handle("agents:refresh", guard(() => (agents.wake(), {})));

  // Celular conectado ou agente trabalhando: o computador não suspende sozinho
  // (a tela pode apagar). Fechar a tampa ou desligar ainda interrompe.
  let awake = null;
  const keepAwake = (on) => {
    if (on && awake === null) awake = powerSaveBlocker.start("prevent-app-suspension");
    else if (!on && awake !== null) {
      powerSaveBlocker.stop(awake);
      awake = null;
    }
  };

  let busy = false;
  let lastError = "";
  let phoneSeen = false;
  const timer = setInterval(async () => {
    void agents.tick(); // em paralelo: é a volta abaixo que executa a IA que o agente pede
    if (agents.remote()) void remoteInbox();
    // Celular recém-conectado: pergunta já, sem esperar o primeiro pedido.
    if (agents.remote() && !phoneSeen) void phoneAllowed().catch(() => {});
    phoneSeen = agents.remote();
    keepAwake(agents.remote() || chatConnected() || local.running().length > 0);
    if (busy) return;
    busy = true;
    if (Date.now() - lastScan >= RESCAN_EVERY_MS) rescan();
    const label = engine ? ENGINE_LABEL[engine] : "nenhuma IA instalada";
    try {
      const { running } = await worker.tick();
      setStatus(
        !engine
          ? "nenhuma IA instalada (usando a IA do Juvya)"
          : running > 0
            ? `${label} trabalhando (${running})`
            : `${label} conectado`,
      );
      lastError = "";
    } catch (e) {
      setStatus(e.code === "NO_SESSION" ? `${label} (entre no Juvya)` : `${label} sem conexão`);
      // Registra o erro uma vez, não a cada volta do laço.
      if (e.code !== "NO_SESSION" && e.message !== lastError) {
        console.error("[jurix-desktop]", e.message);
      }
      lastError = e.message;
    } finally {
      busy = false;
    }
  }, TICK_MS);

  app.on("before-quit", () => {
    clearInterval(timer);
    disposeWarm(); // o Claude de reserva não fica rodando depois de fechar o app
    local.stopAll(); // nem a IA de um agente no meio do trabalho
    browser.closeAll(); // nem a janela de navegador dele
    bridge.stop();
  });
});

app.on("window-all-closed", () => app.quit());
