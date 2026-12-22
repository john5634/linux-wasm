// Dedicated Web Worker keeping our AOT WasmGC OpenJDK javac warm in memory.
// Zero main-thread blocking, zero re-init cost across compiles, zero libzip JNI needed.

let readyPromise = null;

async function ensureReady(wasmJsUrl, wasmBinUrl) {
  if (readyPromise) return readyPromise;
  readyPromise = (async () => {
    const t0 = performance.now();
    // Fetch and evaluate GraalVM WebImage loader (built with -H:-AutoRunVM)
    const jsResp = await fetch(wasmJsUrl);
    if (!jsResp.ok) throw new Error(`Failed to fetch ${wasmJsUrl}: HTTP ${jsResp.status}`);
    const jsCode = await jsResp.text();
    // Evaluate in worker global scope so `GraalVM` is defined
    const initFn = new Function(`${jsCode}\nreturn typeof GraalVM !== 'undefined' ? GraalVM : globalThis.GraalVM;`);
    const GraalVM = initFn();
    if (!GraalVM || typeof GraalVM.run !== 'function') {
      throw new Error('GraalVM.run not found in javac-wasm.js');
    }
    const cfg = new GraalVM.Config();
    cfg.wasm_path = wasmBinUrl;
    await GraalVM.run([], cfg);
    if (typeof globalThis.__wasmJavacCompile !== 'function') {
      throw new Error('WasmGC javac did not register globalThis.__wasmJavacCompile');
    }
    return { initMs: Math.round(performance.now() - t0) };
  })();
  return readyPromise;
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  const { id, cmd } = msg;
  try {
    if (cmd === 'init') {
      const info = await ensureReady(
        msg.wasmJsUrl || '/wasm-javac/javac-wasm.js',
        msg.wasmBinUrl || '/wasm-javac/javac-wasm.js.wasm',
      );
      self.postMessage({ id, ok: true, ...info });
      return;
    }
    if (!readyPromise) {
      await ensureReady(
        msg.wasmJsUrl || '/wasm-javac/javac-wasm.js',
        msg.wasmBinUrl || '/wasm-javac/javac-wasm.js.wasm',
      );
    } else {
      await readyPromise;
    }
    if (cmd === 'resetCp') {
      const res = globalThis.__wasmJavacResetCp({});
      self.postMessage({ id, ok: Boolean(res?.ok), error: res?.error });
      return;
    }
    if (cmd === 'compile') {
      const t0 = performance.now();
      const res = globalThis.__wasmJavacCompile({
        files: msg.files || {},
        jarEntries: msg.jarEntries || {},
        cpFiles: msg.cpFiles || {},
        options: msg.options || [],
      });
      // Normalize GraalVM WebImage proxy objects into plain cloneable JS objects
      const diagnostics = [];
      if (res.diagnostics && typeof res.diagnostics.length === 'number') {
        for (let i = 0; i < res.diagnostics.length; i++) diagnostics.push(String(res.diagnostics[i]));
      }
      const classes = {};
      if (res.classes) {
        for (const k of Object.keys(res.classes)) {
          classes[k] = String(res.classes[k]);
        }
      }
      self.postMessage({
        id,
        ok: Boolean(res.ok),
        diagnostics,
        classes,
        classCount: Number(res.classCount || 0),
        compileMs: Number(res.compileMs || 0),
        totalMs: Number(res.totalMs || 0),
        workerWallMs: Math.round(performance.now() - t0),
      });
      return;
    }
    self.postMessage({ id, ok: false, error: `Unknown command: ${cmd}` });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.stack || err) });
  }
};
