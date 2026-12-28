// Ponte das telas de onboarding (arquivos locais do app) com o processo principal.
// O site jurix.work roda na mesma janela e recebe SÓ o "anexar pasta" e o "abrir com o computador": o processo
// principal confere que o pedido veio do Jurix e abre a janela de escolha do sistema.
// As outras funções (onboarding, atualização) só existem nos arquivos do próprio app.
const { contextBridge, ipcRenderer } = require("electron");

if (location.protocol !== "file:") {
  contextBridge.exposeInMainWorld("jurixDesktop", {
    pickFolderDocuments: () => ipcRenderer.invoke("files:pick-folder"),
    // Tela Agentes: abrir o Jurix junto com o computador.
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
      // Telegram: o token fica só neste computador; a conversa é confirmada numa janela do sistema.
      telegram: {
        status: () => ipcRenderer.invoke("telegram:status"),
        connect: (token) => ipcRenderer.invoke("telegram:connect", token),
        pair: () => ipcRenderer.invoke("telegram:pair"),
        disconnect: () => ipcRenderer.invoke("telegram:disconnect"),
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
