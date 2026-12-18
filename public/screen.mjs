// Secondary screen window for Linux-in-Wasm (desktop pop-out or independent 2nd terminal).
// Served same-origin with COOP/COEP headers so window.opener shares the browsing context group.

import { FitAddon } from "/vendor/xterm-fit/lib/addon-fit.mjs";
import { Terminal } from "/vendor/xterm/lib/xterm.mjs";

const params = new URLSearchParams(location.search);
const mode = params.get("mode") === "terminal" ? "terminal" : "desktop";

const dot = document.getElementById("dot");
const titleEl = document.getElementById("title");
const statusEl = document.getElementById("status");
const fsBtn = document.getElementById("fs-btn");
const dockBtn = document.getElementById("dock-btn");
const fsExitBtn = document.getElementById("fs-exit-btn");
const fsDockBtn = document.getElementById("fs-dock-btn");
const stage = document.getElementById("stage");
const canvas = document.getElementById("display");
const termHost = document.getElementById("terminal");
const msgEl = document.getElementById("msg");

stage.classList.add(mode === "terminal" ? "mode-terminal" : "mode-desktop");

if (mode === "terminal") {
  document.title = "Linux-in-Wasm — Terminal (Screen 2)";
  titleEl.textContent = "Terminal — Screen 2";
  dockBtn.textContent = "Close";
  fsDockBtn.textContent = "Close";
} else {
  document.title = "Linux-in-Wasm — Desktop (Screen 2)";
  titleEl.textContent = "Desktop — Screen 2";
}

function setStatus(text, ok = true) {
  statusEl.textContent = text;
  dot.className = ok ? "dot" : "dot warn";
}

function setMessage(text) {
  if (!text) {
    msgEl.classList.add("hidden");
  } else {
    msgEl.textContent = text;
    msgEl.classList.remove("hidden");
  }
}

function syncFsUi() {
  const isFs = Boolean(document.fullscreenElement) || stage.classList.contains("pseudo-fs");
  fsBtn.textContent = isFs ? "Exit Fullscreen" : "Fullscreen";
  if (mode === "desktop") canvas.focus();
  else if (term) term.focus();
  api.onFullscreenChange?.(isFs);
}

let fsToggleToken = 0;
async function exitAnyFullscreen() {
  fsToggleToken++;
  stage.classList.remove("pseudo-fs");
  if (document.fullscreenElement) {
    try { await document.exitFullscreen(); } catch {}
  }
  syncFsUi();
}

async function toggleFullscreen() {
  if (document.fullscreenElement || stage.classList.contains("pseudo-fs")) {
    await exitAnyFullscreen();
    return;
  }
  const tok = ++fsToggleToken;
  const activateFallback = () => {
    if (tok !== fsToggleToken || document.fullscreenElement) return;
    stage.classList.add("pseudo-fs");
    syncFsUi();
  };
  const fallbackTimer = setTimeout(activateFallback, 200);
  if (stage.requestFullscreen) {
    try {
      await Promise.race([
        stage.requestFullscreen().catch(() => {}),
        new Promise((r) => setTimeout(r, 200)),
      ]);
    } catch {}
  }
  if (document.fullscreenElement) {
    clearTimeout(fallbackTimer);
  } else {
    activateFallback();
  }
}

fsBtn.addEventListener("click", () => toggleFullscreen());
fsExitBtn.addEventListener("click", () => exitAnyFullscreen());
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && stage.classList.contains("pseudo-fs")) {
    exitAnyFullscreen();
  }
});

let term = null;
let fitAddon = null;
if (mode === "terminal") {
  term = new Terminal({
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
  fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.open(termHost);
  fitAddon.fit();
}

let onDock = () => window.close();
dockBtn.addEventListener("click", () => onDock());
fsDockBtn.addEventListener("click", () => {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  onDock();
});

const api = {
  mode,
  stage,
  canvas,
  term,
  fitAddon,
  setTitle: (t) => {
    titleEl.textContent = t;
    document.title = `Linux-in-Wasm — ${t}`;
  },
  setStatus,
  setMessage,
  setOnDock: (fn) => { onDock = typeof fn === "function" ? fn : () => window.close(); },
  onFullscreenChange: null,
};

document.addEventListener("fullscreenchange", () => syncFsUi());

function attachTerminalViaBroadcastChannel() {
  if (typeof BroadcastChannel !== "function" || !term) return false;
  const bc = new BroadcastChannel("linux-wasm-screen");
  const cid = `term-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let linked = false;
  let closed = false;

  const sendResize = () => {
    if (closed) return;
    try {
      fitAddon.fit();
      if (linked) bc.postMessage({ type: "term-resize", cid, cols: term.cols, rows: term.rows });
    } catch {}
  };
  const ro = new ResizeObserver(sendResize);
  ro.observe(stage);
  api.onFullscreenChange = () => {
    sendResize();
    requestAnimationFrame(sendResize);
    setTimeout(sendResize, 120);
  };

  term.onData((data) => { if (linked && !closed) bc.postMessage({ type: "term-in", cid, data }); });
  const teardown = (closeWin) => {
    if (closed) return;
    closed = true;
    try { ro.disconnect(); } catch {}
    try { bc.postMessage({ type: "term-close", cid }); bc.close(); } catch {}
    if (closeWin) window.close();
  };
  onDock = () => teardown(true);
  window.addEventListener("pagehide", () => teardown(false));

  bc.addEventListener("message", (ev) => {
    const m = ev.data;
    if (!m || m.cid !== cid) return;
    if (m.type === "term-ready") {
      linked = true;
      setMessage("");
      api.setTitle(m.title || "Terminal — Screen 2");
      setStatus(m.status || "Connected", true);
      sendResize();
      term.focus();
    } else if (m.type === "term-out") {
      term.write(m.data);
    } else if (m.type === "term-error") {
      setStatus("Error", false);
      setMessage("");
      term.writeln(`\r\n\x1b[1;31m[linux-wasm]\x1b[0m ${m.message}`);
    } else if (m.type === "term-exit") {
      linked = false;
      setStatus("Shell exited", false);
      term.writeln("\r\n\x1b[33m[linux-wasm]\x1b[0m Shell exited.");
    }
  });

  setStatus("Connecting…", true);
  setMessage("Waiting for main Linux-in-Wasm tab to respond…");
  fitAddon.fit();
  bc.postMessage({ type: "term-open", cid, cols: term.cols || 100, rows: term.rows || 32 });
  setTimeout(() => {
    if (!linked && !closed) {
      setStatus("Not linked", false);
      setMessage("No running Linux-in-Wasm VM answered. Keep the main tab booted, then refresh or click 2nd Terminal.");
    }
  }, 4000);
  return true;
}

if (window.opener && !window.opener.closed && typeof window.opener.__linuxWasmAttachScreen === "function") {
  try {
    window.opener.__linuxWasmAttachScreen(window, mode, api);
  } catch (e) {
    setStatus("Attach failed", false);
    setMessage(`Could not connect to main window: ${e?.message || e}`);
  }
} else if (mode === "terminal" && attachTerminalViaBroadcastChannel()) {
  // Handled via same-origin BroadcastChannel (works even without window.opener)
} else {
  setStatus("Not linked", false);
  setMessage("Open this window from the main Linux-in-Wasm tab in Chrome/Edge using 2nd Screen (with pop-ups allowed so window.opener stays linked for direct 60 FPS GPU rendering).");
}
