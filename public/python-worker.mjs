// Dedicated Web Worker keeping real upstream CPython 3.14.2 (wasm32) warm in memory.
// Zero main-thread blocking, zero CDN fetches, zero cold-start across Python runs.

let pyodidePromise = null;
let pyodide = null;
let baseModules = null;
const syncedCwdSigs = new Map(); // cwd -> last synced stat signature

async function ensureReady(indexURL) {
  if (pyodidePromise) return pyodidePromise;
  pyodidePromise = (async () => {
    const t0 = performance.now();
    const base = indexURL.endsWith('/') ? indexURL : indexURL + '/';
    const mod = await import(`${base}pyodide.mjs`);
    pyodide = await mod.loadPyodide({ indexURL: base });

    // Pre-import common stdlib modules once during idle warmup so first user run is instant!
    pyodide.runPython(`
import sys, os, io, re, json, hashlib, decimal, datetime, pathlib, runpy, traceback, unittest, configparser, urllib.parse, collections
_KW_PY_VERSION = sys.version
`);
    baseModules = new Set(pyodide.runPython("list(sys.modules.keys())").toJs());
    const initMs = Math.round(performance.now() - t0);
    const version = pyodide.runPython("sys.version.split()[0]");
    console.log(`[PythonWasm] Ready (CPython ${version} wasm32 warmed up in ${initMs} ms)`);
    return { initMs, version };
  })();
  return pyodidePromise;
}

function rmDirRecursive(FS, dir) {
  if (!FS.analyzePath(dir).exists) return;
  for (const name of FS.readdir(dir)) {
    if (name === '.' || name === '..') continue;
    const p = `${dir}/${name}`;
    const st = FS.lstat(p);
    if (FS.isDir(st.mode)) {
      rmDirRecursive(FS, p);
      FS.rmdir(p);
    } else {
      FS.unlink(p);
    }
  }
}

function snapshotTree(FS, root) {
  const snap = new Map(); // relPath -> { size, mtime, bytes? }
  if (!FS.analyzePath(root).exists) return snap;
  function walk(dir, relPrefix) {
    for (const name of FS.readdir(dir)) {
      if (name === '.' || name === '..' || name === '__pycache__') continue;
      const full = `${dir}/${name}`;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = FS.lstat(full);
      if (FS.isDir(st.mode)) {
        walk(full, rel);
      } else if (FS.isFile(st.mode)) {
        snap.set(rel, { size: st.size, mtime: st.mtime ? st.mtime.getTime() : 0 });
      }
    }
  }
  walk(root, '');
  return snap;
}

