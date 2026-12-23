import { FitAddon } from "/vendor/xterm-fit/lib/addon-fit.mjs";
import { Terminal } from "/vendor/xterm/lib/xterm.mjs";
import { OpfsVault, collectDroppedItems } from "/opfs-vault.mjs";
import { createYumRepoManager } from "/yum-repos.mjs";
import { createJavacCommand, createMvnCommand, createJavaCommand, JarCache } from "/mvn-engine.mjs";
import { createPythonCommand } from "/python-engine.mjs";
import {
  checkSupport,
  createAudioOut,
  createKernel,
  decodeSnapshot,
  domButtonToLinux,
  domCodeToLinux,
  encodeSnapshot,
  opfsAvailable,
  resetDataDisk,
  serveWasiPrograms,
  webCpuBlocker,
} from "/vendor/unkernel/web.mjs";

const $ = (id) => document.getElementById(id);

const statusDot = $("status-dot");
const distroSelect = $("distro-select");
const memSelect = $("mem-select");
const cpuSelect = $("cpu-select");
const diskSelect = $("disk-select");
const diskSizeSelect = $("disk-size-select");
const gpuCheck = $("gpu-check");
const resumeBtn = $("resume-btn");
const bootBtn = $("boot-btn");
const saveBtn = $("save-btn");
const stopBtn = $("stop-btn");
const filesBtn = $("files-btn");
const reposBtn = $("repos-btn");
const gnomeBtn = $("gnome-btn");
const vscodeBtn = $("vscode-btn");
const popoutDesktopBtn = $("popout-desktop-btn");
const popoutTermBtn = $("popout-term-btn");
const fullscreenBtn = $("fullscreen-btn");
const puttyBtn = $("putty-btn");
const netBtn = $("net-btn");
const resetDiskBtn = $("reset-disk-btn");
const sshPill = $("ssh-pill");
const enginePill = $("engine-pill");
const tsPill = $("ts-pill");
const glPill = $("gl-pill");
const statsPill = $("stats-pill");
const workspace = $("workspace");
const launcher = $("launcher");
const distroCards = $("distro-cards");
const supportCallout = $("support-callout");
const terminalPane = $("terminal-pane");
const desktopPane = $("desktop-pane");
const termPopoutBtn = $("term-popout-btn");
const termFsBtn = $("term-fs-btn");
const deskPopoutBtn = $("desk-popout-btn");
const deskFsBtn = $("desk-fs-btn");
const canvas = $("display");
const ctx = canvas.getContext("2d", { alpha: false });
const desktopWrap = $("desktop-wrap");
const desktopEmpty = $("desktop-empty");
const desktopEmptyTitle = $("desktop-empty-title");
const desktopEmptyDesc = $("desktop-empty-desc");
const dockBackBtn = $("dock-back-btn");
const netDialog = $("net-dialog");
const wispInput = $("wisp-input");
const sshBridgeInput = $("ssh-bridge-input");
const wispPrivateCheck = $("wisp-private-check");
const wispLoopbackCheck = $("wisp-loopback-check");
const tsEnable = $("ts-enable");
const tsKey = $("ts-key");
const tsControl = $("ts-control");
const tsHost = $("ts-host");
const tsExit = $("ts-exit");

const defaultWispUrl = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/wisp/`;
const defaultSshBridgeUrl = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ssh-bridge`;
const NET_PREFS_KEY = "linux-wasm-net-prefs-v1";
const TS_STATE_PREFIX = "linux-wasm-ts-state-";

function loadNetPrefs() {
  const defaults = { wispUrl: defaultWispUrl, sshBridgeUrl: defaultSshBridgeUrl, tsEnabled: false, tsControl: "", tsHost: "", tsExit: "" };
  try {
    const raw = localStorage.getItem(NET_PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return { ...defaults, ...parsed, sshBridgeUrl: parsed.sshBridgeUrl === undefined ? defaultSshBridgeUrl : parsed.sshBridgeUrl };
    }
  } catch {}
  return defaults;
}

function saveNetPrefs(prefs) {
  // Never store authKey in localStorage; keep only non-secret settings
  const { tsKey: _ignore, ...safe } = prefs;
  localStorage.setItem(NET_PREFS_KEY, JSON.stringify(safe));
}

let netPrefs = loadNetPrefs();
let sessionTsKey = "";
let catalog = [];
let sshInfo = { host: "127.0.0.1", port: 2222 };
let vm = null;
let currentDistro = null;
let audioOut = null;
let sshWs = null;
let statsTimer = null;
let rafId = null;
let rafOwner = window;
let bootStartMs = 0;
let unsubOutput = null;
let fbImageData = null;
let savedSnapshots = new Map(); // distroId -> meta
let vmSession = null;
let isSavingState = false;
let wasSuspended = false;
let wasiServer = null;
let engineMode = new URLSearchParams(location.search).get("mode")?.toLowerCase() || "fast";

function applyEngineBadge() {
  if (!enginePill) return;
  enginePill.hidden = false;
  if (engineMode === "before") {
    document.title = "BEFORE · Guest OpenJDK 17 + Python 3 — Linux-in-Wasm";
    enginePill.className = "pill warn";
    enginePill.textContent = "BEFORE · Guest OpenJDK 17 & Python 3 (Stock)";
    enginePill.title = "Original unkernel Linux guest JVM/Maven/Python (no Wasm acceleration)";
  } else {
    document.title = "AFTER · Wasm Native Java 17 + Python 3 — Linux-in-Wasm";
    enginePill.className = "pill ok";
    enginePill.textContent = "AFTER · WasmGC Java + V8 Maven + Wasm CPython 3.14";
    enginePill.title = "Native WasmGC javac + V8 Maven + Bytecode->Wasm Java JIT + Native Wasm CPython 3.14 + kwwasi";
  }
}

// --- Native WasmGC javac Worker Client (stays warm across builds & VM reboots) ---
class JavacWorkerClient {
  constructor() {
    this.worker = null;
    this.nextId = 1;
    this.pending = new Map();
    this.initPromise = null;
    this.readyMs = null;
  }

  _ensureWorker() {
    if (this.worker) return;
    this.worker = new Worker("/javac-worker.mjs", { type: "module" });
    this.worker.onmessage = (ev) => {
      const msg = ev.data || {};
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error && !("ok" in msg)) p.reject(new Error(msg.error));
      else p.resolve(msg);
    };
    this.worker.onerror = (err) => {
      const msg = err?.message || String(err);
      for (const p of this.pending.values()) p.reject(new Error(`javac-worker error: ${msg}`));
      this.pending.clear();
      this.worker = null;
      this.initPromise = null;
    };
  }

  _call(payload) {
    this._ensureWorker();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, ...payload });
    });
  }

  warmup() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this._call({
      cmd: "init",
      wasmJsUrl: "/wasm-javac/javac-wasm.js",
      wasmBinUrl: "/wasm-javac/javac-wasm.js.wasm",
    }).then((r) => {
      if (!r.ok) throw new Error(r.error || "WasmGC javac init failed");
      this.readyMs = r.initMs;
      return r;
    }).catch((err) => {
      this.initPromise = null;
      throw err;
    });
    return this.initPromise;
  }

  async compile(req) {
    await this.warmup();
    return this._call({ cmd: "compile", ...req });
  }

  async resetCp() {
    if (!this.worker) return { ok: true };
    return this._call({ cmd: "resetCp" });
  }
}

const javacWorker = new JavacWorkerClient();
const sharedJarCache = new JarCache();

// --- Native WebAssembly CPython 3.14.2 Worker Client (stays warm across runs) ---
class PythonWorkerClient {
  constructor() {
    this.worker = null;
    this.nextId = 1;
    this.pending = new Map();
    this.initPromise = null;
    this.readyMs = null;
  }

  _ensureWorker() {
    if (this.worker) return;
    this.worker = new Worker("/python-worker.mjs", { type: "module" });
    this.worker.onmessage = (ev) => {
      const msg = ev.data || {};
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error && !("ok" in msg)) p.reject(new Error(msg.error));
      else p.resolve(msg);
    };
    this.worker.onerror = (err) => {
      const msg = err?.message || String(err);
      for (const p of this.pending.values()) p.reject(new Error(`python-worker error: ${msg}`));
      this.pending.clear();
      this.worker = null;
      this.initPromise = null;
    };
  }

  _call(payload) {
    this._ensureWorker();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, ...payload });
    });
  }

  warmup() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this._call({ cmd: "init", indexURL: "/wasm-python/" })
      .then((r) => {
        if (!r.ok) throw new Error(r.error || "PythonWasm init failed");
        this.readyMs = r.initMs;
        return r;
      })
      .catch((err) => {
        this.initPromise = null;
        throw err;
      });
    return this.initPromise;
  }

  async version() {
    await this.warmup();
    return this._call({ cmd: "version" });
  }

  async run(req) {
    await this.warmup();
    return this._call({ cmd: "run", ...req });
  }
}

const pythonWorker = new PythonWorkerClient();

async function attachFastEngines(targetVm) {
  if (!targetVm) return;
  if (engineMode === "before") {
    term.writeln(
      "\x1b[1;33m[BEFORE · Original Guest JVM & Python]\x1b[0m Running stock Linux OpenJDK, Maven & Python inside unkernel (no Wasm acceleration).",
    );
    term.writeln(
      "\x1b[33m[demo]\x1b[0m Java: \x1b[1m~/java17-demo -> mvn clean install\x1b[0m | Python: \x1b[1mcd ~/python-demo && python3 -m py_analyzer.cli 2500\x1b[0m",
    );
    return;
  }
  try {
    if (wasiServer) { try { wasiServer.close(); } catch {} wasiServer = null; }
    if (targetVm.vsock) {
      wasiServer = serveWasiPrograms(targetVm.vsock);
    }
  } catch (e) {
    console.warn("[linux-wasm] kwwasi serveWasiPrograms failed:", e);
  }
  try {
    const javacCmd = createJavacCommand({ getVm: () => vm, compiler: javacWorker, jarCache: sharedJarCache });
    const mvnCmd = createMvnCommand({ getVm: () => vm, compiler: javacWorker, jarCache: sharedJarCache, fetchFn: fetch.bind(window) });
    const javaCmd = createJavaCommand({ getVm: () => vm });
    const pyCmd = createPythonCommand({ getVm: () => vm, runner: pythonWorker });
    await Promise.all([
      targetVm.addCommand("javac", javacCmd),
      targetVm.addCommand("mvn", mvnCmd),
      targetVm.addCommand("java", javaCmd),
      targetVm.addCommand("python3", pyCmd),
      targetVm.addCommand("python", pyCmd),
    ]);
    term.writeln(
      "\x1b[1;32m[AFTER · Native Wasm Engines]\x1b[0m WasmGC \x1b[1mjavac\x1b[0m + V8 \x1b[1mmvn\x1b[0m + Wasm \x1b[1mjava\x1b[0m JIT + Wasm \x1b[1mCPython 3.14\x1b[0m active (--jvm / --full-mvn / --linux for guest).",
    );
    term.writeln(
      "\x1b[32m[demo]\x1b[0m Java: \x1b[1mmvn clean install\x1b[0m | Python: \x1b[1mcd ~/python-demo && python3 -m py_analyzer.cli 2500\x1b[0m",
    );
    // Warm up WasmGC javac & Wasm CPython 3.14 in background Web Workers so first runs are instant!
    javacWorker.warmup().then((info) => {
      console.log(`[fast-java] WasmGC javac worker warmed up in ${info.initMs} ms`);
    }).catch((err) => {
      console.warn("[fast-java] WasmGC javac background warmup warning:", err);
    });
    pythonWorker.warmup().then((info) => {
      console.log(`[fast-python] Wasm CPython ${info.version} worker warmed up in ${info.initMs} ms`);
    }).catch((err) => {
      console.warn("[fast-python] Wasm CPython background warmup warning:", err);
    });
  } catch (e) {
    console.warn("[linux-wasm] attachFastEngines failed:", e);
  }
}

