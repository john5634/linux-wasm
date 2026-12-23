// Local server for Linux-in-Wasm (powered by unkernel):
// - Static files with COOP/COEP headers (required for SharedArrayBuffer SMP + OPFS)
// - HTTP Range requests for lazy-streaming multi-GB .erofs/.ext4 rootfs images
// - Built-in Wisp WebSocket proxy (/wisp/) for outbound internet (curl, apk, yum update)
// - Built-in TCP-to-WebSocket-to-vsock SSH bridge (127.0.0.1:2222 -> browser vm.connect(22)) for PuTTY

import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { logging as wispLog, server as wisp } from "@mercuryworkshop/wisp-js/server";
import { WebSocketServer } from "ws";

const ROOT = import.meta.dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const DISTROS_DIR = path.join(ROOT, "distros");
const UNKERNEL_DIR = path.join(ROOT, "node_modules", "unkernel", "dist");
const XTERM_DIR = path.join(ROOT, "node_modules", "@xterm", "xterm");
const XTERM_FIT_DIR = path.join(ROOT, "node_modules", "@xterm", "addon-fit");

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8080);
const SSH_HOST = process.env.SSH_HOST || "127.0.0.1";
const SSH_PORT = Number(process.env.SSH_PORT || 2222);
const ENGINE_MODE = (process.env.ENGINE_MODE || "fast").toLowerCase();

wispLog.set_level(wispLog.WARN);
wisp.options.allow_private_ips = process.env.ALLOW_PRIVATE_IPS === "1";
wisp.options.allow_loopback_ips = process.env.ALLOW_LOOPBACK_IPS === "1";
wisp.options.dns_result_order = "ipv4first";
// Allow arbitrary public outbound ports (HTTPS 443, HTTP 80, SSH 22, Git, etc.)

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".erofs": "application/octet-stream",
  ".ext4": "application/octet-stream",
  ".img": "application/octet-stream",
  ".snap": "application/octet-stream",
  ".ps1": "text/plain; charset=utf-8",
};

const DISTRO_CATALOG = {
  "alpine-java17.erofs": {
    id: "alpinejava17",
    name: "Alpine 3.24 + OpenJDK 17 + Maven + Python 3 (Java & Python Demos)",
    tag: "JDK 17 · Python 3 · Full Demos",
    desc: "64-bit aarch64 Alpine Linux with OpenJDK 17, Apache Maven 3.9.9, Python 3, pre-seeded ~/.m2 cache, 4,001-line Java 17 + 27 JUnit 5 demo (~/java17-demo), and 2,150-line complex regex Python 3 demo (~/python-demo).",
    defaultMemMiB: 1024,
    defaultCpus: 4,
    defaultGui: false,
    dataDiskGiB: 4,
    sshUser: "user",
    sshPass: "linux",
    pkgManager: "apk",
  },
  "alpine-java.erofs": {
    id: "alpinejava",
    name: "Alpine 3.24 + Java 21 + SSH",
    tag: "V1 · Fast & Minimal",
    desc: "Ultra-trimmed 64-bit aarch64 Linux with OpenJDK 21 (java/javac), OpenSSH server, curl, wget, and bash. Boots in under a second.",
    defaultMemMiB: 1024,
    defaultCpus: 4,
    defaultGui: false,
    dataDiskGiB: 4,
    sshUser: "user",
    sshPass: "linux",
    pkgManager: "apk",
  },
  "rocky9-desktop.erofs": {
    id: "rocky9",
    name: "Rocky Linux 9 + GNOME + Java 21 + VS Code",
    tag: "V2 · Full Enterprise",
    desc: "Full 64-bit aarch64 RHEL-compatible Rocky Linux 9 with RPM/yum/dnf update, OpenJDK 21, OpenSSH, GNOME desktop, and VS Code (GPU via WebGL2 virgl).",
    defaultMemMiB: 3072,
    defaultCpus: 4,
    defaultGui: true,
    dataDiskGiB: 8,
    swapMiB: 2048,
    sshUser: "user",
    sshPass: "linux",
    pkgManager: "yum / dnf",
  },
  "rocky9-cli.erofs": {
    id: "rocky9cli",
    name: "Rocky Linux 9 CLI + Java 21 + SSH",
    tag: "V2-Lite · Enterprise CLI",
    desc: "64-bit aarch64 Rocky Linux 9 with RPM/yum/dnf update, OpenJDK 21, OpenSSH, curl, wget, and git (no desktop).",
    defaultMemMiB: 1536,
    defaultCpus: 4,
    defaultGui: false,
    dataDiskGiB: 4,
    sshUser: "user",
    sshPass: "linux",
    pkgManager: "yum / dnf",
  },
};

