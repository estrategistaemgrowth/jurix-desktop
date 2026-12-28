// Python e Node para os agentes que trabalham no computador. O que já existe é
// aproveitado; o que falta vem dos endereços oficiais, em versão fixa e com a
// assinatura (SHA-256) conferida, para uma pasta só do Juvya: não mexe no PATH, no
// registro nem em programas do usuário, e não pede senha de administrador.
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { createWriteStream, existsSync, mkdirSync, readdirSync, rmSync } = require("node:fs");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { delimiter, dirname, join } = require("node:path");
const { homedir } = require("node:os");
const { cleanEnv } = require("./engines.cjs");

const win = process.platform === "win32";
const exe = (name) => (win ? `${name}.exe` : name);
const PYTHON = "3.12";
const NODE_MIN = 20;
/** Bibliotecas que o agente usa para Excel, Word e PDF. */
const PACKAGES = ["openpyxl==3.1.5", "python-docx==1.2.0", "pypdf==7.4.2"];

const UV = "https://github.com/astral-sh/uv/releases/download/0.14.0/";
const NODE = "https://nodejs.org/dist/v26.15.1/";
const DOWNLOADS = {
  "win32-x64": {
    uv: [`${UV}uv-x86_64-pc-windows-msvc.zip`, "4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f"],
    node: [`${NODE}node-v26.15.1-win-x64.zip`, "d2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e"],
  },
  "win32-arm64": {
    uv: [`${UV}uv-aarch64-pc-windows-msvc.zip`, "8499027486706f43a068b484e8ff22cc2eafe84d9207da46de848832544ff404"],
    node: [`${NODE}node-v26.15.1-win-arm64.zip`, "41319cc1ed09ff2ec785fcc23343867d03e9479c5ebed3546a7fa50fb220729a"],
  },
  "darwin-arm64": {
    uv: [`${UV}uv-aarch64-apple-darwin.tar.gz`, "9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1"],
    node: [`${NODE}node-v26.15.1-darwin-arm64.tar.gz`, "61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515"],
  },
  "darwin-x64": {
    uv: [`${UV}uv-x86_64-apple-darwin.tar.gz`, "07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45"],
    node: [`${NODE}node-v26.15.1-darwin-x64.tar.gz`, "e03baed9ebdf74d98987bff133984d3546458ace517fe6669c6e995ff0c61a32"],
  },
};

/** Roda um programa sem janela e devolve a saída. */
function exec(cmd, args, { env, cwd, timeoutMs = 10 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, env: cleanEnv(env), windowsHide: true });
    let out = "";
    const keep = (d) => (out = (out + d).slice(-8000));
    p.stdout.on("data", keep);
    p.stderr.on("data", keep);
    const timer = setTimeout(() => p.kill(), timeoutMs);
    p.on("error", (e) => (clearTimeout(timer), reject(e)));
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(out.trim().slice(-300) || `código ${code}`));
    });
  });
}