let activeCanvas = canvas;
let activeCtx = ctx;
let activeWrap = desktopWrap;
let forceNextDraw = false;
let desktopPopup = null;
let desktopPopupApi = null;
let desktopPopupRo = null;
let desktopPopupUnbind = null;
const termPopups = new Set();

// --- Terminal setup ---
const term = new Terminal({
  cursorBlink: true,
  fontFamily: '"Cascadia Code", "JetBrains Mono", Consolas, ui-monospace, monospace',
  fontSize: 13.5,
  scrollback: 10000,
  theme: {
    background: "#05070a",
    foreground: "#e6edf7",
    cursor: "#60a5fa",
  },
});
const fitAddon = new FitAddon();
term.loadAddon(fitAddon);
term.open($("terminal"));
fitAddon.fit();

term.onData((data) => {
  if (vm) vm.write(data);
});
term.onBinary((data) => {
  if (!vm) return;
  const bytes = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i) & 0xff;
  vm.write(bytes);
});

function fitTerminal() {
  try {
    fitAddon.fit();
    if (vm) vm.resize(term.cols, term.rows);
  } catch {}
}

let displayResizeTimer = null;
function syncDisplaySize(immediate = false) {
  if (!vm || !gpuCheck.checked || !vm.updateDisplaySize) return;
  const popped = Boolean(desktopPopup && !desktopPopup.closed);
  if (!popped && workspace.classList.contains("view-terminal")) return;
  const apply = () => {
    if (!vm?.updateDisplaySize || !activeWrap) return;
    const r = activeWrap.getBoundingClientRect();
    const w = Math.max(640, Math.floor(r.width) & ~1);
    const h = Math.max(400, Math.floor(r.height) & ~1);
    if (w > 0 && h > 0) vm.updateDisplaySize({ width: w, height: h });
  };
  clearTimeout(displayResizeTimer);
  if (immediate) apply();
  else displayResizeTimer = setTimeout(apply, 220);
}

const ro = new ResizeObserver(() => {
  fitTerminal();
  if (!desktopPopup || desktopPopup.closed) syncDisplaySize(false);
});
ro.observe(terminalPane);
ro.observe(desktopWrap);

function setView(mode) {
  workspace.classList.remove("view-terminal", "view-split", "view-desktop");
  workspace.classList.add(`view-${mode}`);
  for (const b of document.querySelectorAll(".seg-btn[data-view]")) {
    b.classList.toggle("active", b.dataset.view === mode);
  }
  requestAnimationFrame(() => {
    fitTerminal();
    if (mode !== "terminal") syncDisplaySize(false);
    if (mode === "terminal") term.focus();
  });
}
for (const b of document.querySelectorAll(".seg-btn[data-view]")) {
  b.addEventListener("click", () => setView(b.dataset.view));
}

function setStatus(state, text) {
  statusDot.className = `dot ${state}`;
  if (text !== undefined) statsPill.textContent = text;
}

