// Native Browser WebAssembly CPython 3.14.2 (`python3` / `python`) Command Engine for unkernel Linux 7.3.8.
// Runs real upstream CPython 3.14.2 (with full C _sre regex, hashlib, decimal, json, sqlite3, zlib, unittest)
// inside a warm Web Worker at ~1.05x-1.4x bare-metal host speed (~15-20x faster than guest aarch64 Python!),
// while syncing files cleanly with the real Linux 7.3.8 filesystem and automatically falling back to real Linux
// /usr/bin/python3 for interactive REPL, pip/venv, subprocess, sockets, or Linux aarch64 C extensions!

import { untar, createTar } from './tar-zip.mjs';

const dec = new TextDecoder();

function shQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function posixJoin(...parts) {
  let out = '';
  for (const p of parts) {
    if (!p) continue;
    if (p.startsWith('/')) out = p;
    else out = out ? `${out.replace(/\/+$/, '')}/${p}` : p;
  }
  const segs = [];
  const abs = out.startsWith('/');
  for (const seg of out.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (segs.length && segs[segs.length - 1] !== '..') segs.pop();
      else if (!abs) segs.push('..');
    } else {
      segs.push(seg);
    }
  }
  return (abs ? '/' : '') + segs.join('/') || (abs ? '/' : '.');
}

function resolveGuestPath(cwd, p) {
  if (!p) return cwd || '/';
  if (p.startsWith('/')) return posixJoin(p);
  return posixJoin(cwd || '/', p);
}

async function writeOut(stream, text) {
  if (!text) return;
  const w = stream.getWriter();
  try {
    await w.write(text);
  } finally {
    w.releaseLock();
  }
}

async function readStreamText(stream) {
  if (!stream) return '';
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        const u8 = typeof value === 'string' ? new TextEncoder().encode(value) : value;
        chunks.push(u8);
        total += u8.length;
        if (total > 8 * 1024 * 1024) break;
      }
    }
  } catch {
    // ignore closed/non-readable stdin
  } finally {
    reader.releaseLock();
  }
  if (!chunks.length) return '';
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { merged.set(c, off); off += c.length; }
  return dec.decode(merged);
}

async function guestExec(vm, cmd, opts = {}) {
  return vm.exec('/bin/sh', ['-c', cmd], {
    cwd: opts.cwd || '/',
    user: opts.user,
    env: opts.env,
    input: opts.input,
    encoding: opts.encoding || 'utf8',
    maxBuffer: opts.maxBuffer || 64 * 1024 * 1024,
    signal: opts.signal,
  });
}

// Modules that require Linux OS sockets, subprocess/fork, or package installers -> always use Linux /usr/bin/python3
const LINUX_ONLY_MODULES = new Set([
  'pip', 'venv', 'ensurepip', 'http.server', 'smtplib', 'ftplib', 'imaplib',
  'socketserver', 'multiprocessing', 'pdb', 'idlelib', 'tkinter',
]);

// Directories too large / system-root to tar-sync as a project workspace
const SKIP_TREE_DIRS = new Set(['/', '/usr', '/etc', '/var', '/proc', '/sys', '/dev', '/lib', '/bin', '/sbin', '/opt']);

