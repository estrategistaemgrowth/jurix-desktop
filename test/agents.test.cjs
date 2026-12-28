const test = require("node:test");
const assert = require("node:assert/strict");
const { createAgentClock, notificationFor, parseDone, EVERY_MS, IDLE_EVERY_MS } = require("../src/agents.cjs");

const silent = { error: () => {} };
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const steps = (...events) =>
  new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n", {
    headers: { "content-type": "application/x-ndjson" },
  });

function setup(replies, auth = { token: "t" }) {
  const state = { clock: 1, calls: [], results: [] };
  const clock = createAgentClock({
    appUrl: "https://jurix.work",
    version: "0.3.0",
    getAuth: async () => auth,
    onResult: (r) => state.results.push(r),
    fetchImpl: async (url, init) => {
      state.calls.push([url, init]);
      return replies.shift();
    },
    now: () => state.clock,
    log: silent,
  });
  return { clock, state };
}

test("agente na hora: devolve o resultado e já procura o próximo", async () => {
  const { clock, state } = setup([
    steps({ step: "Conferindo prazos" }, { done: { status: 200, body: { agent: "Vigia", pending: 2, scheduled: 3, threadId: "x" } } }),
    json({ scheduled: 3 }),
  ]);
  await clock.tick();
  assert.equal(state.calls[0][1].headers["X-Jurix-Desktop"], "0.3.0");
  assert.equal(state.calls[0][1].headers.Authorization, "Bearer t");
  assert.equal(state.results[0].agent, "Vigia");
  assert.equal(clock.scheduled(), 3);
  await clock.tick();
  assert.equal(state.calls.length, 2);
  await clock.tick(); // agora espera um minuto
  assert.equal(state.calls.length, 2);
});

test("sem agente com horário bate a cada 5 min; com agente, a cada 1 min", async () => {
  const { clock, state } = setup([json({ scheduled: 0 }), json({ scheduled: 1 }), json({ scheduled: 1 })]);
  await clock.tick();
  state.clock += EVERY_MS;
  await clock.tick();
  assert.equal(state.calls.length, 1);
  state.clock += IDLE_EVERY_MS;
  await clock.tick();
  state.clock += EVERY_MS;
  await clock.tick();
  assert.equal(state.calls.length, 3);
});

test("sem login não chama; erro não derruba e espera", async () => {
  const off = setup([], null);
  await off.clock.tick();
  assert.equal(off.state.calls.length, 0);
  const bad = setup([json({ error: "x" }, 500)]);
  await bad.clock.tick();
  await bad.clock.tick();
  assert.equal(bad.state.calls.length, 1);
});

test("conexão que cai no meio não vira resultado", () => {
  assert.equal(parseDone('{"step":"a"}\n{"do'), null);
});

test("notificação: quieta não interrompe e nunca leva o conteúdo", () => {
  assert.equal(notificationFor({ agent: "A", quiet: true, status: 200 }), null);
  const n = notificationFor({ agent: "Vigia", status: 200, pending: 1, summary: "João deve R$ 10" });
  assert.equal(n.title, "Vigia: 1 item espera você");
  assert.ok(!n.body.includes("João"));
  assert.match(notificationFor({ agent: "A", status: 502, error: "caiu" }).title, /não terminou/);
});