function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i >= 2 ? 1 : 0)} ${units[i]}`;
}

function applyDistroDefaults(d) {
  if (!d) return;
  memSelect.value = String(d.defaultMemMiB || 1024);
  cpuSelect.value = String(Math.min(d.defaultCpus || 4, navigator.hardwareConcurrency || 4));
  diskSizeSelect.value = String(d.dataDiskGiB || 4);
  gpuCheck.checked = Boolean(d.defaultGui);
  if (!tsHost.value) tsHost.placeholder = d.id || "linux-wasm";
}

function updateResumeButton() {
  if (!resumeBtn) return;
  const d = getSelectedDistro();
  const snap = d ? savedSnapshots.get(d.id) : null;
  if (!vm && !isSavingState && snap) {
    resumeBtn.hidden = false;
    resumeBtn.disabled = false;
    resumeBtn.textContent = "Resume";
    resumeBtn.title = `Resume saved session (${fmtBytes(snap.sizeBytes)} · ${fmtDate(snap.savedAt)})`;
  } else {
    resumeBtn.hidden = true;
    resumeBtn.disabled = true;
  }
}

async function refreshSnapshots() {
  if (!vaultReady || !vault) {
    savedSnapshots.clear();
    updateResumeButton();
    return;
  }
  try {
    const list = await vault.listSnapshots();
    savedSnapshots = new Map(list.map((m) => [m.id, m]));
  } catch {
    savedSnapshots.clear();
  }
  updateResumeButton();
  if (!launcher.classList.contains("hidden")) {
    renderCatalog({ preserveSelection: true });
  }
}

function renderCatalog({ preserveSelection = false } = {}) {
  const prevFile = preserveSelection ? distroSelect.value : "";
  distroSelect.innerHTML = "";
  distroCards.innerHTML = "";
  if (!catalog.length) {
    distroCards.innerHTML = `<div class="card"><h2>No distro images built yet</h2><p>Run <code>npm run build:alpine</code> or <code>npm run build:rocky</code> in the project folder, then refresh.</p></div>`;
    bootBtn.disabled = true;
    updateResumeButton();
    return;
  }
  bootBtn.disabled = Boolean(vm);
  for (const d of catalog) {
    const opt = document.createElement("option");
    opt.value = d.file;
    opt.textContent = `${d.name} (${fmtBytes(d.sizeBytes)})`;
    distroSelect.appendChild(opt);

    const snap = savedSnapshots.get(d.id);
    const snapBadge = snap
      ? `<div class="card-snap">Saved state · ${fmtBytes(snap.sizeBytes)}${snap.savedAt ? ` · ${fmtDate(snap.savedAt)}` : ""}${snap.hadGnome ? " · GNOME" : ""}</div>`
      : "";
    const actionsHtml = snap
      ? `
        <button class="btn ok-btn" data-resume="${d.file}">Resume Saved</button>
        <button class="btn" data-boot="${d.file}">Fresh Boot</button>
        ${d.defaultGui ? `<button class="btn" data-boot-gui="${d.file}">Fresh + GNOME</button>` : ""}
        <button class="btn subtle danger" data-del-snap="${d.id}" title="Delete saved snapshot">Discard</button>
      `
      : `
        <button class="btn primary" data-boot="${d.file}">Boot Now</button>
        ${d.defaultGui ? `<button class="btn" data-boot-gui="${d.file}">Boot + GNOME</button>` : ""}
      `;

    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML = `
      <span class="card-tag">${d.tag}</span>
      <h2>${d.name}</h2>
      <p>${d.desc}</p>
      ${snapBadge}
      <div class="card-meta">
        <span>Image: ${fmtBytes(d.sizeBytes)}</span>
        <span>RAM: ${d.defaultMemMiB} MiB</span>
        <span>Pkg: ${d.pkgManager}</span>
        <span>SSH: ${d.sshUser}/${d.sshPass}</span>
      </div>
      <div class="card-actions">${actionsHtml}</div>
    `;
    distroCards.appendChild(card);
  }

  for (const btn of distroCards.querySelectorAll("[data-resume]")) {
    btn.addEventListener("click", () => {
      distroSelect.value = btn.dataset.resume;
      bootVm({ resume: true });
    });
  }
  for (const btn of distroCards.querySelectorAll("[data-del-snap]")) {
    btn.addEventListener("click", async () => {
      if (!vaultReady || !vault) return;
      await vault.deleteSnapshot(btn.dataset.delSnap).catch(() => {});
      await refreshSnapshots();
      refreshVaultStatsOnly();
    });
  }
  for (const btn of distroCards.querySelectorAll("[data-boot]")) {
    btn.addEventListener("click", () => {
      if (distroSelect.value !== btn.dataset.boot) {
        distroSelect.value = btn.dataset.boot;
        applyDistroDefaults(getSelectedDistro());
      }
      bootVm({ autoGnome: false });
    });
  }
  for (const btn of distroCards.querySelectorAll("[data-boot-gui]")) {
    btn.addEventListener("click", () => {
      if (distroSelect.value !== btn.dataset.bootGui) {
        distroSelect.value = btn.dataset.bootGui;
        applyDistroDefaults(getSelectedDistro());
      }
      gpuCheck.checked = true;
      bootVm({ autoGnome: true });
    });
  }

  if (prevFile && catalog.some((d) => d.file === prevFile)) {
    distroSelect.value = prevFile;
  } else {
    applyDistroDefaults(catalog[0]);
  }
  updateResumeButton();
}

function getSelectedDistro() {
  return catalog.find((d) => d.file === distroSelect.value) || null;
}

distroSelect.addEventListener("change", () => {
  applyDistroDefaults(getSelectedDistro());
  updateResumeButton();
});

// --- PuTTY SSH WebSocket <-> vsock(22) Bridge ---
const OP_DATA = 0;
const OP_EOF = 1;
const OP_CLOSE = 2;

function disconnectSshBridge() {
  if (sshWs) {
    try { sshWs.close(); } catch {}
    sshWs = null;
  }
  sshPill.className = "pill";
  sshPill.textContent = "PuTTY SSH: idle";
}

function makeFrame(id, op, payload) {
  const len = payload ? payload.byteLength : 0;
  const buf = new Uint8Array(5 + len);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, id >>> 0, false);
  buf[4] = op;
  if (len) buf.set(payload, 5);
  return buf;
}

function connectSshBridge(label) {
  disconnectSshBridge();
  if (!vm) return;
  const base = (netPrefs.sshBridgeUrl ?? defaultSshBridgeUrl).trim();
  if (!base) {
    sshPill.className = "pill";
    sshPill.textContent = "PuTTY SSH: disabled";
    return;
  }
  let targetUrl;
  try {
    const u = new URL(base);
    u.searchParams.set("vm", label);
    targetUrl = u.toString();
  } catch {
    sshPill.className = "pill warn";
    sshPill.textContent = "PuTTY SSH: invalid URL";
    return;
  }
  const ws = new WebSocket(targetUrl);
  ws.binaryType = "arraybuffer";
  sshWs = ws;

  const streams = new Map(); // id -> { sock, writer, closed }
  const pending = new Map(); // id -> Array<{ op, data }>

  function sendRaw(buf) {
    if (ws.readyState === WebSocket.OPEN) ws.send(buf);
  }

  async function openGuestStream(id, port) {
    pending.set(id, []);
    let sock = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 25; attempt++) {
      if (!vm || ws.readyState !== WebSocket.OPEN) {
        pending.delete(id);
        return;
      }
      try {
        sock = await vm.connect(port || 22);
        break;
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    if (!sock) {
      pending.delete(id);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "error", id, message: String(lastErr || "connect failed") }));
      }
      return;
    }

    const writer = sock.writable.getWriter();
    const entry = { sock, writer, closed: false, chain: Promise.resolve() };
    streams.set(id, entry);

    const queued = pending.get(id) || [];
    pending.delete(id);
    for (const item of queued) {
      enqueueInbound(id, entry, item.op, item.data);
    }

    const WS_HIGH_WATER = 4 * 1024 * 1024;
    const reader = sock.readable.getReader();
    try {
      while (true) {
        while (ws.readyState === WebSocket.OPEN && ws.bufferedAmount > WS_HIGH_WATER) {
          await new Promise((r) => setTimeout(r, 10));
        }
        const { value, done } = await reader.read();
        if (done) {
          sendRaw(makeFrame(id, OP_EOF));
          break;
        }
        if (value && value.byteLength) {
          sendRaw(makeFrame(id, OP_DATA, value));
        }
      }
    } catch {
      // Stream reset
    } finally {
      if (streams.delete(id)) {
        try { writer.releaseLock(); } catch {}
        try { sock.close(); } catch {}
        sendRaw(makeFrame(id, OP_CLOSE));
      }
    }
  }

  function enqueueInbound(id, entry, op, data) {
    // Strictly serialize writes per stream so 10 GB SFTP bursts never reorder frames
    entry.chain = entry.chain.then(() => applyInbound(id, entry, op, data));
  }

  async function applyInbound(id, entry, op, data) {
    if (entry.closed) return;
    try {
      if (op === OP_DATA && data && data.byteLength) {
        await entry.writer.write(data);
      } else if (op === OP_EOF) {
        await entry.writer.close();
      } else if (op === OP_CLOSE) {
        entry.closed = true;
        streams.delete(id);
        try { await entry.writer.abort(); } catch {}
        try { entry.sock.close(); } catch {}
      }
    } catch {
      entry.closed = true;
      streams.delete(id);
      try { entry.sock.close(); } catch {}
      sendRaw(makeFrame(id, OP_CLOSE));
    }
  }

  ws.addEventListener("message", (ev) => {
    if (typeof ev.data === "string") {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "status") {
          sshPill.className = "pill ok";
          const sess = msg.sessions ? ` · ${msg.sessions} active` : " · ready";
          sshPill.textContent = `PuTTY: ${msg.sshHost}:${msg.sshPort}${sess}`;
        } else if (msg.type === "replaced") {
          sshPill.className = "pill warn";
          sshPill.textContent = `PuTTY routed to another tab (${msg.by})`;
        } else if (msg.type === "open") {
          openGuestStream(msg.id, msg.port);
        }
      } catch {}
      return;
    }
    const u8 = new Uint8Array(ev.data);
    if (u8.byteLength < 5) return;
    const id = new DataView(u8.buffer, u8.byteOffset, 5).getUint32(0, false);
    const op = u8[4];
    const data = u8.byteLength > 5 ? u8.slice(5) : null;
    const entry = streams.get(id);
    if (entry) {
      enqueueInbound(id, entry, op, data);
    } else if (pending.has(id)) {
      pending.get(id).push({ op, data });
    }
  });

  ws.addEventListener("close", () => {
    for (const entry of streams.values()) {
      try { entry.sock.close(); } catch {}
    }
    streams.clear();
    pending.clear();
    if (sshWs === ws) {
      sshWs = null;
      if (vm) {
        sshPill.className = "pill warn";
        sshPill.textContent = "PuTTY SSH: disconnected";
      }
    }
  });
}

// --- Display, Input, Fullscreen & 2-Screen Pop-Out ---
let hasDrawnFrame = false;

function updateDesktopEmptyState() {
  const popped = Boolean(desktopPopup && !desktopPopup.closed);
  if (popped) {
    desktopEmptyTitle.textContent = "Desktop is open on 2nd screen.";
    desktopEmptyDesc.innerHTML = "Drag that window to your other monitor and click <strong>Fullscreen</strong>. (<code>unkernel</code> exposes 1 <code>virtio-gpu</code> scanout.)";
    dockBackBtn.hidden = false;
    desktopEmpty.classList.remove("hidden");
    return;
  }
  desktopEmptyTitle.textContent = "No graphical output active yet.";
  desktopEmptyDesc.innerHTML = "Enable <strong>GPU / Display</strong> before booting, then click <strong>Launch GNOME</strong> (or run <code>start-gnome</code> in the terminal).";
  dockBackBtn.hidden = true;
  desktopEmpty.classList.toggle("hidden", hasDrawnFrame);
}

function startRenderLoop(preserveFrameState = false) {
  stopRenderLoop(!preserveFrameState);
  if (!preserveFrameState) hasDrawnFrame = false;
  forceNextDraw = true;
  updateDesktopEmptyState();
  const tick = () => {
    if (!vm) return;
    const popped = Boolean(desktopPopup && !desktopPopup.closed);
    if (!popped && activeCanvas !== canvas) {
      dockDesktopBack({ skipClose: true });
    }
    const targetCanvas = activeCanvas;
    const targetCtx = activeCtx;
    try {
      const gpu = vm.gl?.gpu;
      let drew = null;
      if (gpu) {
        const sc = gpu.scanout;
        let resized = forceNextDraw;
        if (sc && sc.width > 0 && sc.height > 0 && (targetCanvas.width !== sc.width || targetCanvas.height !== sc.height)) {
          targetCanvas.width = sc.width;
          targetCanvas.height = sc.height;
          resized = true;
        }
        drew = gpu.drawFrame(targetCtx, resized);
        if (drew === true) forceNextDraw = false;
        if (drew === true || (sc && sc.width > 0)) {
          if (!hasDrawnFrame) {
            hasDrawnFrame = true;
            updateDesktopEmptyState();
          }
          desktopPopupApi?.setMessage?.("");
        }
      }
      if (drew === null) {
        const f = vm.frame?.();
        if (f && f.width > 0 && f.height > 0) {
          if (targetCanvas.width !== f.width || targetCanvas.height !== f.height) {
            targetCanvas.width = f.width;
            targetCanvas.height = f.height;
            fbImageData = null;
          }
          if (!fbImageData || fbImageData.width !== f.width || fbImageData.height !== f.height) {
            fbImageData = targetCtx.createImageData(f.width, f.height);
          }
          fbImageData.data.set(f.data);
          targetCtx.putImageData(fbImageData, 0, 0);
          forceNextDraw = false;
          if (!hasDrawnFrame) {
            hasDrawnFrame = true;
            updateDesktopEmptyState();
          }
          desktopPopupApi?.setMessage?.("");
        }
      }
    } catch {
      // Ignore transient frame errors during mode switch or pop-out transition
    }
    rafOwner = desktopPopup && !desktopPopup.closed ? desktopPopup : window;
    try {
      rafId = rafOwner.requestAnimationFrame(tick);
    } catch {
      rafOwner = window;
      rafId = window.requestAnimationFrame(tick);
    }
  };
  rafOwner = desktopPopup && !desktopPopup.closed ? desktopPopup : window;
  rafId = rafOwner.requestAnimationFrame(tick);
}

function stopRenderLoop(clearCanvas = true) {
  if (rafId !== null) {
    try { rafOwner.cancelAnimationFrame(rafId); } catch {}
    try { window.cancelAnimationFrame(rafId); } catch {}
    rafId = null;
    rafOwner = window;
  }
  if (clearCanvas) {
    hasDrawnFrame = false;
    try {
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    } catch {}
    updateDesktopEmptyState();
  }
}

function canvasNormCoords(target, e) {
  const r = target.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  const y = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
  return { x, y };
}

function bindCanvasInput(target) {
  const onDown = (e) => {
    if (activeCanvas !== target) return;
    target.focus();
    if (audioOut) Promise.resolve(audioOut.resume?.()).catch(() => {});
    if (!vm?.evdev) return;
    const pos = canvasNormCoords(target, e);
    if (pos && vm.evdev.tabletOpen) vm.evdev.moveTo(pos.x, pos.y);
    const btn = domButtonToLinux(e.button);
    if (btn !== undefined) {
      if (vm.evdev.tabletOpen) vm.evdev.tabletButton(btn, true);
      else if (vm.evdev.mouseOpen) vm.evdev.button(btn, true);
    }
  };
  const onUp = (e) => {
    if (activeCanvas !== target || !vm?.evdev) return;
    const btn = domButtonToLinux(e.button);
    if (btn !== undefined) {
      if (vm.evdev.tabletOpen) vm.evdev.tabletButton(btn, false);
      else if (vm.evdev.mouseOpen) vm.evdev.button(btn, false);
    }
  };
  const onMove = (e) => {
    if (activeCanvas !== target || !vm?.evdev) return;
    if (vm.evdev.tabletOpen) {
      const pos = canvasNormCoords(target, e);
      if (pos) vm.evdev.moveTo(pos.x, pos.y);
    } else if (vm.evdev.mouseOpen && (e.movementX || e.movementY)) {
      vm.evdev.move(e.movementX, e.movementY);
    }
  };
  const onWheel = (e) => {
    if (activeCanvas !== target || !vm?.evdev) return;
    e.preventDefault();
    const clicks = e.deltaY < 0 ? 1 : -1;
    if (vm.evdev.tabletOpen) vm.evdev.tabletWheel(clicks);
    else if (vm.evdev.mouseOpen) vm.evdev.wheel(clicks);
  };
  const onCtx = (e) => e.preventDefault();
  const onKeyDown = (e) => {
    if (activeCanvas !== target || !vm?.evdev?.keyboardOpen) return;
    const code = domCodeToLinux(e.code);
    if (code !== undefined) {
      e.preventDefault();
      vm.evdev.key(code, true);
    }
  };
  const onKeyUp = (e) => {
    if (activeCanvas !== target || !vm?.evdev?.keyboardOpen) return;
    const code = domCodeToLinux(e.code);
    if (code !== undefined) {
      e.preventDefault();
      vm.evdev.key(code, false);
    }
  };
  const onBlur = () => {
    if (activeCanvas !== target) return;
    vm?.evdev?.releaseAll?.();
  };

  target.addEventListener("pointerdown", onDown);
  target.addEventListener("pointerup", onUp);
  target.addEventListener("pointermove", onMove);
  target.addEventListener("wheel", onWheel, { passive: false });
  target.addEventListener("contextmenu", onCtx);
  target.addEventListener("keydown", onKeyDown);
  target.addEventListener("keyup", onKeyUp);
  target.addEventListener("blur", onBlur);

  return () => {
    try {
      target.removeEventListener("pointerdown", onDown);
      target.removeEventListener("pointerup", onUp);
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("wheel", onWheel);
      target.removeEventListener("contextmenu", onCtx);
      target.removeEventListener("keydown", onKeyDown);
      target.removeEventListener("keyup", onKeyUp);
      target.removeEventListener("blur", onBlur);
    } catch {}
  };
}

bindCanvasInput(canvas);

function updatePopoutButtons() {
  const popped = Boolean(desktopPopup && !desktopPopup.closed);
  if (popoutDesktopBtn) {
    popoutDesktopBtn.textContent = popped ? "Dock Desktop" : "2nd Screen";
    popoutDesktopBtn.classList.toggle("active-toggle", popped);
  }
  if (deskPopoutBtn) {
    deskPopoutBtn.textContent = popped ? "Dock Back" : "2nd Screen";
  }
}

function dockDesktopBack({ skipClose = false } = {}) {
  const win = desktopPopup;
  if (desktopPopupRo) { try { desktopPopupRo.disconnect(); } catch {} desktopPopupRo = null; }
  if (desktopPopupUnbind) { desktopPopupUnbind(); desktopPopupUnbind = null; }
  desktopPopup = null;
  desktopPopupApi = null;
  activeCanvas = canvas;
  activeCtx = ctx;
  activeWrap = desktopWrap;
  fbImageData = null;
  forceNextDraw = true;
  vm?.evdev?.releaseAll?.();
  if (!skipClose && win && !win.closed) {
    try { win.close(); } catch {}
  }
  updatePopoutButtons();
  updateDesktopEmptyState();
  if (vm && gpuCheck.checked) {
    startRenderLoop(true);
    syncDisplaySize(true);
  }
}

function closeAllTermPopups() {
  for (const entry of Array.from(termPopups)) {
    entry.close();
  }
  termPopups.clear();
}

function popOutDesktop() {
  if (!vm || !gpuCheck.checked) return;
  if (desktopPopup && !desktopPopup.closed) {
    dockDesktopBack();
    return;
  }
  const win = window.open("/screen.html?mode=desktop", "linux-wasm-desktop-2", "popup=yes,width=1280,height=720");
  if (!win) {
    term.writeln("\r\n\x1b[33m[linux-wasm]\x1b[0m Browser did not return a linked pop-up handle. Allow pop-ups for this site in Chrome/Edge to use 2nd Screen.\r\n");
    return;
  }
  desktopPopup = win;
  updatePopoutButtons();
}

function popOutTerminal() {
  if (!vm) return;
  const win = window.open("/screen.html?mode=terminal", "_blank", "popup=yes,width=960,height=600");
  if (!win) {
    term.writeln("\r\n\x1b[33m[linux-wasm]\x1b[0m Pop-up opened without window.opener (or was blocked). If a 2nd Terminal tab opened, it links automatically over BroadcastChannel; otherwise allow pop-ups.\r\n");
  }
}

// Same-origin BroadcastChannel bridge so 2nd Terminal windows also work when window.opener is absent
const screenBc = typeof BroadcastChannel === "function" ? new BroadcastChannel("linux-wasm-screen") : null;
if (screenBc) {
  const bcTerms = new Map();
  screenBc.addEventListener("message", async (ev) => {
    const m = ev.data;
    if (!m || typeof m.cid !== "string") return;
    if (m.type === "term-open") {
      if (!vm || isSavingState) {
        screenBc.postMessage({ type: "term-error", cid: m.cid, message: "No running VM in the main tab." });
        return;
      }
      let pty = null;
      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        bcTerms.delete(m.cid);
        termPopups.delete(entry);
        if (pty) { try { pty.close(); } catch {} pty = null; }
        try { screenBc.postMessage({ type: "term-exit", cid: m.cid }); } catch {}
      };
      const entry = {
        close: cleanup,
        write: (data) => { if (pty && !closed) pty.write(data).catch(() => {}); },
        resize: (cols, rows) => { if (pty && !closed) try { pty.resize(cols, rows); } catch {} },
      };
      bcTerms.set(m.cid, entry);
      termPopups.add(entry);
      try {
        pty = await vm.spawn(undefined, undefined, { cols: m.cols || 100, rows: m.rows || 32 });
      } catch (e) {
        if (!closed) {
          screenBc.postMessage({ type: "term-error", cid: m.cid, message: String(e?.message || e) });
          cleanup();
        }
        return;
      }
      if (closed) { try { pty.close(); } catch {} return; }
      screenBc.postMessage({
        type: "term-ready",
        cid: m.cid,
        title: `${currentDistro?.name || "Linux"} — Terminal`,
        status: `pts/${pty.pts} · pid ${pty.pid}`,
      });
      const reader = pty.output.getReader();
      try {
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value?.byteLength) screenBc.postMessage({ type: "term-out", cid: m.cid, data: value });
        }
      } catch {} finally {
        try { reader.releaseLock(); } catch {}
        cleanup();
      }
    } else if (m.type === "term-in") {
      bcTerms.get(m.cid)?.write(m.data);
    } else if (m.type === "term-resize") {
      bcTerms.get(m.cid)?.resize(m.cols, m.rows);
    } else if (m.type === "term-close") {
      bcTerms.get(m.cid)?.close();
    }
  });
}

window.__linuxWasmAttachScreen = async (win, mode, api) => {
  if (!vm) {
    api.setStatus("No VM running", false);
    api.setMessage("Boot a Linux VM in the main window first.");
    return;
  }
  if (mode === "desktop") {
    if (!gpuCheck.checked) {
      api.setStatus("GPU disabled", false);
      api.setMessage("Enable GPU / Display before booting to pop out the desktop.");
      return;
    }
    if (desktopPopup && desktopPopup !== win && !desktopPopup.closed) {
      dockDesktopBack();
    }
    desktopPopup = win;
    desktopPopupApi = api;
    activeCanvas = api.canvas;
    activeCtx = api.canvas.getContext("2d", { alpha: false });
    activeWrap = api.stage;
    fbImageData = null;
    forceNextDraw = true;
    desktopPopupUnbind = bindCanvasInput(api.canvas);
    desktopPopupRo = new win.ResizeObserver(() => syncDisplaySize(false));
    desktopPopupRo.observe(api.stage);
    api.onFullscreenChange = () => {
      setTimeout(() => syncDisplaySize(true), 60);
      syncDisplaySize(true);
    };
    api.setTitle(`${currentDistro?.name || "Linux"} — Desktop (Screen 2)`);
    api.setStatus("Connected", true);
    api.setMessage(hasDrawnFrame ? "" : "Waiting for GNOME/Xorg output…");
    api.setOnDock(() => dockDesktopBack());
    win.addEventListener("pagehide", () => {
      if (desktopPopup === win) dockDesktopBack({ skipClose: true });
    });
    updatePopoutButtons();
    updateDesktopEmptyState();
    startRenderLoop(true);
    syncDisplaySize(true);
    api.canvas.focus();
    return;
  }

  // Independent 2nd terminal shell via vsock PTY
  api.setTitle(`${currentDistro?.name || "Linux"} — Terminal`);
  api.setStatus("Spawning shell…", true);
  api.setMessage("");
  let pty = null;
  let closed = false;
  let pRo = null;
  const cleanup = (closeWin = false) => {
    if (closed) return;
    closed = true;
    termPopups.delete(entry);
    if (pRo) { try { pRo.disconnect(); } catch {} pRo = null; }
    if (pty) { try { pty.close(); } catch {} pty = null; }
    if (closeWin && !win.closed) { try { win.close(); } catch {} }
  };
  const entry = { win, close: () => cleanup(true) };
  termPopups.add(entry);
  api.setOnDock(() => cleanup(true));
  win.addEventListener("pagehide", () => cleanup(false));

  const fitPop = () => {
    if (closed || win.closed) return;
    try {
      api.fitAddon.fit();
      if (pty) pty.resize(api.term.cols, api.term.rows);
    } catch {}
  };
  pRo = new win.ResizeObserver(fitPop);
  pRo.observe(api.stage);
  api.onFullscreenChange = () => {
    fitPop();
    win.requestAnimationFrame(fitPop);
    setTimeout(fitPop, 120);
  };

  try {
    pty = await vm.spawn(undefined, undefined, { cols: api.term.cols || 100, rows: api.term.rows || 32 });
  } catch (e) {
    if (!closed) {
      api.setStatus("Spawn failed", false);
      api.term.writeln(`\x1b[1;31m[linux-wasm]\x1b[0m Could not spawn shell: ${e?.message || e}`);
    }
    return;
  }
  if (closed) {
    try { pty.close(); } catch {}
    return;
  }
  api.setStatus(`pts/${pty.pts} · pid ${pty.pid}`, true);
  api.term.focus();
  fitPop();

  api.term.onData((data) => {
    if (pty && !closed) pty.write(data).catch(() => {});
  });
  api.term.onBinary((data) => {
    if (!pty || closed) return;
    const bytes = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i) & 0xff;
    pty.write(bytes).catch(() => {});
  });

  const reader = pty.output.getReader();
  try {
    while (!closed) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value?.byteLength) api.term.write(value);
    }
  } catch {
    // PTY ended or VM stopped
  } finally {
    try { reader.releaseLock(); } catch {}
    if (!closed) {
      api.setStatus("Shell exited", false);
      api.term.writeln("\r\n\x1b[33m[linux-wasm]\x1b[0m Shell exited.");
    }
  }
};

function getActiveFullscreenEl() {
  if (document.fullscreenElement) return document.fullscreenElement;
  if (terminalPane?.classList.contains("pseudo-fs")) return terminalPane;
  if (desktopPane?.classList.contains("pseudo-fs")) return desktopPane;
  return null;
}

function onFullscreenLayoutChange() {
  updateFullscreenButtons();
  fitTerminal();
  requestAnimationFrame(fitTerminal);
  setTimeout(fitTerminal, 120);
  const fs = getActiveFullscreenEl();
  if (fs === desktopPane) {
    syncDisplaySize(true);
    setTimeout(() => syncDisplaySize(true), 120);
    canvas.focus();
  } else if (fs === terminalPane) {
    term.focus();
  } else if (vm && gpuCheck.checked && (!desktopPopup || desktopPopup.closed)) {
    setTimeout(() => syncDisplaySize(true), 120);
  }
}

let fsToggleToken = 0;

async function exitAnyFullscreen() {
  fsToggleToken++;
  terminalPane?.classList.remove("pseudo-fs");
  desktopPane?.classList.remove("pseudo-fs");
  if (document.fullscreenElement) {
    try { await document.exitFullscreen(); } catch {}
  }
  onFullscreenLayoutChange();
}

async function toggleFullscreen(el) {
  if (!el) return;
  const cur = getActiveFullscreenEl();
  if (cur === el) {
    await exitAnyFullscreen();
    return;
  }
  const tok = ++fsToggleToken;
  terminalPane?.classList.remove("pseudo-fs");
  desktopPane?.classList.remove("pseudo-fs");
  if (document.fullscreenElement) {
    try { await document.exitFullscreen(); } catch {}
  }
  const activateFallback = () => {
    if (tok !== fsToggleToken || document.fullscreenElement === el) return;
    el.classList.add("pseudo-fs");
    onFullscreenLayoutChange();
  };
  const fallbackTimer = setTimeout(activateFallback, 200);
  if (el.requestFullscreen) {
    try {
      await Promise.race([
        el.requestFullscreen().catch(() => {}),
        new Promise((r) => setTimeout(r, 200)),
      ]);
    } catch {}
  }
  if (document.fullscreenElement === el) {
    clearTimeout(fallbackTimer);
  } else {
    activateFallback();
  }
}

function updateFullscreenButtons() {
  const fs = getActiveFullscreenEl();
  if (termFsBtn) termFsBtn.textContent = fs === terminalPane ? "Exit Fullscreen" : "Fullscreen";
  if (deskFsBtn) deskFsBtn.textContent = fs === desktopPane ? "Exit Fullscreen" : "Fullscreen";
  if (fullscreenBtn) fullscreenBtn.textContent = fs ? "Exit Fullscreen" : "Fullscreen";
}

document.addEventListener("fullscreenchange", () => {
  fsToggleToken++;
  if (document.fullscreenElement) {
    terminalPane?.classList.remove("pseudo-fs");
    desktopPane?.classList.remove("pseudo-fs");
  }
  onFullscreenLayoutChange();
});

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && (terminalPane?.classList.contains("pseudo-fs") || desktopPane?.classList.contains("pseudo-fs"))) {
    exitAnyFullscreen();
  }
});

termFsBtn?.addEventListener("click", () => toggleFullscreen(terminalPane));
deskFsBtn?.addEventListener("click", () => toggleFullscreen(desktopPane));
termPopoutBtn?.addEventListener("click", () => popOutTerminal());
deskPopoutBtn?.addEventListener("click", () => popOutDesktop());
dockBackBtn?.addEventListener("click", () => dockDesktopBack());
popoutDesktopBtn?.addEventListener("click", () => popOutDesktop());
popoutTermBtn?.addEventListener("click", () => popOutTerminal());
fullscreenBtn?.addEventListener("click", () => {
  if (getActiveFullscreenEl()) {
    exitAnyFullscreen();
    return;
  }
  const preferDesktop =
    !desktopPopup &&
    (workspace.classList.contains("view-desktop") ||
      (workspace.classList.contains("view-split") && (hasDrawnFrame || gpuCheck.checked)));
  toggleFullscreen(preferDesktop ? desktopPane : terminalPane);
});

// --- VM Lifecycle ---
function updateButtons(running) {
  const busy = isSavingState;
  bootBtn.disabled = running || busy || !catalog.length;
  if (saveBtn) saveBtn.disabled = !running || busy || !vm || !vaultReady;
  stopBtn.disabled = !running || busy;
  puttyBtn.disabled = !running || busy;
  const isRockyDesktop = running && !busy && currentDistro?.file === "rocky9-desktop.erofs";
  const hasYum = running && !busy && /yum|dnf/i.test(currentDistro?.pkgManager || "");
  if (reposBtn) reposBtn.disabled = !hasYum;
  gnomeBtn.disabled = !isRockyDesktop;
  vscodeBtn.disabled = !isRockyDesktop;
  if (popoutDesktopBtn) popoutDesktopBtn.disabled = !running || busy || !vm || !gpuCheck.checked;
  if (popoutTermBtn) popoutTermBtn.disabled = !running || busy || !vm;
  if (fullscreenBtn) fullscreenBtn.disabled = !running && launcher && !launcher.classList.contains("hidden");
  distroSelect.disabled = running || busy;
  memSelect.disabled = running || busy;
  cpuSelect.disabled = running || busy;
  diskSelect.disabled = running || busy;
  diskSizeSelect.disabled = running || busy || diskSelect.value === "none";
  gpuCheck.disabled = running || busy;
  const launcherBtn = $("launcher-btn");
  if (launcherBtn) launcherBtn.disabled = running || busy;
  updateResumeButton();
  updatePopoutButtons();
  updateFullscreenButtons();
}

function startStatsPolling(cpus, bootMs, verb = "boot") {
  clearInterval(statsTimer);
  statsTimer = setInterval(async () => {
    if (!vm || isSavingState) return;
    try {
      const s = await vm.stats();
      const rd = fmtBytes(s.block?.bytesRead || 0);
      const jit = s.jit?.compiled ?? 0;
      statsPill.textContent = `${s.cpus || cpus} CPU · read ${rd} · JIT ${jit} · ${verb} ${bootMs} ms`;
    } catch {}
  }, 1500);
}

async function stopVm() {
  if (!vm || isSavingState) return;
  const target = vm;
  disconnectSshBridge();
  clearInterval(statsTimer);
  statsTimer = null;
  setStatus("booting", "Shutting down…");
  try {
    target.write("\x03\npoweroff\n");
    await Promise.race([
      target.exited,
      new Promise((r) => setTimeout(r, 3500)),
    ]);
    await target.stop?.();
  } catch {}
  cleanupAfterExit();
}

async function saveAndSuspendVm() {
  if (!vm || isSavingState || !currentDistro) return;
  if (!vaultReady || !vault) {
    term.writeln("\r\n\x1b[31m[linux-wasm]\x1b[0m OPFS storage is unavailable; cannot save session snapshot.\r\n");
    return;
  }

  const target = vm;
  const distro = currentDistro;
  const sess = vmSession || {};
  isSavingState = true;
  wasSuspended = false;
  if (saveBtn) saveBtn.textContent = "Saving…";
  updateButtons(true);
  setStatus("booting", "Saving state…");

  // Close pop-out terminals/desktop and pause stats/SSH so vsock stays quiet during snapshot
  if (desktopPopup && !desktopPopup.closed) dockDesktopBack();
  closeAllTermPopups();
  clearInterval(statsTimer);
  statsTimer = null;
  disconnectSshBridge();
  await new Promise((r) => setTimeout(r, 120));

  const t0 = performance.now();
  let savedBytes = 0;

  const runSnapshot = async (hadGnome) => {
    let lastErr;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await target.snapshot({
          commitTimeoutMs: 120_000,
          commit: async (snap) => {
            setStatus("booting", "Encoding state…");
            const encoded = encodeSnapshot(snap);
            savedBytes = encoded.byteLength;
            const d = snap.devices || {};
            const meta = {
              id: distro.id,
              distroFile: distro.file,
              distroName: distro.name,
              distroMtime: distro.mtime || "",
              distroSize: distro.sizeBytes || 0,
              cpus: snap.cpus || sess.cpus || 1,
              memoryMiB: Math.round((snap.memory?.byteLength || 0) / 1048576) || sess.memoryMiB || 1024,
              diskBackend: sess.diskBackend || "none",
              diskSizeGiB: sess.diskSizeGiB || distro.dataDiskGiB || 4,
              gpu: "gpu" in d && d.gpu !== undefined,
              hadDisplay: "display" in d && d.display !== undefined,
              hadSound: "sound" in d && d.sound !== undefined,
              hadNet: "network" in d && d.network !== undefined,
              hadTs: Boolean(sess.hadTs),
              hadVault: Boolean(d.vsock?.mounts?.mounts?.length),
              hadGnome: Boolean(hadGnome),
              sizeBytes: savedBytes,
              rawMemoryBytes: snap.memory?.byteLength || 0,
              savedAt: Date.now(),
            };
            setStatus("booting", `Writing ${fmtBytes(savedBytes)}…`);
            await vault.saveSnapshot(distro.id, meta, encoded);
            // Mark suspended only after OPFS commit succeeded (unkernel stops VM next)
            wasSuspended = true;
          },
        });
        return;
      } catch (e) {
        lastErr = e;
        const msg = String(e?.message || e);
        const isTransient = /vsock packets|host file systems|shm requests|request is in flight|save is in flight/i.test(msg) && !/virtio-gpu/i.test(msg);
        if (isTransient && attempt < 3 && vm === target) {
          await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
          continue;
        }
        throw e;
      }
    }
    throw lastErr;
  };

  try {
    try {
      await runSnapshot(false);
    } catch (e) {
      const msg = String(e?.message || e);
      if (/virtio-gpu/i.test(msg) && vm === target) {
        const stopGui = confirm(
          "unkernel cannot snapshot active WebGL2/virgl GPU textures while GNOME/Xorg is running.\n\n" +
          "Close GNOME/Xorg now and save the VM's RAM & session state? (GNOME will automatically relaunch when you click Resume.)",
        );
        if (!stopGui) throw new Error("Cancelled (GNOME/Xorg is still holding virtio-gpu resources).");
        setStatus("booting", "Stopping GNOME/Xorg…");
        term.writeln("\r\n\x1b[33m[linux-wasm]\x1b[0m Stopping GNOME/Xorg (including root Xorg) to release GPU resources before saving state...");
        await target.exec("bash", [
          "-lc",
          "pkill -TERM -x gnome-session-binary gnome-shell mutter gsd-xsettings 2>/dev/null || true; " +
          "sudo -n pkill -TERM -x Xorg 2>/dev/null || pkill -TERM -x Xorg 2>/dev/null || true; " +
          "for i in $(seq 1 35); do pgrep -x Xorg >/dev/null || break; sleep 0.2; done; " +
          "sudo -n pkill -KILL -x Xorg 2>/dev/null || true; " +
          "pkill -KILL -x gnome-shell gnome-session-binary 2>/dev/null || true; " +
          "pkill -f 'xrandr.*--auto' 2>/dev/null || true; " +
          "sudo -n rm -f /tmp/.X0-lock /tmp/.X11-unix/X0 2>/dev/null || true; " +
          "sleep 0.6",
        ]).catch(() => {});
        // Allow async DRM/virgl RESOURCE_UNREF queue to finish draining
        let gpuSaved = false;
        let gpuErr = null;
        for (let g = 0; g < 3; g++) {
          try {
            await runSnapshot(true);
            gpuSaved = true;
            break;
          } catch (ge) {
            gpuErr = ge;
            if (!/virtio-gpu/i.test(String(ge?.message || ge)) || vm !== target) throw ge;
            await new Promise((r) => setTimeout(r, 600));
          }
        }
        if (!gpuSaved) throw gpuErr;
      } else {
        throw e;
      }
    }

    await Promise.race([target.exited, new Promise((r) => setTimeout(r, 5000))]);
    const ms = Math.round(performance.now() - t0);
    term.writeln(
      `\r\n\x1b[1;32m[linux-wasm]\x1b[0m Session saved & suspended (${fmtBytes(savedBytes)} in ${ms} ms). Click \x1b[1mResume\x1b[0m anytime to restore.\r\n`,
    );
    cleanupAfterExit({ suspended: true });
    await refreshSnapshots();
    refreshVaultStatsOnly();
  } catch (e) {
    isSavingState = false;
    wasSuspended = false;
    if (saveBtn) saveBtn.textContent = "Save State";
    const msg = String(e?.message || e);
    term.writeln(`\r\n\x1b[1;31m[save state failed]\x1b[0m ${msg}\r\n`);
    if (vm === target) {
      connectSshBridge(distro.id);
      startStatsPolling(sess.cpus || 1, sess.bootMs || 0, sess.verb || "boot");
      updateButtons(true);
      setStatus("running", "Running (save failed)");
    } else {
      cleanupAfterExit();
    }
  }
}

function cleanupAfterExit({ suspended = false } = {}) {
  const prevSession = vmSession;
  const keepSnapshot = suspended || wasSuspended;
  disconnectSshBridge();
  if (desktopPopup && !desktopPopup.closed) {
    dockDesktopBack();
  }
  closeAllTermPopups();
  stopRenderLoop(true);
  clearInterval(statsTimer);
  statsTimer = null;
  if (unsubOutput) { unsubOutput(); unsubOutput = null; }
  if (wasiServer) { try { wasiServer.close(); } catch {} wasiServer = null; }
  if (audioOut) { try { audioOut.close(); } catch {} audioOut = null; }
  vm = null;
  currentDistro = null;
  vmSession = null;
  vaultMount = null;
  isSavingState = false;
  wasSuspended = false;
  if (saveBtn) saveBtn.textContent = "Save State";
  vault?.closeAllFds?.().catch(() => {});
  repoManager?.close?.();
  updateVaultMountPill();
  tsPill.hidden = true;
  glPill.hidden = true;
  updateButtons(false);
  setStatus("", keepSnapshot ? "Suspended" : "Stopped");

  // unkernel invalidates a snapshot once a resumed session writes to its persistent disk
  if (prevSession?.resumedFromSnapshot && !keepSnapshot && prevSession.diskBackend !== "none" && vaultReady && vault) {
    vault.deleteSnapshot(prevSession.distroId).catch(() => {}).finally(() => {
      refreshSnapshots();
      refreshVaultStatsOnly();
    });
  } else {
    updateResumeButton();
  }
}

async function bootVm({ autoGnome = false, resume = false, _fromFallback = false } = {}) {
  const distro = getSelectedDistro();
  if (!distro || vm || isSavingState) return;

  if (resume && !vaultReady) {
    await initVault();
  }

  let snapMeta = null;
  let restoreSnap = null;
  if (resume) {
    if (!vaultReady || !vault) {
      term.writeln("\x1b[33m[linux-wasm]\x1b[0m OPFS unavailable; starting fresh boot instead.");
      return bootVm({ autoGnome, resume: false, _fromFallback: true });
    }
    try {
      launcher.classList.add("hidden");
      term.reset();
      term.writeln(`\x1b[1;34m[linux-wasm]\x1b[0m Loading saved snapshot for ${distro.name}...`);
      setStatus("booting", "Loading snapshot…");
      const loaded = await vault.loadSnapshot(distro.id);
      snapMeta = loaded.meta;
      const imageChanged =
        snapMeta.distroFile !== distro.file ||
        (snapMeta.distroMtime && distro.mtime && snapMeta.distroMtime !== distro.mtime) ||
        (snapMeta.distroSize && distro.sizeBytes && snapMeta.distroSize !== distro.sizeBytes);
      if (imageChanged) {
        await vault.deleteSnapshot(distro.id).catch(() => {});
        await refreshSnapshots();
        term.writeln("\x1b[33m[linux-wasm]\x1b[0m Distro image was updated since snapshot; discarded old snapshot and booting fresh.");
        if (!_fromFallback) return bootVm({ autoGnome, resume: false, _fromFallback: true });
        return;
      }
      await vault.closeAllFds().catch(() => {});
      restoreSnap = decodeSnapshot(new Uint8Array(loaded.buffer));
    } catch (e) {
      await vault.deleteSnapshot(distro.id).catch(() => {});
      await refreshSnapshots();
      term.writeln(`\x1b[33m[linux-wasm]\x1b[0m Could not read saved snapshot (${e?.message || e}); booting fresh.`);
      if (!_fromFallback) return bootVm({ autoGnome, resume: false, _fromFallback: true });
      return;
    }
  } else {
    launcher.classList.add("hidden");
    term.reset();
    term.writeln(`\x1b[1;34m[linux-wasm]\x1b[0m Booting ${distro.name}...`);
  }

  const snapDevs = restoreSnap?.devices || {};
  const hasDev = (k) => k in snapDevs && snapDevs[k] !== undefined;

  let memoryMiB = Number(memSelect.value) || distro.defaultMemMiB || 1024;
  let requestedCpus = Number(cpuSelect.value) || distro.defaultCpus || 4;
  let wantGpu = gpuCheck.checked;
  let wantDisplay = wantGpu;
  let wantSound = wantGpu;
  let diskBackend = diskSelect.value;
  let requestedGiB = Number(diskSizeSelect.value) || distro.dataDiskGiB || 4;

  if (restoreSnap && snapMeta) {
    memoryMiB = Math.round(restoreSnap.memory.byteLength / 1048576) || snapMeta.memoryMiB || memoryMiB;
    requestedCpus = restoreSnap.cpus || snapMeta.cpus || 1;
    wantGpu = hasDev("gpu");
    wantDisplay = hasDev("display");
    wantSound = hasDev("sound");
    diskBackend = snapMeta.diskBackend || "none";
    requestedGiB = snapMeta.diskSizeGiB || requestedGiB;
    // Reflect restored config in toolbar controls
    if (Array.from(memSelect.options).some((o) => Number(o.value) === memoryMiB)) memSelect.value = String(memoryMiB);
    if (Array.from(cpuSelect.options).some((o) => Number(o.value) === requestedCpus)) cpuSelect.value = String(requestedCpus);
    if (Array.from(diskSelect.options).some((o) => o.value === diskBackend)) diskSelect.value = diskBackend;
    if (Array.from(diskSizeSelect.options).some((o) => Number(o.value) === requestedGiB)) diskSizeSelect.value = String(requestedGiB);
    gpuCheck.checked = wantGpu;
  }

  setView(autoGnome || snapMeta?.hadGnome ? "split" : "terminal");
  fitTerminal();

  if (!restoreSnap && diskBackend === "opfs" && !(await opfsAvailable())) {
    term.writeln("\x1b[33m[linux-wasm]\x1b[0m OPFS unavailable; falling back to IndexedDB.");
    diskBackend = "idb";
  }

  const cpuBlocker = webCpuBlocker({ worker: true });
  const cpus = restoreSnap ? requestedCpus : (cpuBlocker ? 1 : requestedCpus);
  if (cpuBlocker && requestedCpus > 1 && !restoreSnap) {
    term.writeln(`\x1b[33m[linux-wasm]\x1b[0m SMP disabled (${cpuBlocker}); booting with 1 CPU.`);
  }

  const disks = [];
  if (diskBackend !== "none") {
    if (!restoreSnap && diskBackend === "opfs" && navigator.storage?.estimate) {
      try {
        const est = await navigator.storage.estimate();
        const maxGiB = Math.max(4, Math.floor(((est.quota || 0) - 1024 ** 3) / 1024 ** 3));
        if (requestedGiB > maxGiB) {
          term.writeln(`\x1b[33m[linux-wasm]\x1b[0m Clamping /data disk from ${requestedGiB} GiB to ${maxGiB} GiB to stay inside browser quota.`);
          requestedGiB = maxGiB;
        }
      } catch {}
    }
    disks.push({
      kind: "data",
      template: "bundled",
      backend: diskBackend,
      name: `kwdata-${distro.id}`,
      size: requestedGiB * 1024 * 1024 * 1024,
    });
  }

  let netSpec;
  const wispUrl = (netPrefs.wispUrl || "").trim();
  const hasTs = Boolean(netPrefs.tsEnabled);
  const needNet = restoreSnap ? hasDev("network") : Boolean(wispUrl || hasTs);
  if (needNet) {
    netSpec = {
      kind: "net",
      backend: wispUrl ? { kind: "wisp", servers: wispUrl } : { kind: "wisp", servers: [] },
    };
    if (hasTs) {
      let savedState;
      try {
        const s = localStorage.getItem(TS_STATE_PREFIX + distro.id);
        if (s) savedState = JSON.parse(s);
      } catch {}
      netSpec.tailscale = {
        hostname: (netPrefs.tsHost || distro.id || "linux-wasm").trim(),
        ...(sessionTsKey ? { authKey: sessionTsKey } : {}),
        ...(savedState ? { state: savedState } : {}),
        ...(netPrefs.tsControl ? { controlURL: netPrefs.tsControl.trim() } : {}),
        ...(netPrefs.tsExit ? { exitNode: netPrefs.tsExit.trim() } : {}),
      };
    }
  }

  const useSwapfile = Boolean(distro.swapMiB && diskBackend !== "none");
  const snapHasVaultMount = Boolean(restoreSnap?.devices?.vsock?.mounts?.mounts?.some((m) => m.path === "/mnt/vault"));

  const opts = {
    worker: true,
    distro: distro.url,
    disks,
    memoryMiB,
    cpus,
    ...(useSwapfile ? { zswap: distro.swapMiB } : { zram: true }),
    consoleSize: { cols: term.cols, rows: term.rows },
    vsock: true,
    shm: true,
    ...(netSpec ? { net: netSpec } : {}),
    ...(restoreSnap ? { restore: restoreSnap, transferRestore: true } : {}),
    ...(snapHasVaultMount && vaultReady && vault ? { mounts: { "/mnt/vault": vault.createFs() } } : {}),
    onProgress: (p) => {
      setStatus("booting", `Stage: ${p.stage}…`);
    },
    onTailscale: (ev) => {
      if (ev.type === "state") {
        try { localStorage.setItem(TS_STATE_PREFIX + distro.id, JSON.stringify(ev.state)); } catch {}
      } else if (ev.type === "authurl") {
        term.writeln(`\r\n\x1b[1;36m[tailscale]\x1b[0m Sign in: ${ev.url}\r\n`);
        tsPill.hidden = false;
        tsPill.className = "pill warn";
        tsPill.textContent = "Tailscale: login needed (see terminal)";
      } else if (ev.type === "status") {
        const ip = ev.status?.addresses?.[0] || "";
        tsPill.hidden = false;
        tsPill.className = ip ? "pill ok" : "pill warn";
        tsPill.textContent = ip ? `Tailscale: ${ip}` : `Tailscale: ${ev.status?.state || "connecting"}`;
      }
    },
    onDiskError: (idx, err) => {
      term.writeln(`\r\n\x1b[31m[disk ${idx}]\x1b[0m ${err}\r\n`);
    },
  };

  if (wantDisplay) opts.display = { width: 1280, height: 720 };
  if (wantGpu) {
    opts.gl = true;
    opts.gpu = true;
    opts.vk = true;
    opts.va = true;
  }
  if (wantSound) {
    try {
      audioOut = createAudioOut();
      opts.sound = audioOut;
    } catch {}
  }

  // Fresh boot writes to persistent disk, invalidating any earlier snapshot for this distro
  if (!restoreSnap && diskBackend !== "none" && savedSnapshots.has(distro.id) && vaultReady && vault) {
    vault.deleteSnapshot(distro.id).catch(() => {}).finally(() => {
      savedSnapshots.delete(distro.id);
      updateResumeButton();
    });
    term.writeln("\x1b[33m[linux-wasm]\x1b[0m Discarded previous saved snapshot (fresh boot).");
  }

  currentDistro = distro;
  updateButtons(true);
  setStatus("booting", restoreSnap ? "Restoring session…" : "Loading kernel…");
  bootStartMs = performance.now();

  try {
    vm = await createKernel(opts);
  } catch (err) {
    const msg = String(err?.message || err);
    restoreSnap = null;
    opts.restore = undefined;
    cleanupAfterExit();
    if (resume && !_fromFallback && /generation|not the disk|SHA-256|fingerprint|stamp|unsupported snapshot|not an unkernel snapshot|changed|modified|snapshot:/i.test(msg)) {
      if (vaultReady && vault) {
        await vault.deleteSnapshot(distro.id).catch(() => {});
        await refreshSnapshots();
      }
      term.writeln(`\x1b[33m[linux-wasm]\x1b[0m Snapshot could not be restored (${msg}); removed and starting fresh boot...`);
      return bootVm({ autoGnome: autoGnome || Boolean(snapMeta?.hadGnome), resume: false, _fromFallback: true });
    }
    term.writeln(`\x1b[1;31m[boot error]\x1b[0m ${msg}`);
    setStatus("error", "Boot failed");
    return;
  }

  const wasResumed = Boolean(restoreSnap);
  restoreSnap = null;
  opts.restore = undefined;
  const bootMs = Math.round(performance.now() - bootStartMs);
  const verb = wasResumed ? "resume" : "boot";

  vmSession = {
    distroId: distro.id,
    cpus,
    memoryMiB,
    diskBackend,
    diskSizeGiB: requestedGiB,
    gpu: wantGpu,
    hadNet: needNet,
    hadTs: needNet && hasTs,
    hadSound: Boolean(audioOut),
    resumedFromSnapshot: wasResumed,
    bootMs,
    verb,
  };

  setStatus("running", wasResumed ? `Resumed in ${bootMs} ms` : `Booted in ${bootMs} ms`);
  term.writeln(
    wasResumed
      ? `\x1b[1;32m[linux-wasm]\x1b[0m Session resumed in ${bootMs} ms (${cpus} CPU, ${memoryMiB} MiB RAM, ${diskBackend}). Click Save State again before closing to save new changes.`
      : `\x1b[1;32m[linux-wasm]\x1b[0m Kernel ready in ${bootMs} ms (${cpus} CPU, ${memoryMiB} MiB RAM, ${diskBackend}).`,
  );

  unsubOutput = vm.onOutput((bytes) => term.write(bytes));
  updateButtons(true);
  term.focus();
  if (wasResumed) {
    try { vm.resize(term.cols, term.rows); } catch {}
  }

  if (wantGpu || wantDisplay) {
    startRenderLoop();
    vm.gl?.ready?.then(() => {
      glPill.hidden = false;
      glPill.className = "pill warn";
      glPill.textContent = "GPU: ready (lazy)";
    }).catch((err) => {
      term.writeln(`\r\n\x1b[33m[gpu]\x1b[0m GL unavailable: ${err?.message || err}\r\n`);
    });
    vm.gl?.loaded?.then((desc) => {
      glPill.hidden = false;
      glPill.className = "pill ok";
      glPill.title = desc;
      glPill.textContent = `GPU: ${String(desc).slice(0, 38)}`;
    }).catch(() => {});
  }

  connectSshBridge(distro.id);
  attachFastEngines(vm);
  if (snapHasVaultMount) {
    vaultMount = vm.mounts?.get?.("/mnt/vault") || true;
    updateVaultMountPill();
  } else {
    mountVaultIntoVm();
  }

  const bootedVm = vm;
  bootedVm.exited.then((res) => {
    if (vm !== bootedVm) return;
    if (!wasSuspended) {
      term.writeln(`\r\n\x1b[33m[linux-wasm]\x1b[0m VM exited (${res.kind}, code ${res.code}${res.reason ? `: ${res.reason}` : ""}).`);
    }
    cleanupAfterExit({ suspended: wasSuspended });
  });

  startStatsPolling(cpus, bootMs, verb);

  if (autoGnome || (wasResumed && snapMeta?.hadGnome && wantGpu)) {
    launchGnome();
  }
}

resumeBtn?.addEventListener("click", () => bootVm({ resume: true }));
bootBtn.addEventListener("click", () => bootVm({ autoGnome: false }));
saveBtn?.addEventListener("click", () => saveAndSuspendVm());
stopBtn.addEventListener("click", () => stopVm());
puttyBtn.addEventListener("click", () => currentDistro && connectSshBridge(currentDistro.id));

async function launchGnome() {
  if (!vm) return;
  if (workspace.classList.contains("view-terminal")) setView("split");
  term.writeln("\r\n\x1b[1;34m[linux-wasm]\x1b[0m Launching GNOME desktop (log: /tmp/gnome-launch.log)...");
  try {
    const r = await vm.exec("bash", [
      "-lc",
      "if pgrep -x gnome-shell >/dev/null 2>&1; then echo already-running; else nohup setsid /usr/local/bin/start-gnome >/tmp/gnome-launch.log 2>&1 </dev/null & echo started; fi",
    ]);
    if (r.stdout.trim() === "already-running") {
      term.writeln("\x1b[33m[linux-wasm]\x1b[0m GNOME Shell is already running.");
    }
  } catch (e) {
    term.writeln(`\x1b[31m[linux-wasm]\x1b[0m Failed to launch GNOME: ${e?.message || e}`);
  }
}

async function launchVsCode() {
  if (!vm) return;
  if (workspace.classList.contains("view-terminal")) setView("split");
  term.writeln("\r\n\x1b[1;34m[linux-wasm]\x1b[0m Launching VS Code (log: /tmp/vscode.log)...");
  try {
    await vm.exec("bash", [
      "-lc",
      "DISPLAY=:0 XDG_SESSION_TYPE=x11 LIBGL_DRI3_DISABLE=1 nohup setsid /usr/local/bin/code >/tmp/vscode.log 2>&1 </dev/null &",
    ]);
  } catch (e) {
    term.writeln(`\x1b[31m[linux-wasm]\x1b[0m Failed to launch VS Code: ${e?.message || e}`);
  }
}

gnomeBtn.addEventListener("click", () => launchGnome());
vscodeBtn.addEventListener("click", () => launchVsCode());

async function getWispConfig() {
  const res = await fetch("/api/wisp-config", { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function setWispConfig(patch) {
  const res = await fetch("/api/wisp-config", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "linux-wasm",
    },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return res.json();
}

let repoManager = null;

netBtn.addEventListener("click", async () => {
  wispInput.value = netPrefs.wispUrl || "";
  if (sshBridgeInput) sshBridgeInput.value = netPrefs.sshBridgeUrl ?? defaultSshBridgeUrl;
  tsEnable.checked = Boolean(netPrefs.tsEnabled);
  tsKey.value = sessionTsKey;
  tsControl.value = netPrefs.tsControl || "";
  tsHost.value = netPrefs.tsHost || "";
  tsExit.value = netPrefs.tsExit || "";
  try {
    const cfg = await getWispConfig();
    wispPrivateCheck.checked = Boolean(cfg.allowPrivateIps);
    wispLoopbackCheck.checked = Boolean(cfg.allowLoopbackIps);
    wispPrivateCheck.disabled = false;
    wispLoopbackCheck.disabled = false;
  } catch {
    wispPrivateCheck.disabled = true;
    wispLoopbackCheck.disabled = true;
  }
  netDialog.showModal();
});

$("net-save-btn").addEventListener("click", async () => {
  netPrefs = {
    wispUrl: wispInput.value.trim(),
    sshBridgeUrl: sshBridgeInput ? sshBridgeInput.value.trim() : (netPrefs.sshBridgeUrl ?? defaultSshBridgeUrl),
    tsEnabled: tsEnable.checked,
    tsControl: tsControl.value.trim(),
    tsHost: tsHost.value.trim(),
    tsExit: tsExit.value.trim(),
  };
  sessionTsKey = tsKey.value.trim();
  saveNetPrefs(netPrefs);
  if (!wispPrivateCheck.disabled) {
    try {
      await setWispConfig({
        allowPrivateIps: wispPrivateCheck.checked,
        allowLoopbackIps: wispLoopbackCheck.checked,
      });
    } catch {}
  }
});

resetDiskBtn.addEventListener("click", async () => {
  const d = getSelectedDistro();
  if (!d) return;
  if (vm) {
    alert("Power off the VM before resetting its persistent disk.");
    return;
  }
  if (!confirm(`Erase all saved OS files and installed packages for "${d.name}"?\n\n(Your cached files in the File Vault /mnt/vault are kept separately and will NOT be deleted.)`)) return;
  for (const backend of ["opfs", "idb"]) {
    try { await resetDataDisk({ name: `kwdata-${d.id}`, backend }); } catch {}
  }
  await vault?.deleteSnapshot?.(d.id).catch(() => {});
  await refreshSnapshots();
  refreshVault();
  alert("Persistent OS disk and saved snapshot cleared.");
});

window.addEventListener("beforeunload", () => {
  disconnectSshBridge();
  if (desktopPopup && !desktopPopup.closed) {
    try { desktopPopup.close(); } catch {}
  }
  closeAllTermPopups();
});

// Prevent accidental full-page navigation if a file is dropped outside the dropzone
window.addEventListener("dragover", (e) => {
  if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
});
window.addEventListener("drop", async (e) => {
  if (!e.dataTransfer?.types?.includes("Files")) return;
  e.preventDefault();
  if (vaultDropzone.contains(e.target)) return;
  setFilesOpen(true);
  try {
    const items = await collectDroppedItems(e.dataTransfer);
    startUpload(items);
  } catch (err) {
    showVaultNotice(`Could not read dropped items: ${err?.message || err}`);
  }
});

// --- Init ---
async function init() {
  const support = await checkSupport();
  if (!support.ok) {
    supportCallout.hidden = false;
    supportCallout.innerHTML = `<strong>Browser missing required WebAssembly features:</strong> ${support.problems.join("; ")}. Requires Chrome/Edge 137+, Firefox 153+, or Safari 27+ (with JSPI).`;
  } else if (!crossOriginIsolated) {
    supportCallout.hidden = false;
    supportCallout.innerHTML = `<strong>Warning:</strong> Page is not cross-origin isolated. Serve via <code>npm start</code> (COOP/COEP headers) for multi-CPU SMP and OPFS storage.`;
  }

  try {
    const res = await fetch("/api/distros", { cache: "no-store" });
    const data = await res.json();
    catalog = data.distros || [];
    const qsMode = new URLSearchParams(location.search).get("mode")?.toLowerCase();
    if (!qsMode && data.engineMode) engineMode = data.engineMode;
    applyEngineBadge();
    if (data.sshBridge) {
      sshInfo = data.sshBridge;
      $("howto-ssh").textContent = sshInfo.host;
      $("howto-port").textContent = String(sshInfo.port);
      const sftpEl = $("vault-sftp-addr");
      if (sftpEl) sftpEl.textContent = `${sshInfo.host}:${sshInfo.port}`;
    }
  } catch (e) {
    distroCards.innerHTML = `<div class="card"><h2>Could not reach server API</h2><p>${e}</p></div>`;
    return;
  }
  renderCatalog();
  updateButtons(false);
  await initVault();
  await refreshSnapshots();
}

async function refreshCatalog() {
  try {
    const res = await fetch("/api/distros", { cache: "no-store" });
    const data = await res.json();
    catalog = data.distros || [];
    const qsMode = new URLSearchParams(location.search).get("mode")?.toLowerCase();
    if (!qsMode && data.engineMode) engineMode = data.engineMode;
    applyEngineBadge();
    renderCatalog({ preserveSelection: true });
    updateButtons(Boolean(vm));
  } catch {}
}

$("launcher-btn")?.addEventListener("click", () => {
  if (!vm) {
    launcher.classList.remove("hidden");
    refreshSnapshots();
    refreshCatalog();
  }
});

// --- OPFS File Vault (10 GB+ streaming browser cache, mounted at /mnt/vault) ---
const filesDrawer = $("files-drawer");
const filesCloseBtn = $("files-close-btn");
const vaultMountPill = $("vault-mount-pill");
const vaultCopyRootBtn = $("vault-copy-root");
const quotaSummary = $("quota-summary");
const quotaHeadroom = $("quota-headroom");
const quotaBar = $("quota-bar");
const quotaVaultInfo = $("quota-vault-info");
const persistPill = $("persist-pill");
const persistBtn = $("persist-btn");
const vaultNotice = $("vault-notice");
const vaultDropzone = $("vault-dropzone");
const vaultAddFilesBtn = $("vault-add-files");
const vaultAddFolderBtn = $("vault-add-folder");
const vaultFileInput = $("vault-file-input");
const vaultFolderInput = $("vault-folder-input");
const transferCard = $("transfer-card");
const transferName = $("transfer-name");
const transferBar = $("transfer-bar");
const transferMeta = $("transfer-meta");
const transferCancelBtn = $("transfer-cancel");
const vaultBreadcrumbs = $("vault-breadcrumbs");
const vaultUpBtn = $("vault-up-btn");
const vaultMkdirBtn = $("vault-mkdir-btn");
const vaultRefreshBtn = $("vault-refresh-btn");
const vaultClearBtn = $("vault-clear-btn");
const vaultList = $("vault-list");

const TEN_GB = 10 * 1024 * 1024 * 1024;
let vault = null;
let vaultReady = false;
let vaultMount = null;
let vaultCwd = "/";
let activeUploadJobId = null;
let vaultNoticeTimer = null;

function fmtDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return "<1s";
  const s = Math.ceil(sec);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m ${rem}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function fmtSpeed(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return "0 MB/s";
  return `${(bps / (1024 * 1024)).toFixed(bps >= 100 * 1024 * 1024 ? 0 : 1)} MiB/s`;
}

function fmtDate(ms) {
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

function showVaultNotice(msg, { info = false, autoHideMs = 0 } = {}) {
  clearTimeout(vaultNoticeTimer);
  if (!msg) {
    vaultNotice.hidden = true;
    return;
  }
  vaultNotice.textContent = msg;
  vaultNotice.className = info ? "vault-notice info" : "vault-notice";
  vaultNotice.hidden = false;
  if (autoHideMs > 0) {
    vaultNoticeTimer = setTimeout(() => { vaultNotice.hidden = true; }, autoHideMs);
  }
}

function updateVaultMountPill() {
  if (!vaultReady) {
    vaultMountPill.className = "pill warn";
    vaultMountPill.textContent = "OPFS unavailable";
  } else if (vaultMount && vm) {
    vaultMountPill.className = "pill ok";
    vaultMountPill.textContent = "Mounted (rw)";
  } else if (vm) {
    vaultMountPill.className = "pill warn";
    vaultMountPill.textContent = "Mounting…";
  } else {
    vaultMountPill.className = "pill";
    vaultMountPill.textContent = "Cached · auto-mounts at boot";
  }
}

function setFilesOpen(open) {
  filesDrawer.classList.toggle("hidden", !open);
  filesBtn.classList.toggle("active-toggle", open);
  requestAnimationFrame(() => fitTerminal());
  if (open && vaultReady) refreshVault();
}

filesBtn.addEventListener("click", () => setFilesOpen(filesDrawer.classList.contains("hidden")));
filesCloseBtn.addEventListener("click", () => setFilesOpen(false));
diskSelect.addEventListener("change", () => updateButtons(Boolean(vm)));

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showVaultNotice(`Copied ${label || text}`, { info: true, autoHideMs: 2000 });
  } catch {
    showVaultNotice(text, { info: true, autoHideMs: 4000 });
  }
}
vaultCopyRootBtn.addEventListener("click", () => copyText("/mnt/vault"));

async function initVault() {
  if (!navigator.storage?.getDirectory || typeof Worker !== "function") {
    vaultReady = false;
    updateVaultMountPill();
    showVaultNotice("Origin Private File System (OPFS) is unavailable in this browser context. Open over http://127.0.0.1 or HTTPS in Chrome/Edge/Firefox.");
    return;
  }
  try {
    vault = new OpfsVault();
    await vault.init();
    vaultReady = true;
    updateVaultMountPill();
    updateButtons(Boolean(vm));
    await refreshVaultStatsOnly();
  } catch (e) {
    vaultReady = false;
    vault = null;
    updateVaultMountPill();
    showVaultNotice(`OPFS unavailable (${e?.message || e}). Private/Incognito windows may block OPFS caching.`);
  }
}

async function mountVaultIntoVm() {
  const targetVm = vm;
  if (!targetVm || !vaultReady || !vault) {
    updateVaultMountPill();
    return;
  }
  updateVaultMountPill();
  try {
    const m = await targetVm.mount("/mnt/vault", vault.createFs());
    if (vm !== targetVm) return;
    vaultMount = m;
    updateVaultMountPill();
    term.writeln("\x1b[1;32m[linux-wasm]\x1b[0m Browser OPFS cache mounted at \x1b[1m/mnt/vault\x1b[0m (read/write, shared across VMs).");
  } catch (e) {
    if (vm !== targetVm) return;
    vaultMount = null;
    vaultMountPill.className = "pill warn";
    vaultMountPill.textContent = "Mount failed";
    term.writeln(`\x1b[33m[linux-wasm]\x1b[0m Could not mount /mnt/vault: ${e?.message || e}`);
  }
}

function renderStats(st) {
  const pct = st.quota > 0 ? Math.min(100, (st.usage / st.quota) * 100) : 0;
  quotaSummary.textContent = `${fmtBytes(st.usage)} / ${fmtBytes(st.quota)} used (${fmtBytes(st.available)} free)`;
  quotaBar.style.width = `${pct.toFixed(1)}%`;
  quotaBar.className = `progress-fill${pct > 90 ? " danger" : pct > 75 ? " warn" : ""}`;
  quotaVaultInfo.textContent = `Vault: ${fmtBytes(st.vaultBytes)} (${st.vaultFiles} file${st.vaultFiles === 1 ? "" : "s"})`;
  filesBtn.textContent = st.vaultBytes > 0 ? `Files · ${fmtBytes(st.vaultBytes)}` : "Files";

  quotaHeadroom.hidden = false;
  if (st.available + st.vaultBytes >= TEN_GB) {
    quotaHeadroom.className = "pill ok";
    quotaHeadroom.textContent = st.available >= TEN_GB ? "10 GiB+ free" : "10 GiB+ total";
  } else {
    quotaHeadroom.className = "pill warn";
    quotaHeadroom.textContent = `Only ${fmtBytes(st.available)} free`;
  }

  persistPill.className = st.persisted ? "pill ok" : "pill warn";
  persistPill.textContent = st.persisted ? "Persistent" : "Best-effort";
  persistBtn.hidden = Boolean(st.persisted);
}

async function refreshVaultStatsOnly() {
  if (!vaultReady || !vault) return;
  try {
    renderStats(await vault.stats());
  } catch {}
}

function renderBreadcrumbs() {
  vaultBreadcrumbs.textContent = "";
  const rootBtn = document.createElement("button");
  rootBtn.textContent = "/mnt/vault";
  rootBtn.addEventListener("click", () => navigateVault("/"));
  vaultBreadcrumbs.appendChild(rootBtn);

  const parts = vaultCwd === "/" ? [] : vaultCwd.slice(1).split("/");
  let acc = "";
  for (const part of parts) {
    acc += "/" + part;
    const target = acc;
    vaultBreadcrumbs.appendChild(document.createTextNode("/"));
    const b = document.createElement("button");
    b.textContent = part;
    b.addEventListener("click", () => navigateVault(target));
    vaultBreadcrumbs.appendChild(b);
  }
  vaultUpBtn.disabled = vaultCwd === "/";
}

function renderFileList(entries) {
  vaultList.textContent = "";
  if (!entries.length) {
    const empty = document.createElement("div");
    empty.className = "files-empty small";
    empty.textContent = vaultCwd === "/" ? "No cached files yet. Drop files or folders above (10 GB+ supported)." : "Empty folder.";
    vaultList.appendChild(empty);
    return;
  }

  for (const item of entries) {
    const row = document.createElement("div");
    row.className = "file-row";

    const main = document.createElement("div");
    main.className = item.type === "dir" ? "file-main clickable" : "file-main";
    if (item.type === "dir") main.addEventListener("click", () => navigateVault(item.path));

    const icon = document.createElement("span");
    icon.className = item.type === "dir" ? "file-icon" : "file-icon is-file";
    icon.textContent = item.type === "dir" ? "DIR" : "FILE";
    main.appendChild(icon);

    const info = document.createElement("div");
    info.className = "file-info";
    const nameEl = document.createElement("div");
    nameEl.className = "file-name";
    nameEl.textContent = item.name;
    nameEl.title = item.name;
    info.appendChild(nameEl);

    const subEl = document.createElement("div");
    subEl.className = "file-sub";
    if (item.type === "dir") {
      subEl.textContent = "folder";
    } else {
      const parts = [fmtBytes(item.size)];
      if (item.mtimeMs) parts.push(fmtDate(item.mtimeMs));
      if (item.inUse) parts.push("open in VM");
      subEl.textContent = parts.join(" · ");
    }
    info.appendChild(subEl);
    main.appendChild(info);
    row.appendChild(main);

    const actions = document.createElement("div");
    actions.className = "file-actions";

    const guestPath = `/mnt/vault${item.path}`;
    const cpBtn = document.createElement("button");
    cpBtn.className = "btn-icon";
    cpBtn.textContent = "Path";
    cpBtn.title = `Copy ${guestPath}`;
    cpBtn.addEventListener("click", () => copyText(guestPath));
    actions.appendChild(cpBtn);

    if (item.type === "file") {
      const dlBtn = document.createElement("button");
      dlBtn.className = "btn-icon";
      dlBtn.textContent = "Save";
      dlBtn.title = "Download file to your computer";
      dlBtn.disabled = Boolean(item.inUse);
      dlBtn.addEventListener("click", async () => {
        try {
          await vault.download(item.path);
        } catch (e) {
          showVaultNotice(`Download failed: ${e?.message || e}`);
        }
      });
      actions.appendChild(dlBtn);
    }

    const delBtn = document.createElement("button");
    delBtn.className = "btn-icon danger-text";
    delBtn.textContent = "Del";
    delBtn.title = item.type === "dir" ? "Delete folder and its contents" : "Delete cached file";
    delBtn.addEventListener("click", async () => {
      const promptMsg = item.type === "dir"
        ? `Delete folder "${item.name}" and everything inside it from the browser cache?`
        : `Delete "${item.name}" (${fmtBytes(item.size)}) from the browser cache?`;
      if (!confirm(promptMsg)) return;
      try {
        await vault.remove(item.path, { dir: item.type === "dir", recursive: item.type === "dir" });
        await refreshVault();
      } catch (e) {
        showVaultNotice(`Delete failed: ${e?.message || e}`);
      }
    });
    actions.appendChild(delBtn);

    row.appendChild(actions);
    vaultList.appendChild(row);
  }
}

async function navigateVault(p) {
  vaultCwd = p || "/";
  await refreshVault();
}

async function refreshVault() {
  if (!vaultReady || !vault) return;
  renderBreadcrumbs();
  try {
    const [entries, st] = await Promise.all([vault.list(vaultCwd), vault.stats()]);
    renderFileList(entries);
    renderStats(st);
  } catch (e) {
    if (e?.code === "ENOENT" && vaultCwd !== "/") {
      vaultCwd = "/";
      return refreshVault();
    }
    showVaultNotice(`Could not read vault: ${e?.message || e}`);
  }
}

async function startUpload(items) {
  if (!items.length) return;
  if (!vaultReady || !vault) {
    showVaultNotice("OPFS vault is not available in this browser context.");
    return;
  }
  if (activeUploadJobId) {
    showVaultNotice("Wait for the current transfer to finish or cancel it first.");
    return;
  }
  showVaultNotice("");
  const jobId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  activeUploadJobId = jobId;
  transferCard.hidden = false;
  transferBar.style.width = "0%";
  transferName.textContent = `Preparing ${items.length} file${items.length === 1 ? "" : "s"}…`;
  const totalBytes = items.reduce((a, it) => a + (it.file?.size || 0), 0);
  transferMeta.textContent = `0 B / ${fmtBytes(totalBytes)}`;
  vaultAddFilesBtn.disabled = true;
  vaultAddFolderBtn.disabled = true;

  try {
    const res = await vault.uploadBatch(
      vaultCwd,
      items,
      (p) => {
        const pct = p.totalBytes > 0 ? Math.min(100, (p.bytesDone / p.totalBytes) * 100) : 100;
        transferBar.style.width = `${pct.toFixed(1)}%`;
        transferName.textContent = `(${p.fileIndex}/${p.fileCount}) ${p.currentFile || "finishing…"}`;
        transferMeta.textContent = `${fmtBytes(p.bytesDone)} / ${fmtBytes(p.totalBytes)} · ${fmtSpeed(p.speedBps)} · ETA ${fmtDuration(p.etaSec)}`;
      },
      jobId,
    );
    if (res.cancelled) {
      showVaultNotice(`Transfer cancelled (${res.filesDone} file${res.filesDone === 1 ? "" : "s"} completed; partial file removed).`, { info: true, autoHideMs: 5000 });
    } else {
      const avg = res.elapsedSec > 0 ? fmtSpeed(res.bytesDone / res.elapsedSec) : "";
      showVaultNotice(`Cached ${res.filesDone} file${res.filesDone === 1 ? "" : "s"} (${fmtBytes(res.bytesDone)}) in OPFS${avg ? ` at ${avg}` : ""}.`, { info: true, autoHideMs: 6000 });
    }
  } catch (e) {
    showVaultNotice(`Transfer failed: ${e?.message || e}`);
  } finally {
    activeUploadJobId = null;
    transferCard.hidden = true;
    vaultAddFilesBtn.disabled = false;
    vaultAddFolderBtn.disabled = false;
    await refreshVault();
  }
}

transferCancelBtn.addEventListener("click", () => {
  if (activeUploadJobId && vault) vault.cancelUpload(activeUploadJobId);
});

vaultAddFilesBtn.addEventListener("click", () => {
  vaultFileInput.value = "";
  vaultFileInput.click();
});
vaultAddFolderBtn.addEventListener("click", () => {
  vaultFolderInput.value = "";
  vaultFolderInput.click();
});

vaultFileInput.addEventListener("change", () => {
  const items = Array.from(vaultFileInput.files || []).map((file) => ({ relPath: file.name, file }));
  startUpload(items);
});
vaultFolderInput.addEventListener("change", () => {
  const items = Array.from(vaultFolderInput.files || []).map((file) => ({ relPath: file.webkitRelativePath || file.name, file }));
  startUpload(items);
});

vaultDropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  vaultDropzone.classList.add("dragover");
});
vaultDropzone.addEventListener("dragleave", () => vaultDropzone.classList.remove("dragover"));
vaultDropzone.addEventListener("drop", async (e) => {
  e.preventDefault();
  vaultDropzone.classList.remove("dragover");
  try {
    const items = await collectDroppedItems(e.dataTransfer);
    startUpload(items);
  } catch (err) {
    showVaultNotice(`Could not read dropped items: ${err?.message || err}`);
  }
});

vaultUpBtn.addEventListener("click", () => {
  if (vaultCwd === "/") return;
  const idx = vaultCwd.lastIndexOf("/");
  navigateVault(idx <= 0 ? "/" : vaultCwd.slice(0, idx));
});

vaultMkdirBtn.addEventListener("click", async () => {
  if (!vaultReady || !vault) return;
  const name = prompt("New folder name:");
  if (!name) return;
  const clean = name.trim();
  if (!clean || clean.includes("/") || clean.includes("\\") || clean === "." || clean === "..") {
    showVaultNotice("Invalid folder name.");
    return;
  }
  try {
    await vault.mkdir(vaultCwd === "/" ? `/${clean}` : `${vaultCwd}/${clean}`);
    await refreshVault();
  } catch (e) {
    showVaultNotice(`Could not create folder: ${e?.message || e}`);
  }
});

vaultRefreshBtn.addEventListener("click", () => refreshVault());

vaultClearBtn.addEventListener("click", async () => {
  if (!vaultReady || !vault) return;
  if (!confirm("Delete ALL cached files in the browser File Vault (/mnt/vault)?")) return;
  try {
    await vault.clear();
    vaultCwd = "/";
    showVaultNotice("File Vault cleared.", { info: true, autoHideMs: 3000 });
    await refreshVault();
  } catch (e) {
    showVaultNotice(`Could not clear vault: ${e?.message || e}`);
  }
});

persistBtn.addEventListener("click", async () => {
  try {
    const granted = await navigator.storage?.persist?.();
    if (granted) {
      showVaultNotice("Persistent storage granted — the browser will not automatically evict your cached files.", { info: true, autoHideMs: 5000 });
    } else {
      showVaultNotice("Browser kept storage as best-effort (files still persist across reloads unless disk space runs very low). Bookmarking the page helps Chrome grant persistence.", { info: true, autoHideMs: 7000 });
    }
    await refreshVaultStatsOnly();
  } catch (e) {
    showVaultNotice(`Persist request failed: ${e?.message || e}`);
  }
});

repoManager = createYumRepoManager({
  getVm: () => vm,
  getWispConfig,
  setWispConfig,
  logToTerminal: (msg) => term.write(msg),
});
reposBtn?.addEventListener("click", () => repoManager.open());

init();
