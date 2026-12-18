// Main-thread client for the OPFS File Vault worker + unkernel 9P2000.L Fs adapter.
// Mounts the persistent browser OPFS cache at /mnt/vault inside any running Linux VM.

import { FsError } from "/vendor/unkernel/web.mjs";

const VAULT_ROOT_NAME = "filevault";

export class OpfsVault {
  #worker;
  #nextId = 1;
  #pending = new Map();
  #progressListeners = new Map();
  #ready = null;

  constructor() {
    this.#worker = new Worker("/opfs-worker.mjs", { type: "module" });
    this.#worker.addEventListener("message", (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.event === "upload-progress") {
        this.#progressListeners.get(msg.jobId)?.(msg);
        return;
      }
      const p = this.#pending.get(msg.id);
      if (!p) return;
      this.#pending.delete(msg.id);
      if (msg.error) {
        const err = new FsError(msg.error.code || "EIO", msg.error.message || msg.error.code);
        p.reject(err);
      } else {
        p.resolve(msg.result);
      }
    });
    this.#worker.addEventListener("error", (ev) => {
      const err = new FsError("EIO", ev.message || "OPFS worker error");
      for (const p of this.#pending.values()) p.reject(err);
      this.#pending.clear();
    });
  }

  call(op, args, transfer) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      if (transfer?.length) this.#worker.postMessage({ id, op, args }, transfer);
      else this.#worker.postMessage({ id, op, args });
    });
  }

  init() {
    if (!this.#ready) this.#ready = this.call("init");
    return this.#ready;
  }

  stats() { return this.call("stats"); }
  list(path) { return this.call("listDetailed", { path }); }
  mkdir(path) { return this.call("mkdir", { path }); }
  remove(path, { dir = false, recursive = false } = {}) { return this.call("remove", { path, dir, recursive }); }
  clear() { return this.call("clearVault"); }
  closeAllFds() { return this.call("closeAllFds"); }

  listSnapshots() { return this.call("snapList"); }
  saveSnapshot(id, meta, bytes) {
    const u8 = bytes instanceof Uint8Array
      ? (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer
          ? bytes
          : bytes.slice())
      : new Uint8Array(bytes);
    return this.call("snapSave", { id, meta, buffer: u8.buffer }, [u8.buffer]);
  }
  loadSnapshot(id) { return this.call("snapLoad", { id }); }
  deleteSnapshot(id) { return this.call("snapDelete", { id }); }

  async uploadBatch(baseDir, items, onProgress, jobId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`) {
    if (onProgress) this.#progressListeners.set(jobId, onProgress);
    try {
      return {
        jobId,
        ...(await this.call("uploadBatch", { jobId, baseDir, items })),
      };
    } finally {
      this.#progressListeners.delete(jobId);
    }
  }

  cancelUpload(jobId) {
    if (jobId) this.call("cancelUpload", { jobId }).catch(() => {});
  }

  async download(filePath) {
    // Ensure no SyncAccessHandle is held open on this path before calling getFile()
    await this.call("releaseForDownload", { path: filePath });
    const parts = String(filePath).replace(/^\/+/, "").split("/").filter(Boolean);
    const name = parts.pop();
    let dir = await navigator.storage.getDirectory();
    dir = await dir.getDirectoryHandle(VAULT_ROOT_NAME);
    for (const seg of parts) dir = await dir.getDirectoryHandle(seg);
    const fh = await dir.getFileHandle(name);
    const file = await fh.getFile(); // Lazy disk-backed File reference (0 bytes read into RAM)
    const url = URL.createObjectURL(file);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  /** Build an unkernel 9P2000.L Fs adapter backed by this OPFS vault. */
  createFs() {
    const wrapFd = (fd) => ({
      read: (offset, length) => this.call("read", { fd, offset, length }),
      write: (offset, data) => {
        // Copy small view if sharing a larger backing buffer so we don't detach caller memory
        const copy = data.slice();
        return this.call("write", { fd, offset, data: copy }, [copy.buffer]);
      },
      getattr: () => this.call("fgetattr", { fd }),
      setattr: (attr) => this.call("fsetattr", { fd, attr }),
      fsync: () => this.call("fsync", { fd }),
      close: () => this.call("close", { fd }),
    });

    return {
      getattr: (path) => this.call("getattr", { path }),
      readdir: (path) => this.call("readdir", { path }),
      open: async (path, flags) => wrapFd((await this.call("open", { path, flags })).fd),
      create: async (path) => wrapFd((await this.call("create", { path })).fd),
      mkdir: (path) => this.call("mkdir", { path }),
      remove: (path, dir) => this.call("remove", { path, dir, recursive: false }),
      rename: (from, to) => this.call("rename", { from, to }),
      setattr: (path, attr) => this.call("setattr", { path, attr }),
      statfs: () => this.call("statfs"),
      close: () => this.call("closeAllFds"),
    };
  }
}

/** Recursively collect { relPath, file } from a drag-and-drop DataTransfer (files & folders). */
export async function collectDroppedItems(dataTransfer) {
  const out = [];
  const entries = [];
  if (dataTransfer.items?.length) {
    for (const item of dataTransfer.items) {
      if (item.kind !== "file") continue;
      const entry = item.webkitGetAsEntry?.();
      if (entry) entries.push(entry);
      else {
        const f = item.getAsFile?.();
        if (f) out.push({ relPath: f.name, file: f });
      }
    }
  } else if (dataTransfer.files?.length) {
    for (const f of dataTransfer.files) {
      out.push({ relPath: f.webkitRelativePath || f.name, file: f });
    }
  }

  const walk = async (entry, prefix) => {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ relPath: prefix ? `${prefix}/${entry.name}` : entry.name, file });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      while (true) {
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const child of batch) await walk(child, nextPrefix);
      }
    }
  };

  for (const e of entries) await walk(e, "");
  return out;
}