function safeJoin(baseDir, relPath) {
  const decoded = decodeURIComponent(relPath.replaceAll("\\", "/"));
  const resolved = path.resolve(baseDir, "." + (decoded.startsWith("/") ? decoded : "/" + decoded));
  if (resolved !== baseDir && !resolved.startsWith(baseDir + path.sep)) return null;
  return resolved;
}

function setIsolationHeaders(res) {
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

async function serveFile(req, res, filePath, { immutable = false } = {}) {
  let st;
  try {
    st = await fsp.stat(filePath);
    if (st.isDirectory()) {
      filePath = path.join(filePath, "index.html");
      st = await fsp.stat(filePath);
    }
  } catch {
    setIsolationHeaders(res);
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME[ext] || "application/octet-stream";
  const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const lastModified = st.mtime.toUTCString();

  setIsolationHeaders(res);
  res.setHeader("Content-Type", contentType);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("ETag", etag);
  res.setHeader("Last-Modified", lastModified);
  res.setHeader("Cache-Control", immutable ? "public, max-age=3600" : "no-cache");

  const rangeHeader = req.headers.range;
  if (!rangeHeader) {
    const inm = req.headers["if-none-match"];
    if (inm) {
      const tags = inm.split(",").map((t) => t.trim().replace(/^W\//, ""));
      if (tags.includes("*") || tags.includes(etag)) {
        res.writeHead(304);
        res.end();
        return;
      }
    } else if (req.headers["if-modified-since"]) {
      const ims = Date.parse(req.headers["if-modified-since"]);
      if (Number.isFinite(ims) && Math.floor(st.mtimeMs / 1000) * 1000 <= ims) {
        res.writeHead(304);
        res.end();
        return;
      }
    }
  }

  if (req.method === "HEAD") {
    res.writeHead(200, { "Content-Length": st.size });
    res.end();
    return;
  }

  if (rangeHeader && rangeHeader.startsWith("bytes=")) {
    const ifRange = req.headers["if-range"];
    if (!ifRange || ifRange === etag || ifRange === lastModified) {
      const spec = rangeHeader.slice(6).split(",")[0].trim();
      const [startStr, endStr] = spec.split("-");
      let start = startStr === "" ? st.size - Number(endStr) : Number(startStr);
      let end = endStr === "" ? st.size - 1 : Number(endStr);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= st.size || end < start) {
        res.writeHead(416, { "Content-Range": `bytes */${st.size}` });
        res.end();
        return;
      }
      end = Math.min(end, st.size - 1);
      const chunkLen = end - start + 1;
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${st.size}`,
        "Content-Length": chunkLen,
      });
      const stream = fs.createReadStream(filePath, { start, end });
      stream.on("error", () => res.destroy());
      stream.pipe(res);
      return;
    }
  }

  res.writeHead(200, { "Content-Length": st.size });
  const stream = fs.createReadStream(filePath);
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

// --- PuTTY SSH TCP-to-WebSocket-to-vsock Bridge ---
// Binary frame: [u32be streamId][u8 op: 0=data, 1=eof, 2=close][payload...]
const OP_DATA = 0;
const OP_EOF = 1;
const OP_CLOSE = 2;

let activeBridge = null; // { ws, label, streams: Map<number, net.Socket>, paused: boolean }
let nextStreamId = 1;
const WS_HIGH_WATER = 4 * 1024 * 1024;
const WS_LOW_WATER = 1 * 1024 * 1024;

function updateBridgeBackpressure(bridge) {
  if (!bridge || !bridge.ws || bridge.ws.readyState !== 1) return;
  if (!bridge.paused && bridge.ws.bufferedAmount > WS_HIGH_WATER) {
    bridge.paused = true;
    for (const sock of bridge.streams.values()) {
      if (!sock.destroyed) sock.pause();
    }
    const poll = setInterval(() => {
      if (!bridge.ws || bridge.ws.readyState !== 1 || bridge.ws.bufferedAmount <= WS_LOW_WATER) {
        clearInterval(poll);
        bridge.paused = false;
        for (const sock of bridge.streams.values()) {
          if (!sock.destroyed) sock.resume();
        }
      }
    }, 10);
    poll.unref?.();
  }
}

function sendFrame(ws, id, op, payload, bridge = null) {
  if (!ws || ws.readyState !== 1) return;
  const len = payload ? payload.length : 0;
  const buf = Buffer.allocUnsafe(5 + len);
  buf.writeUInt32BE(id >>> 0, 0);
  buf[4] = op;
  if (len) payload.copy(buf, 5);
  ws.send(buf, { binary: true });
  if (bridge) updateBridgeBackpressure(bridge);
}

function sendControl(ws, obj) {
  if (!ws || ws.readyState !== 1) return;
  ws.send(JSON.stringify(obj));
}

function broadcastBridgeStatus() {
  if (!activeBridge) return;
  sendControl(activeBridge.ws, {
    type: "status",
    sshHost: SSH_HOST,
    sshPort: SSH_PORT,
    sessions: activeBridge.streams.size,
  });
}

const sshWss = new WebSocketServer({ noServer: true });
sshWss.on("connection", (ws, req) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const label = url.searchParams.get("vm") || "vm";

  if (activeBridge && activeBridge.ws !== ws) {
    for (const sock of activeBridge.streams.values()) sock.destroy();
    sendControl(activeBridge.ws, { type: "replaced", by: label });
  }

  const bridge = { ws, label, streams: new Map(), paused: false };
  activeBridge = bridge;
  broadcastBridgeStatus();
  console.log(`[ssh-bridge] Active browser VM bound: ${label} (PuTTY -> ${SSH_HOST}:${SSH_PORT})`);

  ws.on("message", (data, isBinary) => {
    if (!isBinary) {
      try {
        const msg = JSON.parse(data.toString("utf8"));
        if (msg.type === "error" && bridge.streams.has(msg.id)) {
          bridge.streams.get(msg.id)?.destroy();
          bridge.streams.delete(msg.id);
          broadcastBridgeStatus();
        }
      } catch {
        // Ignore malformed control frame
      }
      return;
    }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (buf.length < 5) return;
    const id = buf.readUInt32BE(0);
    const op = buf[4];
    const sock = bridge.streams.get(id);
    if (!sock) return;
    if (op === OP_DATA) {
      if (buf.length > 5 && !sock.destroyed) sock.write(buf.subarray(5));
    } else if (op === OP_EOF) {
      if (!sock.destroyed) sock.end();
    } else if (op === OP_CLOSE) {
      bridge.streams.delete(id);
      if (!sock.destroyed) sock.destroy();
      broadcastBridgeStatus();
    }
  });

  ws.on("close", () => {
    for (const sock of bridge.streams.values()) sock.destroy();
    bridge.streams.clear();
    if (activeBridge === bridge) {
      activeBridge = null;
      console.log(`[ssh-bridge] Browser VM unbound: ${label}`);
    }
  });
});

const sshTcp = net.createServer((sock) => {
  if (!activeBridge || activeBridge.ws.readyState !== 1) {
    sock.end("No browser VM connected to SSH bridge. Open the web UI and boot a VM first.\r\n");
    return;
  }
  const bridge = activeBridge;
  const id = nextStreamId++;
  bridge.streams.set(id, sock);
  sock.setNoDelay(true);
  if (bridge.paused) sock.pause();
  sendControl(bridge.ws, { type: "open", id, port: 22 });
  broadcastBridgeStatus();

  sock.on("data", (chunk) => {
    sendFrame(bridge.ws, id, OP_DATA, chunk, bridge);
  });
  sock.on("end", () => {
    sendFrame(bridge.ws, id, OP_EOF, null);
  });
  sock.on("close", () => {
    if (bridge.streams.delete(id)) {
      sendFrame(bridge.ws, id, OP_CLOSE, null);
      if (activeBridge === bridge) broadcastBridgeStatus();
    }
  });
  sock.on("error", () => {
    sock.destroy();
  });
});

async function handleApiDistros(res) {
  let files = [];
  try {
    files = await fsp.readdir(DISTROS_DIR);
  } catch {
    files = [];
  }
  const items = [];
  for (const file of files) {
    if (!/\.(erofs|ext4)$/i.test(file)) continue;
    const st = await fsp.stat(path.join(DISTROS_DIR, file));
    const meta = DISTRO_CATALOG[file] || {
      id: file.replace(/\.[^.]+$/, "").toLowerCase().replace(/[^a-z0-9]/g, "") || "custom",
      name: file,
      tag: "Custom",
      desc: "Custom 64-bit aarch64 unkernel rootfs image.",
      defaultMemMiB: 1024,
      defaultCpus: 4,
      defaultGui: false,
      dataDiskGiB: 2,
      sshUser: "user",
      sshPass: "linux",
      pkgManager: "unknown",
    };
    items.push({
      ...meta,
      file,
      url: `/distros/${encodeURIComponent(file)}`,
      sizeBytes: st.size,
      mtime: st.mtime.toISOString(),
    });
  }
  const order = ["alpine-java17.erofs", "alpine-java.erofs", "rocky9-desktop.erofs", "rocky9-cli.erofs"];
  items.sort((a, b) => {
    const ia = order.indexOf(a.file);
    const ib = order.indexOf(b.file);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

  setIsolationHeaders(res);
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(
    JSON.stringify({
      distros: items,
      engineMode: ENGINE_MODE,
      sshBridge: {
        host: SSH_HOST,
        port: SSH_PORT,
        activeVm: activeBridge?.label || null,
        sessions: activeBridge?.streams.size || 0,
      },
      wispPath: "/wisp/",
      wispConfig: {
        allowPrivateIps: Boolean(wisp.options.allow_private_ips),
        allowLoopbackIps: Boolean(wisp.options.allow_loopback_ips),
      },
    }),
  );
}

function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // Non-browser CLI/Node clients
  const allowed = new Set([
    `http://${HOST}:${PORT}`,
    `https://${HOST}:${PORT}`,
    `http://127.0.0.1:${PORT}`,
    `http://localhost:${PORT}`,
    `http://[::1]:${PORT}`,
  ]);
  if (req.headers.host) {
    allowed.add(`http://${req.headers.host}`);
    allowed.add(`https://${req.headers.host}`);
  }
  return allowed.has(origin);
}

function readJsonBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

async function handleApiWispConfig(req, res) {
  setIsolationHeaders(res);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (!isAllowedOrigin(req)) {
    res.writeHead(403);
    res.end(JSON.stringify({ error: "Cross-origin request blocked" }));
    return;
  }
  if (req.method === "POST") {
    if (req.headers["x-requested-with"] !== "linux-wasm") {
      res.writeHead(403);
      res.end(JSON.stringify({ error: "Missing X-Requested-With header" }));
      return;
    }
    try {
      const body = await readJsonBody(req);
      if (typeof body.allowPrivateIps === "boolean") {
        wisp.options.allow_private_ips = body.allowPrivateIps;
      }
      if (typeof body.allowLoopbackIps === "boolean") {
        wisp.options.allow_loopback_ips = body.allowLoopbackIps;
      }
      console.log(
        `[wisp] allow_private_ips=${wisp.options.allow_private_ips} allow_loopback_ips=${wisp.options.allow_loopback_ips}`,
      );
    } catch (e) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: e.message }));
      return;
    }
  }
  res.writeHead(200);
  res.end(
    JSON.stringify({
      allowPrivateIps: Boolean(wisp.options.allow_private_ips),
      allowLoopbackIps: Boolean(wisp.options.allow_loopback_ips),
      allowDirectIp: Boolean(wisp.options.allow_direct_ip),
      dnsResultOrder: wisp.options.dns_result_order,
    }),
  );
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = url.pathname;

  if (p === "/api/wisp-config" && (req.method === "GET" || req.method === "POST")) {
    return handleApiWispConfig(req, res);
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    setIsolationHeaders(res);
    res.writeHead(405, { "Content-Type": "text/plain" });
    res.end("Method Not Allowed");
    return;
  }

  if (p === "/api/distros") return handleApiDistros(res);
  if (p === "/bridge.ps1") return serveFile(req, res, path.join(ROOT, "bridge.ps1"));
  if (p.startsWith("/distros/")) {
    const fp = safeJoin(DISTROS_DIR, p.slice("/distros".length));
    if (!fp) return res.writeHead(403).end();
    return serveFile(req, res, fp);
  }
  if (p.startsWith("/vendor/unkernel/")) {
    const fp = safeJoin(UNKERNEL_DIR, p.slice("/vendor/unkernel".length));
    if (!fp) return res.writeHead(403).end();
    return serveFile(req, res, fp, { immutable: true });
  }
  if (p.startsWith("/vendor/xterm/")) {
    const fp = safeJoin(XTERM_DIR, p.slice("/vendor/xterm".length));
    if (!fp) return res.writeHead(403).end();
    return serveFile(req, res, fp, { immutable: true });
  }
  if (p.startsWith("/vendor/xterm-fit/")) {
    const fp = safeJoin(XTERM_FIT_DIR, p.slice("/vendor/xterm-fit".length));
    if (!fp) return res.writeHead(403).end();
    return serveFile(req, res, fp, { immutable: true });
  }
  if (p.startsWith("/wasm-javac/") || p.startsWith("/wasm-python/")) {
    const fp = safeJoin(PUBLIC_DIR, p);
    if (!fp) return res.writeHead(403).end();
    return serveFile(req, res, fp, { immutable: true });
  }

  const rel = p === "/" ? "/index.html" : p;
  const fp = safeJoin(PUBLIC_DIR, rel);
  if (!fp) return res.writeHead(403).end();
  return serveFile(req, res, fp);
});

server.on("upgrade", (req, socket, head) => {
  if (!isAllowedOrigin(req)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  if (url.pathname === "/wisp" || url.pathname === "/wisp/") {
    wisp.routeRequest(req, socket, head);
    return;
  }
  if (url.pathname === "/ssh-bridge") {
    sshWss.handleUpgrade(req, socket, head, (ws) => {
      sshWss.emit("connection", ws, req);
    });
    return;
  }
  socket.destroy();
});

sshTcp.listen(SSH_PORT, SSH_HOST, () => {
  console.log(`PuTTY SSH bridge listening on tcp://${SSH_HOST}:${SSH_PORT}`);
});

server.listen(PORT, HOST, () => {
  console.log(`Linux-in-Wasm server listening on http://${HOST}:${PORT}/`);
  console.log(`Wisp proxy ready at ws://${HOST}:${PORT}/wisp/`);
  console.log(`COOP/COEP cross-origin isolation enabled (SMP + OPFS).`);
});
