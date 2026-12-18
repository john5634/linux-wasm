// Dedicated Web Worker managing the browser's OPFS File Vault (under /filevault).
// Uses FileSystemSyncAccessHandle for:
//   - Constant-RAM streaming uploads (16 MiB slices, works for 10 GB+ files)
//   - In-place random reads/writes from Linux 9P2000.L (/mnt/vault) with NO 2x .crswap copy
//   - 64-bit byte offsets/sizes (JS safe integer up to 8 PB; >4 GiB supported)
//   - Ref-counted exclusive handles so reads, writes, downloads, and deletes never collide
//   - Immediate handle close on release/delete so Chromium reclaims OPFS quota promptly

const VAULT_ROOT_NAME = "filevault";
const SNAP_ROOT_NAME = "kwsnap";
const UPLOAD_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MiB per slice (keeps RAM flat for 10 GB+ files)
const MAX_IDLE_HANDLES = 24;
const QUOTA_HEADROOM_BYTES = 128 * 1024 * 1024; // 128 MiB safety buffer
const USER_UID = 1000;
const USER_GID = 1000;

let rootPromise = null;
function getVaultRoot() {
  if (!rootPromise) {
    rootPromise = (async () => {
      const root = await navigator.storage.getDirectory();
      return root.getDirectoryHandle(VAULT_ROOT_NAME, { create: true });
    })();
  }
  return rootPromise;
}

let snapRootPromise = null;
function getSnapRoot() {
  if (!snapRootPromise) {
    snapRootPromise = (async () => {
      const root = await navigator.storage.getDirectory();
      return root.getDirectoryHandle(SNAP_ROOT_NAME, { create: true });
    })();
  }
  return snapRootPromise;
}

function assertSnapId(id) {
  const s = String(id || "").trim();
  if (!/^[a-z0-9_-]{1,64}$/i.test(s)) throw makeErrno("EINVAL", `Invalid snapshot id: ${id}`);
  return s;
}

// Active & cached SyncAccessHandles keyed by normalized path ("/a/b.bin").
// { sah, fh, refs, mtimeMs, size, lastUsed, lockedByUpload }
const handles = new Map();
// Open 9p fd table: fd -> path
const fds = new Map();
const pendingAcquires = new Map(); // path -> Promise<void> (serializes concurrent opens on same path)
let nextFd = 1;
const cancelledJobs = new Set();