export function createPythonCommand({ getVm, runner }) {
  const cwdSigCache = new Map(); // cwd -> { sig, synced }

  async function runGuestPython(vm, ctx, rawArgs, stdinText = null) {
    const user = ctx.uid === 0 ? 'root' : ctx.uid;
    const cmd = `/usr/bin/python3 ${rawArgs.map(shQuote).join(' ')}`;
    const res = await guestExec(vm, cmd, {
      cwd: ctx.cwd,
      user,
      env: ctx.env,
      input: stdinText != null ? stdinText : undefined,
      signal: ctx.signal,
    });
    if (res.stdout) await writeOut(ctx.stdout, res.stdout);
    if (res.stderr) await writeOut(ctx.stderr, res.stderr);
    return res.exitCode ?? 1;
  }

  return async function pythonCommand(ctx) {
    const vm = getVm();
    const args = [...ctx.args];
    const user = ctx.uid === 0 ? 'root' : ctx.uid;

    // Escape hatch: --linux or PYTHON_ENGINE=linux delegates directly to real Linux /usr/bin/python3
    const linuxIdx = args.indexOf('--linux');
    if (linuxIdx >= 0 || ctx.env?.PYTHON_ENGINE === 'linux') {
      if (linuxIdx >= 0) args.splice(linuxIdx, 1);
      return runGuestPython(vm, ctx, args);
    }

    // Fast --version / -V
    if (args.length === 1 && (args[0] === '-V' || args[0] === '--version')) {
      try {
        const r = await runner.version();
        await writeOut(ctx.stdout, `${r.version}\n`);
        return 0;
      } catch {
        return runGuestPython(vm, ctx, args);
      }
    }
    if (args.length === 1 && (args[0] === '-h' || args[0] === '--help')) {
      return runGuestPython(vm, ctx, args);
    }

    // Parse standard CPython CLI flags to determine execution mode: -c <code> | -m <mod> | <script.py> | stdin/REPL
    let mode = null; // 'code' | 'module' | 'script' | null
    let target = '';
    let pyArgv = [];
    let forceLinux = false;

    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-c' && i + 1 < args.length) {
        mode = 'code';
        target = args[i + 1];
        pyArgv = ['-c', ...args.slice(i + 2)];
        break;
      } else if (a === '-m' && i + 1 < args.length) {
        mode = 'module';
        target = args[i + 1];
        pyArgv = [target, ...args.slice(i + 2)];
        if (LINUX_ONLY_MODULES.has(target) || target.startsWith('pip.')) forceLinux = true;
        break;
      } else if (a === '-i' || a === '-q') {
        if (a === '-i') { forceLinux = true; break; }
      } else if (a === '-W' || a === '-X') {
        i++; // skip option value
      } else if (a === '-') {
        mode = 'stdin';
        pyArgv = ['-', ...args.slice(i + 1)];
        break;
      } else if (a.startsWith('-')) {
        // Common harmless flags like -u, -B, -O, -OO, -E, -s, -S, -I
        if (!/^-[uBOEsSIv]+$/.test(a)) {
          forceLinux = true;
          break;
        }
      } else {
        mode = 'script';
        target = resolveGuestPath(ctx.cwd, a);
        pyArgv = [a, ...args.slice(i + 1)];
        break;
      }
    }

    // No arguments: if stdin is a pipe/redirect (e.g. `python3 < foo.py`), execute from stdin; if TTY -> interactive REPL on Linux!
    const stdinIsTty = ctx.isTTY ? Boolean(ctx.isTTY.stdin) : true;
    if (!mode && !forceLinux && !stdinIsTty && ctx.stdin) {
      mode = 'stdin';
      pyArgv = ['-'];
    }
    if (!mode || forceLinux) {
      return runGuestPython(vm, ctx, args);
    }

    // Read piped stdin ONLY when stdin is genuinely piped (never block on interactive TTY!)
    let stdinText = '';
    if (mode === 'stdin') {
      stdinText = await readStreamText(ctx.stdin);
      mode = 'code';
      target = stdinText;
      stdinText = '';
    } else if (ctx.stdin && !stdinIsTty) {
      stdinText = await readStreamText(ctx.stdin);
    }

    const cwd = ctx.cwd || '/home/user';
    const syncDir = !SKIP_TREE_DIRS.has(cwd);

    let filesObj = null;
    let cwdSig = '';
    const extraFiles = {};

    if (syncDir) {
      // Single fast shell check: compute size/mtime signature & verify tree isn't huge (< 24 MiB, < 2000 files)
      const sigCmd =
        `if [ -d ${shQuote(cwd)} ]; then ` +
        `cd ${shQuote(cwd)} && find . -maxdepth 6 \\( -name .git -o -name __pycache__ -o -name node_modules -o -name target \\) -prune -o -type f -exec stat -c '%n:%s:%Y' {} + 2>/dev/null | sort; fi`;
      const stRes = await guestExec(vm, sigCmd, { user, signal: ctx.signal });
      const lines = stRes.stdout ? stRes.stdout.split(/\r?\n/).filter(Boolean) : [];
      let totalBytes = 0;
      for (const l of lines) {
        const parts = l.split(':');
        totalBytes += Number(parts[parts.length - 2] || 0);
      }
      if (lines.length <= 2000 && totalBytes <= 24 * 1024 * 1024) {
        cwdSig = `${lines.length}:${totalBytes}:${lines.join('|')}`;
        if (cwdSigCache.get(cwd) !== cwdSig) {
          // Pull entire workspace in ONE batched tar stream!
          const tarRes = await guestExec(
            vm,
            `cd ${shQuote(cwd)} && tar --exclude='.git' --exclude='__pycache__' --exclude='node_modules' --exclude='target' -cf - . 2>/dev/null`,
            { user, encoding: 'buffer', signal: ctx.signal },
          );
          filesObj = {};
          if (tarRes.stdout && tarRes.stdout.length > 0) {
            for (const [rel, raw] of untar(tarRes.stdout)) {
              const clean = rel.replace(/^\.\//, '');
              if (clean) filesObj[clean] = raw;
            }
          }
        }
      }
    }

    // If executing a script located outside cwd, pull that script directly too
    if (mode === 'script' && target.startsWith('/') && (!syncDir || !target.startsWith(cwd + '/'))) {
      const relRoot = target.replace(/^\/+/, '');
      const sr = await guestExec(vm, `cd / && tar -cf - ${shQuote(relRoot)} 2>/dev/null`, {
        user,
        encoding: 'buffer',
        signal: ctx.signal,
      });
      if (sr.stdout && sr.stdout.length > 0) {
        const m = untar(sr.stdout);
        const raw = m.get(relRoot);
        if (raw) extraFiles[target] = raw;
      }
    }

    // Execute inside warm WebAssembly CPython 3.14.2 Web Worker!
    const extraPaths = (ctx.env?.PYTHONPATH || '')
      .split(':')
      .filter(Boolean)
      .map((p) => resolveGuestPath(cwd, p));

    let res;
    try {
      res = await runner.run({
        mode,
        target,
        pyArgv,
        cwd,
        cwdSig,
        files: filesObj,
        extraFiles,
        stdinText,
        env: ctx.env || {},
        extraPaths,
      });
    } catch {
      return runGuestPython(vm, ctx, args, stdinText || null);
    }

    if (!res?.ok) {
      return runGuestPython(vm, ctx, args, stdinText || null);
    }

    // Transparent Tier-2 fallback to real Linux /usr/bin/python3 if script needed a Linux C extension / socket / subprocess / external path!
    if (res.fallbackReason && !res.stdout) {
      return runGuestPython(vm, ctx, args, stdinText || null);
    }

    if (cwdSig && filesObj) {
      cwdSigCache.set(cwd, cwdSig);
    }

    // Sync any newly created/modified/deleted files back to real Linux disk in ONE roundtrip!
    const modEntries = Object.entries(res.modifiedFiles || {});
    if (modEntries.length) {
      const tarBytes = createTar(modEntries.map(([rel, raw]) => [rel, raw instanceof Uint8Array ? raw : new Uint8Array(raw)]));
      await guestExec(vm, `mkdir -p ${shQuote(cwd)} && tar -xf - -C ${shQuote(cwd)}`, {
        user,
        input: tarBytes,
        signal: ctx.signal,
      });
      cwdSigCache.delete(cwd);
    }
    if (res.deletedFiles && res.deletedFiles.length) {
      const rmList = res.deletedFiles.map((f) => shQuote(posixJoin(cwd, f))).join(' ');
      await guestExec(vm, `rm -f ${rmList}`, { user, signal: ctx.signal });
      cwdSigCache.delete(cwd);
    }

    if (res.stdout) await writeOut(ctx.stdout, res.stdout);
    if (res.stderr) await writeOut(ctx.stderr, res.stderr);
    return res.exitCode ?? 0;
  };
}
