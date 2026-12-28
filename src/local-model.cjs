// Modelo local: os agentes que trabalham no computador pensam num modelo que roda
// nesta máquina (Ollama ou LM Studio), sem assinatura e sem o texto sair daqui. Quem
// conduz o trabalho continua sendo o programa Claude Code, apontado para o servidor
// local pelo protocolo que os dois oferecem (docs.ollama.com/integrations/claude-code,
// lmstudio.ai/docs/integrations/claude-code).
const { readFileSync, rmSync, writeFileSync } = require("node:fs");

// Só nesta máquina: o endereço não é configurável, para pedido nenhum sair daqui.
const PROVIDERS = {
  ollama: { label: "Ollama", url: "http://127.0.0.1:11434", list: "/api/tags", names: (j) => (j.models || []).map((m) => m.name), token: "ollama" },
  lmstudio: { label: "LM Studio", url: "http://127.0.0.1:1234", list: "/v1/models", names: (j) => (j.data || []).map((m) => m.id), token: "lmstudio" },
};

function createLocalModel({ file, fetchImpl = fetch }) {
  const load = () => {
    try {
      const s = JSON.parse(readFileSync(file, "utf8"));
      return PROVIDERS[s.provider] && typeof s.model === "string" ? s : null;
    } catch {
      return null;
    }
  };
  const status = () => {
    const s = load();
    return s ? { on: true, provider: s.provider, label: PROVIDERS[s.provider].label, model: s.model } : { on: false };
  };
  const models = async (provider) => {
    const p = PROVIDERS[provider];
    try {
      const res = await fetchImpl(`${p.url}${p.list}`, { signal: AbortSignal.timeout(3000) });
      return res.ok ? p.names(await res.json()).filter((name) => typeof name === "string" && name).slice(0, 100) : null;
    } catch {
      return null; // programa fechado ou não instalado
    }
  };

  return {
    status,
    /** O que está aberto nesta máquina agora: [{ provider, label, models }]. */
    scan: async () =>
      (await Promise.all(Object.keys(PROVIDERS).map(async (provider) => ({ provider, label: PROVIDERS[provider].label, models: await models(provider) })))).filter((p) => p.models),
    async set({ provider, model } = {}) {
      if (!PROVIDERS[provider]) throw new Error("Escolha Ollama ou LM Studio.");
      const found = await models(provider);
      if (!found) throw new Error(`Não achei o ${PROVIDERS[provider].label} aberto neste computador. Abra o programa e tente de novo.`);
      if (!found.includes(model)) throw new Error("Esse modelo não está instalado. Escolha um da lista.");
      writeFileSync(file, JSON.stringify({ provider, model }), { mode: 0o600 });
      return status();
    },
    off() {
      rmSync(file, { force: true });
      return status();
    },
    /** Para a execução: { label, model, env } ou null (usa a assinatura). */
    active() {
      const s = load();
      if (!s) return null;
      const p = PROVIDERS[s.provider];
      return {
        label: p.label,
        model: s.model,
        env: {
          ANTHROPIC_BASE_URL: p.url,
          ANTHROPIC_AUTH_TOKEN: p.token,
          // Toda chamada do programa (inclusive as de apoio) vai para o mesmo modelo local.
          ANTHROPIC_MODEL: s.model,
          ANTHROPIC_SMALL_FAST_MODEL: s.model,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: s.model,
          ANTHROPIC_DEFAULT_SONNET_MODEL: s.model,
          ANTHROPIC_DEFAULT_OPUS_MODEL: s.model,
          // As ferramentas do Jurix vão direto na lista: modelo pequeno não sabe procurar as adiadas.
          ENABLE_TOOL_SEARCH: "false",
          CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
      };
    },
  };
}

module.exports = { createLocalModel, PROVIDERS };
