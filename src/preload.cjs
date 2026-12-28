// Ponte das telas de onboarding (arquivos locais do app) com o processo principal.
// O site jurix.work roda na mesma janela e recebe SÓ o "anexar pasta" e o "abrir com o computador": o processo
// principal confere que o pedido veio do Juvya e abre a janela de escolha do sistema.
// As outras funções (onboarding, atualização) só existem nos arquivos do próprio app.
const { contextBridge, ipcRenderer } = require("electron");

if (location.protocol !== "file:") {
  contextBridge.exposeInMainWorld("jurixDesktop", {
    pickFolderDocuments: () => ipcRenderer.invoke("files:pick-folder"),
    // Tela Agentes: abrir o Juvya junto com o computador.
    getAutoStart: () => ipcRenderer.invoke("app:get-autostart"),
    setAutoStart: (on) => ipcRenderer.invoke("app:set-autostart", on === true),
    // Agentes que trabalham neste computador (0.3+). Autorizar e conectar abrem uma
    // janela do sistema: a página só pede.
    agents: {
      computer: () => ipcRenderer.invoke("agents:computer"),
      prepare: () => ipcRenderer.invoke("agents:prepare"),
      grant: (id, options) => ipcRenderer.invoke("agents:grant", id, options),
      revoke: (id) => ipcRenderer.invoke("agents:revoke", id),
      run: (params) => ipcRenderer.invoke("agents:run", params),
      stop: (id) => ipcRenderer.invoke("agents:stop", id),
      openFolder: (id) => ipcRenderer.invoke("agents:open-folder", id),
      addConnection: (input) => ipcRenderer.invoke("connections:add", input),
      removeConnection: (id) => ipcRenderer.invoke("connections:remove", id),
      // Voz e imagem: chave da OpenAI do próprio advogado, cifrada neste computador.
      media: {
        connect: (key, imageModel) => ipcRenderer.invoke("media:connect", key, imageModel),
        disconnect: () => ipcRenderer.invoke("media:disconnect"),
      },
      // Modelo que roda nesta máquina (Ollama, LM Studio); ligar confirma numa janela do sistema.
      localModel: {
        scan: () => ipcRenderer.invoke("local-model:scan"),
        set: (choice) => ipcRenderer.invoke("local-model:set", choice),
        off: () => ipcRenderer.invoke("local-model:off"),
      },
      // Telegram: o token fica só neste computador; a conversa é confirmada numa janela do sistema.
      telegram: {
        status: () => ipcRenderer.invoke("telegram:status"),
        connect: (token) => ipcRenderer.invoke("telegram:connect", token),
        pair: () => ipcRenderer.invoke("telegram:pair"),
        disconnect: () => ipcRenderer.invoke("telegram:disconnect"),
      },
      // Discord e Slack (0.3.1+): mesmo molde, com o canal onde o bot foi convidado.
      discord: {
        status: () => ipcRenderer.invoke("discord:status"),
        connect: (token, channel) => ipcRenderer.invoke("discord:connect", token, channel),
        pair: () => ipcRenderer.invoke("discord:pair"),
        disconnect: () => ipcRenderer.invoke("discord:disconnect"),
      },
      slack: {
        status: () => ipcRenderer.invoke("slack:status"),
        connect: (token, channel) => ipcRenderer.invoke("slack:connect", token, channel),
        pair: () => ipcRenderer.invoke("slack:pair"),
        disconnect: () => ipcRenderer.invoke("slack:disconnect"),
      },
      // A tela mudou agentes ou conectou o celular: o relógio confere agora.
      refresh: () => ipcRenderer.invoke("agents:refresh"),
      /** canal: "agents:event" (o que cada agente faz) ou "computer:progress" (instalação). */
      on(channel, callback) {
        if (!["agents:event", "computer:progress"].includes(channel)) return () => {};
        const handler = (_e, payload) => callback(payload);
        ipcRenderer.on(channel, handler);
        return () => ipcRenderer.removeListener(channel, handler);
      },
    },
  });
} else {
  contextBridge.exposeInMainWorld("jurixDesktop", {
    platform: process.platform,
    scanEngines: () => ipcRenderer.invoke("onboarding:scan"),
    engineStatus: () => ipcRenderer.invoke("onboarding:status"),
    installEngine: (engine) => ipcRenderer.invoke("onboarding:install", engine),
    openLogin: (engine) => ipcRenderer.invoke("onboarding:login", engine),
    finishAiStep: () => ipcRenderer.invoke("onboarding:finish-ai"),
    // Python e Node dos agentes.
    computerStatus: () => ipcRenderer.invoke("onboarding:computer-status"),
    prepareComputer: () => ipcRenderer.invoke("onboarding:prepare-computer"),
    onComputerProgress: (cb) => ipcRenderer.on("computer:progress", (_e, p) => cb(p)),
    // Janela de atualização (update.html).
    onUpdate: (cb) => ipcRenderer.on("update:state", (_e, state) => cb(state)),
    startUpdate: () => ipcRenderer.invoke("update:start"),
    installUpdate: () => ipcRenderer.invoke("update:install"),
    dismissUpdate: () => ipcRenderer.invoke("update:dismiss"),
  });
}
