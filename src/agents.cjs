/** Chamadas a /api/agentes com o login do usuário; resposta em etapas devolve só o fim. */
function createApi({ appUrl, version, getAuth, fetchImpl = fetch }) {
  return async (body) => {
    const token = (await getAuth())?.token;
    if (!token) throw Object.assign(new Error("Entre no Jurix para o agente trabalhar."), { code: "NO_SESSION" });
    const res = await fetchImpl(`${appUrl}/api/agentes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Jurix-Desktop": version },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (res.headers.get("content-type")?.includes("application/x-ndjson")) {
      const done = parseDone(text);
      if (!done) throw new Error("A conexão com o Jurix caiu no meio.");
      if (done.status >= 400) throw new Error(done.body?.error || "O Jurix não conseguiu concluir.");
      return done.body;
    }
    let json = {};
    try {
      json = JSON.parse(text || "{}");
    } catch {
      /* resposta que não é JSON (queda do servidor) */
    }
    if (!res.ok) throw new Error(json.error || `O Jurix respondeu com erro (${res.status}).`);
    return json;
  };
}

/**
 * Pedidos que o advogado mandou pelo WhatsApp: pega um por vez (RPC) e manda a
 * nuvem atender com a sessão dele; os agentes que usam o computador voltam em
 * `runs` para começar aqui.
 */
function createRemoteInbox({ rpc, api, onRun, allow = async () => true, now = Date.now, log = console, everyMs = 5_000 }) {
  let nextAt = 0;
  let busy = false;
  return async function tick() {
    if (busy || now() < nextAt) return;
    busy = true;
    nextAt = now() + everyMs;
    try {
      const rows = await rpc("claim_ai_remote_command");
      const id = Array.isArray(rows) ? rows[0]?.id : null;
      if (!id) return;
      nextAt = 0; // pode haver outro na fila
      // Celular que o dono não confirmou neste computador: o pedido não é atendido.
      if (!(await allow())) return;
      const { runs = [] } = await api({ action: "remoto", id });
      for (const run of runs) onRun(run);
    } catch (e) {
      if (e.code !== "NO_SESSION") log.error(`[jurix-desktop] whatsapp: ${e.message}`);
    } finally {
      busy = false;
    }
  };
}

// Relógio dos agentes: de minuto em minuto pergunta ao Jurix se algum agente do
// usuário está na hora. A nuvem decide e roda (com a sessão dele); aqui só chega
// o resultado, que vira notificação. A IA continua vindo pela fila (worker.cjs).

const EVERY_MS = 60_000;
/** Sem agente com horário, ou com erro (plano, banco sem a migration): bate menos. */
const IDLE_EVERY_MS = 5 * 60_000;

/** Última linha {"done"} da resposta em etapas; null = conexão caiu no meio. */
function parseDone(text) {
  for (const line of text.trim().split("\n").reverse()) {
    try {
      const event = JSON.parse(line);
      if (event.done) return event.done;
    } catch {
      /* linha cortada */
    }
  }
  return null;
}

/**
 * getAuth(): { token } ou null (fora do Jurix/deslogado).
 * onResult({ agent, status, summary, pending, quiet, threadId, error }).
 * getLocal(): ids dos agentes autorizados a rodar neste computador; quando é a vez
 * de um deles a nuvem devolve { run } e onRun(run) começa aqui.
 */
function createAgentClock({ appUrl, version, getAuth, onResult, getLocal = () => [], onRun = () => {}, fetchImpl = fetch, now = Date.now, log = console }) {
  let nextAt = 0;
  let busy = false;
  let scheduled = 0;
  let remote = false;
  let lastError = "";

  async function tick() {
    if (busy || now() < nextAt) return;
    busy = true;
    try {
      const token = (await getAuth())?.token;
      if (!token) return; // sem login: tenta na próxima volta
      nextAt = now() + EVERY_MS;
      const res = await fetchImpl(`${appUrl}/api/agentes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "X-Jurix-Desktop": version,
        },
        body: JSON.stringify({ action: "tick", local: getLocal() }),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`agentes (${res.status}): ${text.slice(0, 200)}`);
      if (res.headers.get("content-type")?.includes("application/x-ndjson")) {
        const done = parseDone(text);
        if (!done) throw new Error("agentes: a conexão caiu antes do fim.");
        scheduled = done.body.scheduled ?? scheduled;
        remote = Boolean(done.body.remote);
        nextAt = 0; // pode haver outro agente na mesma hora
        onResult({ ...done.body, status: done.status });
      } else {
        const state = JSON.parse(text);
        scheduled = state.scheduled ?? 0;
        remote = Boolean(state.remote);
        if (state.run) {
          nextAt = 0;
          onRun(state.run);
        } else if (scheduled === 0) nextAt = now() + IDLE_EVERY_MS;
      }
      lastError = "";
    } catch (e) {
      nextAt = now() + IDLE_EVERY_MS;
      if (e.message !== lastError) log.error(`[jurix-desktop] ${e.message}`);
      lastError = e.message;
    } finally {
      busy = false;
    }
  }

  // wake: a tela mudou algo (celular conectado, agente novo): pergunta já.
  return { tick, scheduled: () => scheduled, remote: () => remote, wake: () => (nextAt = 0) };
}

/** Texto da notificação; null = nada que mereça interromper. */
function notificationFor(result) {
  if (result.quiet) return null;
  if (result.status >= 400)
    return { title: `${result.agent} não terminou`, body: result.error || "Tente executar de novo em Agentes." };
  const pending = result.pending || 0;
  return {
    title:
      pending > 0
        ? `${result.agent}: ${pending} ${pending === 1 ? "item espera" : "itens esperam"} você`
        : `${result.agent} terminou`,
    // Só a contagem e o nome: a tela de bloqueio não mostra dado de cliente.
    body: "Clique para ver no Jurix.",
  };
}

module.exports = { createApi, createRemoteInbox, createAgentClock, notificationFor, parseDone, EVERY_MS, IDLE_EVERY_MS };