function syncFilesToMemfs(FS, root, filesObj, forceClean) {
  if (forceClean && FS.analyzePath(root).exists) {
    rmDirRecursive(FS, root);
  }
  FS.mkdirTree(root);
  for (const [rel, raw] of Object.entries(filesObj)) {
    const clean = rel.replace(/^\/+/, '').replace(/^\.\//, '');
    if (!clean || clean.includes('..')) continue;
    const full = `${root}/${clean}`;
    const slash = full.lastIndexOf('/');
    if (slash > 0) FS.mkdirTree(full.slice(0, slash));
    const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    FS.writeFile(full, u8);
  }
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  const { id, cmd } = msg;
  try {
    if (cmd === 'init') {
      const info = await ensureReady(msg.indexURL || '/wasm-python/');
      self.postMessage({ id, ok: true, ...info });
      return;
    }

    if (!pyodidePromise) await ensureReady(msg.indexURL || '/wasm-python/');
    else await pyodidePromise;

    if (cmd === 'version') {
      const v = pyodide.runPython("f'Python {sys.version.split()[0]} (Wasm native CPython)'");
      self.postMessage({ id, ok: true, version: v });
      return;
    }

    if (cmd === 'run') {
      const t0 = performance.now();
      const FS = pyodide.FS;
      const cwd = msg.cwd || '/work';
      const sig = msg.cwdSig || '';
      const hasFiles = msg.files && typeof msg.files === 'object';

      if (hasFiles && (sig === '' || syncedCwdSigs.get(cwd) !== sig)) {
        syncFilesToMemfs(FS, cwd, msg.files, true);
        if (sig) syncedCwdSigs.set(cwd, sig);
      } else {
        FS.mkdirTree(cwd);
      }

      // Also sync any explicitly requested extra files (e.g. absolute script path outside cwd)
      if (msg.extraFiles && typeof msg.extraFiles === 'object') {
        for (const [absPath, raw] of Object.entries(msg.extraFiles)) {
          const slash = absPath.lastIndexOf('/');
          if (slash > 0) FS.mkdirTree(absPath.slice(0, slash));
          FS.writeFile(absPath, raw instanceof Uint8Array ? raw : new Uint8Array(raw));
        }
      }

      const beforeSnap = snapshotTree(FS, cwd);

      const outChunks = [];
      const errChunks = [];
      pyodide.setStdout({ batched: (s) => outChunks.push(s + '\n') });
      pyodide.setStderr({ batched: (s) => errChunks.push(s + '\n') });

      // Pass run parameters cleanly into Python globals
      pyodide.globals.set('_kw_mode', msg.mode || 'script'); // 'code' | 'module' | 'script'
      pyodide.globals.set('_kw_target', msg.target || '');
      pyodide.globals.set('_kw_argv', pyodide.toPy(msg.pyArgv || []));
      pyodide.globals.set('_kw_cwd', cwd);
      pyodide.globals.set('_kw_stdin', msg.stdinText || '');
      pyodide.globals.set('_kw_env', pyodide.toPy(msg.env || {}));
      pyodide.globals.set('_kw_extra_paths', pyodide.toPy(msg.extraPaths || []));
      pyodide.globals.set('_kw_base_mods', pyodide.toPy([...baseModules]));

      const pyResult = pyodide.runPython(`
import sys, os, io, runpy, traceback, importlib

_prev_argv = sys.argv[:]
_prev_path = sys.path[:]
_prev_stdin = sys.stdin
_prev_stdout = sys.stdout
_prev_stderr = sys.stderr
_prev_env = dict(os.environ)

_out_buf = io.StringIO()
_err_buf = io.StringIO()
_exit_code = 0
_fallback_reason = ""

try:
    os.chdir(_kw_cwd)
    for _k, _v in _kw_env.items():
        if _k not in ("PYTHONHOME", "PATH"):
            os.environ[_k] = str(_v)
    sys.argv = list(_kw_argv)
    sys.stdin = io.StringIO(_kw_stdin)
    sys.stdout = _out_buf
    sys.stderr = _err_buf

    # Fresh sys.path matching real CPython CLI behavior
    _new_path = []
    if _kw_mode == "script" and _kw_target:
        _script_dir = os.path.dirname(os.path.abspath(_kw_target))
        if _script_dir:
            _new_path.append(_script_dir)
    else:
        _new_path.append(_kw_cwd)
    for _ep in _kw_extra_paths:
        if _ep and _ep not in _new_path:
            _new_path.append(_ep)
    for _p in _prev_path:
        if _p not in _new_path and not _p.startswith(_kw_cwd):
            _new_path.append(_p)
    sys.path = _new_path

    # Evict previously loaded user modules so edits on disk always take effect!
    _base = set(_kw_base_mods)
    for _mname in list(sys.modules.keys()):
        if _mname not in _base and _mname != "__main__":
            del sys.modules[_mname]
    importlib.invalidate_caches()

    if _kw_mode == "code":
        _ns = {"__name__": "__main__", "__builtins__": __builtins__}
        exec(compile(_kw_target, "<string>", "exec"), _ns)
    elif _kw_mode == "module":
        runpy.run_module(_kw_target, run_name="__main__", alter_sys=True)
    elif _kw_mode == "script":
        runpy.run_path(_kw_target, run_name="__main__")
except SystemExit as _se:
    if _se.code is None:
        _exit_code = 0
    elif isinstance(_se.code, int):
        _exit_code = _se.code
    else:
        _err_buf.write(str(_se.code) + "\\n")
        _exit_code = 1
except (ModuleNotFoundError, ImportError) as _ie:
    _msg = str(_ie)
    # Missing native C extension or Linux-only module -> trigger clean Tier-2 fallback to Linux python3
    _fallback_reason = f"ImportError: {_msg}"
    _exit_code = 1
    traceback.print_exc(file=_err_buf)
except (NotImplementedError, PermissionError) as _ne:
    _fallback_reason = f"{type(_ne).__name__}: {_ne}"
    _exit_code = 1
    traceback.print_exc(file=_err_buf)
except FileNotFoundError as _fnf:
    _fn = getattr(_fnf, "filename", "") or ""
    # If script tried to read an absolute Linux path outside cwd (e.g. /etc/... or /mnt/vault/...), fall back!
    if isinstance(_fn, str) and _fn.startswith("/") and not _fn.startswith(_kw_cwd):
        _fallback_reason = f"External Linux path: {_fn}"
    _exit_code = 1
    traceback.print_exc(file=_err_buf)
except OSError as _oe:
    if getattr(_oe, "errno", None) in (38, 52, 88, 95, 97, 101): # ENOSYS / EOPNOTSUPP / EAFNOSUPPORT / ENETUNREACH
        _fallback_reason = f"Wasm OS unsupported syscall: {_oe}"
    _exit_code = 1
    traceback.print_exc(file=_err_buf)
except BaseException:
    _exit_code = 1
    traceback.print_exc(file=_err_buf)
finally:
    sys.argv = _prev_argv
    sys.path = _prev_path
    sys.stdin = _prev_stdin
    sys.stdout = _prev_stdout
    sys.stderr = _prev_stderr
    os.environ.clear()
    os.environ.update(_prev_env)

(_exit_code, _out_buf.getvalue(), _err_buf.getvalue(), _fallback_reason)
`).toJs();

      const [exitCode, stdoutStr, stderrStr, fallbackReason] = pyResult;

      // Detect any files created, modified, or deleted in MEMFS cwd so real Linux stays 100% in sync!
      const modifiedFiles = {};
      const deletedFiles = [];
      let anyFsChange = false;
      if (!fallbackReason) {
        const afterSnap = snapshotTree(FS, cwd);
        for (const [rel, meta] of afterSnap) {
          const prev = beforeSnap.get(rel);
          if (!prev || prev.size !== meta.size || prev.mtime !== meta.mtime) {
            modifiedFiles[rel] = FS.readFile(`${cwd}/${rel}`);
            anyFsChange = true;
          }
        }
        for (const rel of beforeSnap.keys()) {
          if (!afterSnap.has(rel)) {
            deletedFiles.push(rel);
            anyFsChange = true;
          }
        }
        if (anyFsChange) syncedCwdSigs.delete(cwd);
      }

      self.postMessage({
        id,
        ok: true,
        exitCode: Number(exitCode || 0),
        stdout: (outChunks.join('') + (stdoutStr || '')),
        stderr: (errChunks.join('') + (stderrStr || '')),
        fallbackReason: fallbackReason || '',
        modifiedFiles,
        deletedFiles,
        elapsedMs: Math.round(performance.now() - t0),
      });
      return;
    }

    self.postMessage({ id, ok: false, error: `Unknown command: ${cmd}` });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.stack || err) });
  }
};