function makeErrno(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function mapDomError(e, fallback = "EIO") {
  if (e && typeof e.code === "string" && e.code.startsWith("E")) return e;
  const name = e?.name || "";
  if (name === "NotFoundError") return makeErrno("ENOENT", e.message);
  if (name === "TypeMismatchError") return makeErrno("ENOTDIR", e.message);
  if (name === "NoModificationAllowedError") return makeErrno("EBUSY", e.message);
  if (name === "InvalidModificationError") return makeErrno("ENOTEMPTY", e.message);
  if (name === "QuotaExceededError") return makeErrno("ENOSPC", e.message);
  if (name === "NotAllowedError" || name === "SecurityError") return makeErrno("EACCES", e.message);
  if (name === "InvalidStateError") return makeErrno("EBADF", e.message);
  return makeErrno(fallback, e?.message || String(e));
}

function normPath(p) {
  const parts = String(p || "/").replaceAll("\\", "/").split("/").filter((s) => s && s !== ".");
  for (const s of parts) {
    if (s === "..") throw makeErrno("EINVAL", "invalid path segment '..'");
  }
  return "/" + parts.join("/");
}

function splitParent(p) {
  const n = normPath(p);
  if (n === "/") return { parent: "/", name: "" };
  const idx = n.lastIndexOf("/");
  return { parent: idx === 0 ? "/" : n.slice(0, idx), name: n.slice(idx + 1) };
}

async function getDir(p, create = false) {
  const n = normPath(p);
  let dir = await getVaultRoot();
  if (n === "/") return dir;
  for (const seg of n.slice(1).split("/")) {
    try {
      dir = await dir.getDirectoryHandle(seg, { create });
    } catch (e) {
      throw mapDomError(e);
    }
  }
  return dir;
}

async function resolveEntry(p) {
  const n = normPath(p);
  if (n === "/") return { kind: "dir", handle: await getVaultRoot(), path: "/" };
  const { parent, name } = splitParent(n);
  const dir = await getDir(parent, false);
  try {
    const fh = await dir.getFileHandle(name, { create: false });
    return { kind: "file", handle: fh, path: n };
  } catch (e) {
    if (e?.name !== "NotFoundError" && e?.name !== "TypeMismatchError") throw mapDomError(e);
  }
  try {
    const dh = await dir.getDirectoryHandle(name, { create: false });
    return { kind: "dir", handle: dh, path: n };
  } catch (e) {
    if (e?.name === "TypeMismatchError") throw makeErrno("ENOTDIR", n);
    throw makeErrno("ENOENT", n);
  }
}

function evictIdleHandles(keep = MAX_IDLE_HANDLES) {
  const idle = [];
  for (const [p, entry] of handles) {
    if (entry.refs === 0 && !entry.lockedByUpload) idle.push([p, entry]);
  }
  if (idle.length <= keep) return;
  idle.sort((a, b) => a[1].lastUsed - b[1].lastUsed);
  const drop = idle.length - keep;
  for (let i = 0; i < drop; i++) {
    const [p, entry] = idle[i];
    handles.delete(p);
    try { entry.sah.flush(); } catch {}
    try { entry.sah.close(); } catch {}
  }
}

function closeHandleIfIdle(p) {
  const n = normPath(p);
  const entry = handles.get(n);
  if (!entry) return true;
  if (entry.refs > 0 || entry.lockedByUpload) return false;
  handles.delete(n);
  try { entry.sah.flush(); } catch {}
  try { entry.sah.close(); } catch {}
  return true;
}

function closeIdleUnderPrefix(prefix) {
  const n = normPath(prefix);
  const slash = n === "/" ? "/" : n + "/";
  for (const [p, entry] of Array.from(handles.entries())) {
    if (p === n || p.startsWith(slash)) {
      if (entry.refs > 0 || entry.lockedByUpload) return false;
      handles.delete(p);
      try { entry.sah.flush(); } catch {}
      try { entry.sah.close(); } catch {}
    }
  }
  return true;
}

async function acquireHandle(p, opts = {}) {
  const n = normPath(p);
  while (pendingAcquires.has(n)) {
    try { await pendingAcquires.get(n); } catch {}
  }
  let releaseLock;
  const lock = new Promise((r) => { releaseLock = r; });
  pendingAcquires.set(n, lock);
  try {
    return await acquireHandleInner(n, opts);
  } finally {
    if (pendingAcquires.get(n) === lock) pendingAcquires.delete(n);
    releaseLock();
  }
}

async function acquireHandleInner(n, { create = false, exclusive = false, forUpload = false } = {}) {
  const existing = handles.get(n);
  if (existing) {
    if (exclusive) throw makeErrno("EEXIST", n);
    if (forUpload && (existing.refs > 0 || existing.lockedByUpload)) {
      throw makeErrno("EBUSY", `${n} is currently in use`);
    }
    if (forUpload) existing.lockedByUpload = true;
    else existing.refs++;
    existing.lastUsed = Date.now();
    return existing;
  }

  const { parent, name } = splitParent(n);
  if (!name) throw makeErrno("EISDIR", "/");
  const dir = await getDir(parent, false);

  if (exclusive) {
    try {
      await resolveEntry(n);
      throw makeErrno("EEXIST", n);
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }
  }

  let fh;
  try {
    fh = await dir.getFileHandle(name, { create });
  } catch (e) {
    if (e?.name === "TypeMismatchError") throw makeErrno("EISDIR", n);
    throw mapDomError(e);
  }

  let mtimeMs = Date.now();
  try {
    const f = await fh.getFile();
    if (f.lastModified) mtimeMs = f.lastModified;
  } catch {
    // Fallback to current timestamp
  }

  evictIdleHandles(MAX_IDLE_HANDLES - 1);
  let sah;
  try {
    sah = await fh.createSyncAccessHandle();
  } catch (e) {
    throw mapDomError(e);
  }

  const entry = {
    sah,
    fh,
    refs: forUpload ? 0 : 1,
    lockedByUpload: forUpload,
    mtimeMs,
    size: sah.getSize(),
    dirty: false,
    lastUsed: Date.now(),
  };
  handles.set(n, entry);
  return entry;
}

function releaseHandle(p, { closeNow = false, fromUpload = false } = {}) {
  const n = normPath(p);
  const entry = handles.get(n);
  if (!entry) return;
  if (fromUpload) entry.lockedByUpload = false;
  else if (entry.refs > 0) entry.refs--;
  entry.lastUsed = Date.now();
  if (entry.refs === 0 && !entry.lockedByUpload) {
    if (entry.dirty) {
      try { entry.sah.flush(); } catch {}
      entry.dirty = false;
    }
    if (closeNow) {
      handles.delete(n);
      try { entry.sah.close(); } catch {}
    } else {
      evictIdleHandles();
    }
  }
}

async function fileAttrFromEntry(n, fh) {
  const open = handles.get(n);
  if (open) {
    return {
      type: "file",
      mode: 0o644,
      uid: USER_UID,
      gid: USER_GID,
      size: open.size,
      mtimeMs: open.mtimeMs,
      atimeMs: open.mtimeMs,
      ctimeMs: open.mtimeMs,
    };
  }
  try {
    const f = await fh.getFile();
    const mtime = f.lastModified || Date.now();
    return {
      type: "file",
      mode: 0o644,
      uid: USER_UID,
      gid: USER_GID,
      size: f.size,
      mtimeMs: mtime,
      atimeMs: mtime,
      ctimeMs: mtime,
    };
  } catch (e) {
    throw mapDomError(e);
  }
}

function dirAttr(mtimeMs = Date.now()) {
  return {
    type: "dir",
    mode: 0o755,
    uid: USER_UID,
    gid: USER_GID,
    size: 4096,
    nlink: 2,
    mtimeMs,
    atimeMs: mtimeMs,
    ctimeMs: mtimeMs,
  };
}

let cachedEstimate = { usage: 0, quota: 0, at: 0 };
async function getEstimate(force = false) {
  const now = Date.now();
  if (!force && now - cachedEstimate.at < 2000 && cachedEstimate.quota > 0) {
    return cachedEstimate;
  }
  const est = await navigator.storage.estimate();
  cachedEstimate = { usage: est.usage || 0, quota: est.quota || 0, at: now };
  return cachedEstimate;
}

async function sumVaultSize(dirHandle, prefix = "") {
  let bytes = 0;
  let files = 0;
  for await (const [name, h] of dirHandle.entries()) {
    const p = prefix + "/" + name;
    if (h.kind === "directory") {
      const sub = await sumVaultSize(h, p);
      bytes += sub.bytes;
      files += sub.files;
    } else {
      files++;
      const open = handles.get(p);
      if (open) {
        bytes += open.size;
      } else {
        try {
          bytes += (await h.getFile()).size;
        } catch {}
      }
    }
  }
  return { bytes, files };
}

// --- RPC Operations ---
const ops = {
  async init() {
    await getVaultRoot();
    const est = await getEstimate(true);
    let persisted = false;
    try { persisted = await navigator.storage.persisted(); } catch {}
    return { usage: est.usage, quota: est.quota, persisted };
  },

  async stats() {
    const root = await getVaultRoot();
    const [est, vault] = await Promise.all([getEstimate(true), sumVaultSize(root, "")]);
    let persisted = false;
    try { persisted = await navigator.storage.persisted(); } catch {}
    let activeFds = 0;
    for (const e of handles.values()) activeFds += e.refs;
    return {
      usage: est.usage,
      quota: est.quota,
      available: Math.max(0, est.quota - est.usage),
      vaultBytes: vault.bytes,
      vaultFiles: vault.files,
      persisted,
      openHandles: handles.size,
      activeFds,
    };
  },

  async getattr({ path }) {
    const n = normPath(path);
    const open = handles.get(n);
    if (open) {
      return {
        type: "file",
        mode: 0o644,
        uid: USER_UID,
        gid: USER_GID,
        size: open.size,
        mtimeMs: open.mtimeMs,
        atimeMs: open.mtimeMs,
        ctimeMs: open.mtimeMs,
      };
    }
    const ent = await resolveEntry(n);
    if (ent.kind === "dir") return dirAttr();
    return fileAttrFromEntry(n, ent.handle);
  },

  async readdir({ path }) {
    const dir = await getDir(path, false);
    const out = [];
    for await (const [name, h] of dir.entries()) {
      out.push({ name, type: h.kind === "directory" ? "dir" : "file" });
    }
    return out;
  },

  async listDetailed({ path }) {
    const n = normPath(path);
    const dir = await getDir(n, false);
    const out = [];
    for await (const [name, h] of dir.entries()) {
      const full = n === "/" ? "/" + name : n + "/" + name;
      if (h.kind === "directory") {
        out.push({ name, path: full, type: "dir", size: 0, mtimeMs: 0, inUse: false });
      } else {
        const open = handles.get(full);
        if (open) {
          out.push({
            name,
            path: full,
            type: "file",
            size: open.size,
            mtimeMs: open.mtimeMs,
            inUse: open.refs > 0 || open.lockedByUpload,
          });
        } else {
          let size = 0;
          let mtimeMs = 0;
          try {
            const f = await h.getFile();
            size = f.size;
            mtimeMs = f.lastModified || 0;
          } catch {}
          out.push({ name, path: full, type: "file", size, mtimeMs, inUse: false });
        }
      }
    }
    out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
    return out;
  },

  async open({ path, flags }) {
    const n = normPath(path);
    const entry = await acquireHandle(n, { create: false });
    if (flags?.truncate) {
      entry.sah.truncate(0);
      entry.size = 0;
      entry.mtimeMs = Date.now();
      entry.dirty = true;
    }
    const fd = nextFd++;
    fds.set(fd, n);
    return { fd, size: entry.size, mtimeMs: entry.mtimeMs };
  },

  async create({ path }) {
    const n = normPath(path);
    const entry = await acquireHandle(n, { create: true, exclusive: true });
    entry.mtimeMs = Date.now();
    entry.dirty = true;
    const fd = nextFd++;
    fds.set(fd, n);
    return { fd, size: entry.size, mtimeMs: entry.mtimeMs };
  },

  read({ fd, offset, length }) {
    const p = fds.get(fd);
    const entry = p ? handles.get(p) : null;
    if (!entry) throw makeErrno("EBADF");
    entry.lastUsed = Date.now();
    const len = Math.max(0, Math.min(length, 2 * 1024 * 1024));
    const buf = new Uint8Array(len);
    const n = entry.sah.read(buf, { at: offset });
    const slice = n === len ? buf : buf.slice(0, n);
    return { __transfer: [slice.buffer], data: slice };
  },

  write({ fd, offset, data }) {
    const p = fds.get(fd);
    const entry = p ? handles.get(p) : null;
    if (!entry) throw makeErrno("EBADF");
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    let written;
    try {
      written = entry.sah.write(bytes, { at: offset });
    } catch (e) {
      throw mapDomError(e);
    }
    if (offset + written > entry.size) entry.size = offset + written;
    entry.mtimeMs = Date.now();
    entry.dirty = true;
    entry.lastUsed = entry.mtimeMs;
    return written;
  },

  fgetattr({ fd }) {
    const p = fds.get(fd);
    const entry = p ? handles.get(p) : null;
    if (!entry) throw makeErrno("EBADF");
    return {
      type: "file",
      mode: 0o644,
      uid: USER_UID,
      gid: USER_GID,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      atimeMs: entry.mtimeMs,
      ctimeMs: entry.mtimeMs,
    };
  },

  fsetattr({ fd, attr }) {
    const p = fds.get(fd);
    const entry = p ? handles.get(p) : null;
    if (!entry) throw makeErrno("EBADF");
    if (attr?.size !== undefined) {
      try {
        entry.sah.truncate(attr.size);
      } catch (e) {
        throw mapDomError(e);
      }
      entry.size = attr.size;
      entry.dirty = true;
    }
    if (attr?.mtimeMs !== undefined) entry.mtimeMs = attr.mtimeMs;
    else entry.mtimeMs = Date.now();
  },

  async setattr({ path, attr }) {
    const n = normPath(path);
    if (attr?.size !== undefined) {
      const entry = await acquireHandle(n, { create: false });
      const shrunk = attr.size < entry.size;
      try {
        entry.sah.truncate(attr.size);
        entry.size = attr.size;
        entry.mtimeMs = attr.mtimeMs ?? Date.now();
        entry.dirty = true;
      } catch (e) {
        throw mapDomError(e);
      } finally {
        // Close immediately on shrink when idle so Chromium reclaims OPFS quota
        releaseHandle(n, { closeNow: shrunk });
      }
      return;
    }
    // Check target exists; ignore mode/uid/gid/times gracefully (OPFS has no POSIX metadata)
    if (!handles.has(n)) await resolveEntry(n);
    const open = handles.get(n);
    if (open && attr?.mtimeMs !== undefined) open.mtimeMs = attr.mtimeMs;
  },

  fsync({ fd }) {
    const p = fds.get(fd);
    const entry = p ? handles.get(p) : null;
    if (!entry) throw makeErrno("EBADF");
    entry.sah.flush();
    entry.dirty = false;
  },

  close({ fd }) {
    const p = fds.get(fd);
    if (!p) return;
    fds.delete(fd);
    releaseHandle(p, { closeNow: false });
  },

  closeAllFds() {
    for (const [fd, p] of fds) {
      releaseHandle(p, { closeNow: true });
      fds.delete(fd);
    }
    evictIdleHandles(0);
  },

  async mkdir({ path }) {
    const n = normPath(path);
    if (n === "/") throw makeErrno("EEXIST", "/");
    const { parent, name } = splitParent(n);
    const dir = await getDir(parent, false);
    try {
      await resolveEntry(n);
      throw makeErrno("EEXIST", n);
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }
    try {
      await dir.getDirectoryHandle(name, { create: true });
    } catch (e) {
      throw mapDomError(e);
    }
  },

  async remove({ path, dir: isDir, recursive = false }) {
    const n = normPath(path);
    if (n === "/") throw makeErrno("EBUSY", "/");
    if (!closeIdleUnderPrefix(n)) {
      throw makeErrno("EBUSY", "File is currently open in the VM");
    }
    const { parent, name } = splitParent(n);
    const parentDir = await getDir(parent, false);
    if (!recursive) {
      const ent = await resolveEntry(n);
      if (isDir && ent.kind !== "dir") throw makeErrno("ENOTDIR", n);
      if (!isDir && ent.kind === "dir") throw makeErrno("EISDIR", n);
      if (ent.kind === "dir") {
        for await (const _ of ent.handle.keys()) {
          throw makeErrno("ENOTEMPTY", n);
        }
      }
    }
    try {
      await parentDir.removeEntry(name, { recursive });
    } catch (e) {
      throw mapDomError(e);
    }
    cachedEstimate.at = 0;
  },

  async rename({ from, to }) {
    const src = normPath(from);
    const dst = normPath(to);
    if (src === dst) return;
    if (src === "/" || dst === "/") throw makeErrno("EBUSY");
    if (!closeIdleUnderPrefix(dst)) throw makeErrno("EBUSY", dst);

    const srcOpen = handles.get(src);
    const wasRefs = srcOpen ? srcOpen.refs : 0;
    const wasMtime = srcOpen ? srcOpen.mtimeMs : Date.now();
    if (srcOpen) {
      if (srcOpen.lockedByUpload) throw makeErrno("EBUSY", src);
      handles.delete(src);
      try { srcOpen.sah.flush(); } catch {}
      try { srcOpen.sah.close(); } catch {}
    }

    const srcEnt = await resolveEntry(src);
    const { parent: dstParentPath, name: dstName } = splitParent(dst);
    const dstParent = await getDir(dstParentPath, false);

    // If destination exists as a file, remove first for uniform POSIX overwrite
    try {
      const dstEnt = await resolveEntry(dst);
      if (dstEnt.kind === "dir" && srcEnt.kind === "file") throw makeErrno("EISDIR", dst);
      if (dstEnt.kind === "file" && srcEnt.kind === "dir") throw makeErrno("ENOTDIR", dst);
      if (dstEnt.kind === "dir") {
        for await (const _ of dstEnt.handle.keys()) throw makeErrno("ENOTEMPTY", dst);
      }
      await dstParent.removeEntry(dstName);
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }

    if (typeof srcEnt.handle.move === "function") {
      try {
        await srcEnt.handle.move(dstParent, dstName);
      } catch (e) {
        throw mapDomError(e);
      }
    } else if (srcEnt.kind === "file") {
      // Fallback stream copy + unlink when .move() is absent
      const file = await srcEnt.handle.getFile();
      const newFh = await dstParent.getFileHandle(dstName, { create: true });
      const sah = await newFh.createSyncAccessHandle();
      try {
        for (let off = 0; off < file.size; off += UPLOAD_CHUNK_BYTES) {
          const buf = new Uint8Array(await file.slice(off, off + UPLOAD_CHUNK_BYTES).arrayBuffer());
          sah.write(buf, { at: off });
        }
        sah.flush();
      } finally {
        sah.close();
      }
      const { parent: srcParentPath, name: srcName } = splitParent(src);
      await (await getDir(srcParentPath, false)).removeEntry(srcName);
    } else {
      throw makeErrno("EOPNOTSUPP", "Directory rename not supported by this browser");
    }

    // Re-open SyncAccessHandle if the guest still held fds open on src
    if (wasRefs > 0) {
      const newFh = await dstParent.getFileHandle(dstName, { create: false });
      const sah = await newFh.createSyncAccessHandle();
      handles.set(dst, {
        sah,
        fh: newFh,
        refs: wasRefs,
        lockedByUpload: false,
        mtimeMs: wasMtime,
        size: sah.getSize(),
        dirty: false,
        lastUsed: Date.now(),
      });
      for (const [fd, fp] of fds) {
        if (fp === src) fds.set(fd, dst);
      }
    }
  },

  async statfs() {
    const est = await getEstimate(false);
    const bsize = 4096;
    const total = Math.max(est.quota, 64 * 1024 * 1024);
    const free = Math.max(0, total - est.usage);
    return {
      bsize,
      blocks: Math.floor(total / bsize),
      bfree: Math.floor(free / bsize),
      bavail: Math.floor(free / bsize),
      namelen: 255,
    };
  },

  releaseForDownload({ path }) {
    const ok = closeHandleIfIdle(path);
    if (!ok) throw makeErrno("EBUSY", "File is currently open in the running VM. Close it first.");
    return true;
  },

  async clearVault() {
    if (!closeIdleUnderPrefix("/")) {
      throw makeErrno("EBUSY", "Cannot clear vault while files are open in the VM (power off first).");
    }
    const root = await getVaultRoot();
    for await (const name of root.keys()) {
      await root.removeEntry(name, { recursive: true });
    }
    cachedEstimate.at = 0;
  },

  cancelUpload({ jobId }) {
    cancelledJobs.add(jobId);
  },

  async uploadBatch({ jobId, baseDir, items }) {
    // items: Array<{ relPath: string, file: File }>
    // Note: File objects are structured-cloned as lightweight handles (no bytes loaded into RAM).
    const base = normPath(baseDir || "/");
    const totalBytes = items.reduce((acc, it) => acc + (it.file?.size || 0), 0);
    const est = await getEstimate(true);
    let available = Math.max(0, est.quota - est.usage);
    if (totalBytes > Math.max(0, available - QUOTA_HEADROOM_BYTES) && items.length <= 500) {
      // Credit sizes of existing files that will be overwritten
      let reclaimable = 0;
      for (const { relPath, file } of items) {
        const cleanRel = String(relPath || file.name).replaceAll("\\", "/").replace(/^\/+/, "");
        const tp = normPath(base === "/" ? "/" + cleanRel : base + "/" + cleanRel);
        try {
          const ent = await resolveEntry(tp);
          if (ent.kind === "file") {
            const open = handles.get(tp);
            reclaimable += open ? open.size : (await ent.handle.getFile()).size;
          }
        } catch {}
      }
      available += reclaimable;
    }
    if (totalBytes > Math.max(0, available - QUOTA_HEADROOM_BYTES)) {
      const needGiB = (totalBytes / 1024 ** 3).toFixed(2);
      const availGiB = (available / 1024 ** 3).toFixed(2);
      throw makeErrno(
        "ENOSPC",
        `Not enough browser OPFS storage: need ${needGiB} GiB, only ${availGiB} GiB available (check disk space or exit Private/Incognito mode).`,
      );
    }

    const startedAt = performance.now();
    let bytesDone = 0;
    let lastReport = 0;

    const emitProgress = (currentFile, fileIndex, force = false) => {
      const now = performance.now();
      if (!force && now - lastReport < 120) return;
      lastReport = now;
      const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
      const speedBps = bytesDone / elapsedSec;
      const etaSec = speedBps > 0 ? Math.max(0, (totalBytes - bytesDone) / speedBps) : 0;
      self.postMessage({
        event: "upload-progress",
        jobId,
        currentFile,
        fileIndex,
        fileCount: items.length,
        bytesDone,
        totalBytes,
        speedBps,
        etaSec,
      });
    };

    try {
      for (let i = 0; i < items.length; i++) {
        if (cancelledJobs.has(jobId)) {
          return { cancelled: true, bytesDone, filesDone: i };
        }
        const { relPath, file } = items[i];
        const cleanRel = String(relPath || file.name).replaceAll("\\", "/").replace(/^\/+/, "");
        const targetPath = normPath(base === "/" ? "/" + cleanRel : base + "/" + cleanRel);
        const { parent, name } = splitParent(targetPath);
        await getDir(parent, true);

        const entry = await acquireHandle(targetPath, { create: true, forUpload: true });
        let aborted = false;
        try {
          entry.sah.truncate(0);
          entry.size = 0;
          emitProgress(cleanRel, i + 1, true);

          for (let off = 0; off < file.size; off += UPLOAD_CHUNK_BYTES) {
            if (cancelledJobs.has(jobId)) {
              aborted = true;
              break;
            }
            const end = Math.min(file.size, off + UPLOAD_CHUNK_BYTES);
            const ab = await file.slice(off, end).arrayBuffer();
            const chunk = new Uint8Array(ab);
            let pos = 0;
            while (pos < chunk.byteLength) {
              const n = entry.sah.write(pos === 0 ? chunk : chunk.subarray(pos), { at: off + pos });
              if (n <= 0) throw makeErrno("EIO", "short write to OPFS");
              pos += n;
            }
            entry.size = end;
            bytesDone += chunk.byteLength;
            emitProgress(cleanRel, i + 1, false);
          }

          entry.mtimeMs = file.lastModified || Date.now();
          entry.dirty = true;
          if (!aborted) entry.sah.flush();
          entry.dirty = false;
        } catch (e) {
          aborted = true;
          throw mapDomError(e);
        } finally {
          // Close immediately after upload so handle count stays 0 and downloads work instantly
          releaseHandle(targetPath, { closeNow: true, fromUpload: true });
          if (aborted) {
            try {
              await (await getDir(parent, false)).removeEntry(name);
            } catch {}
          }
        }
        if (aborted) return { cancelled: true, bytesDone, filesDone: i };
      }

      cachedEstimate.at = 0;
      emitProgress("", items.length, true);
      const elapsedSec = (performance.now() - startedAt) / 1000;
      return { cancelled: false, bytesDone, filesDone: items.length, elapsedSec };
    } finally {
      cancelledJobs.delete(jobId);
    }
  },

  // --- VM Session Snapshots (stored in sibling OPFS /kwsnap, separate from /filevault) ---
  async snapList() {
    const dir = await getSnapRoot();
    const out = [];
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind !== "file" || !name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      if (!/^[a-z0-9_-]{1,64}$/i.test(id)) continue;
      try {
        const snapFh = await dir.getFileHandle(`${id}.snap`, { create: false });
        const snapFile = await snapFh.getFile();
        if (!snapFile.size) continue;
        const meta = JSON.parse(await (await handle.getFile()).text());
        out.push({ ...meta, id, sizeBytes: snapFile.size });
      } catch {
        // Ignore orphan metadata or incomplete snapshot
      }
    }
    out.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
    return out;
  },

  async snapSave({ id, meta, buffer }) {
    const sid = assertSnapId(id);
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const dir = await getSnapRoot();

    // Check OPFS quota (credit existing snapshot being replaced)
    const est = await getEstimate(true);
    let reclaimable = 0;
    try {
      const oldFh = await dir.getFileHandle(`${sid}.snap`, { create: false });
      reclaimable = (await oldFh.getFile()).size;
    } catch {}
    const available = Math.max(0, est.quota - est.usage) + reclaimable;
    if (bytes.byteLength > Math.max(0, available - QUOTA_HEADROOM_BYTES)) {
      throw makeErrno(
        "ENOSPC",
        `Not enough OPFS space for snapshot: need ${(bytes.byteLength / 1048576).toFixed(1)} MiB, ${(available / 1048576).toFixed(1)} MiB available.`,
      );
    }

    const tmpName = `${sid}.snap.tmp`;
    const finalName = `${sid}.snap`;
    const tmpFh = await dir.getFileHandle(tmpName, { create: true });
    const sah = await tmpFh.createSyncAccessHandle();
    try {
      sah.truncate(0);
      for (let off = 0; off < bytes.byteLength; off += UPLOAD_CHUNK_BYTES) {
        const end = Math.min(bytes.byteLength, off + UPLOAD_CHUNK_BYTES);
        const slice = bytes.subarray(off, end);
        let pos = 0;
        while (pos < slice.byteLength) {
          const n = sah.write(pos === 0 ? slice : slice.subarray(pos), { at: off + pos });
          if (n <= 0) throw makeErrno("EIO", "short write saving snapshot");
          pos += n;
        }
      }
      sah.flush();
    } catch (e) {
      try { sah.close(); } catch {}
      try { await dir.removeEntry(tmpName); } catch {}
      throw mapDomError(e);
    }
    sah.close();

    if (typeof tmpFh.move === "function") {
      try { await dir.removeEntry(finalName); } catch {}
      await tmpFh.move(dir, finalName);
    } else {
      // Fallback: write directly to finalName
      const dstFh = await dir.getFileHandle(finalName, { create: true });
      const dstSah = await dstFh.createSyncAccessHandle();
      try {
        dstSah.truncate(0);
        for (let off = 0; off < bytes.byteLength; off += UPLOAD_CHUNK_BYTES) {
          const slice = bytes.subarray(off, Math.min(bytes.byteLength, off + UPLOAD_CHUNK_BYTES));
          let pos = 0;
          while (pos < slice.byteLength) {
            const n = dstSah.write(pos === 0 ? slice : slice.subarray(pos), { at: off + pos });
            if (n <= 0) throw makeErrno("EIO", "short write saving snapshot");
            pos += n;
          }
        }
        dstSah.flush();
      } finally {
        dstSah.close();
      }
      try { await dir.removeEntry(tmpName); } catch {}
    }

    const metaBytes = new TextEncoder().encode(JSON.stringify({ ...meta, id: sid, sizeBytes: bytes.byteLength }));
    const metaFh = await dir.getFileHandle(`${sid}.json`, { create: true });
    const metaSah = await metaFh.createSyncAccessHandle();
    try {
      metaSah.truncate(0);
      let pos = 0;
      while (pos < metaBytes.byteLength) {
        const n = metaSah.write(pos === 0 ? metaBytes : metaBytes.subarray(pos), { at: pos });
        if (n <= 0) throw makeErrno("EIO", "short write saving snapshot metadata");
        pos += n;
      }
      metaSah.flush();
    } finally {
      metaSah.close();
    }
    cachedEstimate.at = 0;
    return { id: sid, sizeBytes: bytes.byteLength };
  },

  async snapLoad({ id }) {
    const sid = assertSnapId(id);
    const dir = await getSnapRoot();
    let metaFh;
    let snapFh;
    try {
      metaFh = await dir.getFileHandle(`${sid}.json`, { create: false });
      snapFh = await dir.getFileHandle(`${sid}.snap`, { create: false });
    } catch (e) {
      throw mapDomError(e);
    }
    const meta = JSON.parse(await (await metaFh.getFile()).text());
    const buffer = await (await snapFh.getFile()).arrayBuffer();
    return { __transfer: [buffer], data: { meta, buffer } };
  },

  async snapDelete({ id }) {
    const sid = assertSnapId(id);
    const dir = await getSnapRoot();
    for (const name of [`${sid}.snap`, `${sid}.snap.tmp`, `${sid}.json`]) {
      try { await dir.removeEntry(name); } catch {}
    }
    cachedEstimate.at = 0;
  },
};

self.addEventListener("message", async (ev) => {
  const { id, op, args } = ev.data || {};
  const fn = ops[op];
  if (!fn) {
    self.postMessage({ id, error: { code: "ENOSYS", message: `Unknown op: ${op}` } });
    return;
  }
  try {
    const res = await fn(args || {});
    if (res && typeof res === "object" && Array.isArray(res.__transfer)) {
      const transfer = res.__transfer;
      self.postMessage({ id, result: res.data }, transfer);
    } else {
      self.postMessage({ id, result: res });
    }
  } catch (e) {
    const err = mapDomError(e);
    self.postMessage({ id, error: { code: err.code || "EIO", message: err.message || String(e) } });
  }
});