/** Baixa conferindo a assinatura: arquivo diferente do esperado é apagado e nunca aberto. */
async function download([url, sha256], file, onProgress = () => {}, fetchImpl = fetch) {
  const res = await fetchImpl(url);
  if (!res.ok || !res.body) throw new Error(`Não consegui baixar (${res.status}).`);
  const total = Number(res.headers.get("content-length")) || 0;
  const hash = createHash("sha256");
  let received = 0;
  const watch = new Transform({
    transform(chunk, _enc, done) {
      hash.update(chunk);
      received += chunk.length;
      if (total) onProgress(received / total);
      done(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(res.body), watch, createWriteStream(file));
    if (hash.digest("hex") !== sha256) throw new Error("O arquivo baixado não confere com o oficial.");
  } catch (e) {
    rmSync(file, { force: true });
    throw e;
  }
}

/** Procura o executável em até 2 níveis (os pacotes vêm dentro de uma pasta com a versão). */
function findIn(dir, names) {
  if (!existsSync(dir)) return null;
  const dirs = [dir, ...readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(dir, d.name))];
  for (const d of dirs) for (const n of names) if (existsSync(join(d, n))) return join(d, n);
  return null;
}

function createRuntime({ root, platform = `${process.platform}-${process.arch}`, run = exec, fetchImpl = fetch }) {
  const venv = join(root, "python");
  const python = join(venv, win ? "Scripts" : "bin", exe("python"));
  const uvPath = () => findIn(join(root, "uv"), [exe("uv")]);
  const ownNode = () => findIn(join(root, "node"), [exe("node"), join("bin", "node")]);
  let systemNode; // undefined = ainda não olhou
  let preparing = null;

  async function lookForNode() {
    if (systemNode !== undefined) return systemNode;
    try {
      const out = await run(exe("node"), ["-p", "process.versions.node + '|' + process.execPath"], { timeoutMs: 15_000 });
      const [version, path] = out.trim().split("|");
      systemNode = Number(version.split(".")[0]) >= NODE_MIN && path ? path.trim() : null;
    } catch {
      systemNode = null;
    }
    return systemNode;
  }

  async function status() {
    const node = ownNode() || (await lookForNode());
    return { python: existsSync(python), node: Boolean(node), ready: existsSync(python) && Boolean(node), preparing: Boolean(preparing) };
  }

  async function unpack(name, dir, onProgress) {
    const source = DOWNLOADS[platform]?.[name];
    if (!source) throw new Error("Este computador não é compatível com os agentes no computador.");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const file = join(root, source[0].split("/").pop());
    await download(source, file, onProgress, fetchImpl);
    try {
      // O tar do Windows 10+ e o do macOS abrem .zip e .tar.gz.
      await run(win ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "/usr/bin/tar", ["-xf", file, "-C", dir]);
    } finally {
      rmSync(file, { force: true });
    }
  }

  /** Instala só o que falta. onProgress({ step, percent? }). */
  function prepare(onProgress = () => {}) {
    return (preparing ??= (async () => {
      mkdirSync(root, { recursive: true });
      const step = (label) => (f) => onProgress({ step: label, percent: f === undefined ? undefined : Math.round(f * 100) });
      if (!existsSync(python)) {
        if (!uvPath()) await unpack("uv", join(root, "uv"), step("Baixando o preparador do Python"));
        const env = { UV_PYTHON_INSTALL_DIR: join(root, "python-base"), UV_CACHE_DIR: join(root, "cache"), UV_NO_CONFIG: "1" };
        step("Instalando o Python")();
        try {
          // Usa o Python do computador se servir; senão o uv baixa e confere o oficial.
          await run(uvPath(), ["venv", "--clear", "--python", PYTHON, venv], { env });
          step("Instalando as ferramentas de Excel, Word e PDF")();
          await run(uvPath(), ["pip", "install", "--python", python, ...PACKAGES], { env });
        } catch (e) {
          rmSync(venv, { recursive: true, force: true }); // meio instalado conta como falta
          throw e;
        }
        rmSync(env.UV_CACHE_DIR, { recursive: true, force: true });
      }
      if (!ownNode() && !(await lookForNode())) {
        await unpack("node", join(root, "node"), step("Baixando o Node"));
        if (!ownNode()) throw new Error("O Node não abriu depois de instalado.");
      }
    })()
      .finally(() => (preparing = null))
      .then(status));
  }

  /** PATH dos agentes: Python e Node do Juvya na frente do que o computador tem. */
  function path(base = process.env.PATH || process.env.Path || "") {
    const node = ownNode() || systemNode;
    return [existsSync(python) && dirname(python), node && dirname(node), !win && join(homedir(), ".local", "bin"), base].filter(Boolean).join(delimiter);
  }

  return {
    status,
    prepare,
    path,
    python: () => (existsSync(python) ? python : null),
    node: async () => ownNode() || lookForNode(),
  };
}

module.exports = { createRuntime, download, DOWNLOADS };
