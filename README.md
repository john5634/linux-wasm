# Linux-in-Wasm (64-bit Native Linux Kernel in the Browser)

Runs a **real 64-bit Linux 7.3.8 kernel compiled directly to WebAssembly** inside a browser tab — **no Docker, no QEMU, no commercial license**.

Built on [**pithings/unkernel**](https://github.com/pithings/unkernel) (`GPL-2.0-only` kernel / `MIT` SDK):
- The Linux kernel C code (scheduler, real Sv48 MMU, `fork`/`mmap`, ext4, EROFS, overlayfs, TCP/IP, cgroups, namespaces) runs natively as WebAssembly (`unkernel.wasm`).
- Unmodified 64-bit **`aarch64`** (ARM64) user-space binaries run on `kwemu` (Zig CPU linked into the kernel) with a runtime `aarch64 → Wasm` JIT and multi-CPU **SMP** in Web Workers.
- GPU acceleration maps guest `virtio-gpu` + Mesa `virgl` to **WebGL2** (`virgl.wasm`), Vulkan to **WebGPU** (`kwvk-naga.wasm`), and VA-API video decode to **WebCodecs**.

## Versions

| Version | Image | Stack | Purpose |
|---|---|---|---|
| **V1 · Minimal & Fast (JDK 17 + Maven Demo)** | `distros/alpine-java17.erofs` | Alpine Linux 3.24 (`aarch64`), OpenJDK 17, Apache Maven 3.9.9, OpenSSH, pre-seeded `~/.m2` + 4,001-line Java 17 & 27 JUnit 5 test demo (`~/java17-demo`) | Fast-boot Java 17 + Maven + JUnit 5 benchmark & development |
| **V1 · Minimal & Fast (JDK 21)** | `distros/alpine-java.erofs` | Alpine Linux 3.24 (`aarch64`), OpenJDK 21 (`java`/`javac`), OpenSSH server, `curl`, `wget`, `bash`, `nano` | Ultra-fast boot, trimmed down, CLI + Java + networking + PuTTY SSH |
| **V2 · Full Enterprise** | `distros/rocky9-desktop.erofs` | Rocky Linux 9 (`aarch64`, RHEL-compatible), `yum`/`dnf` + RPM, OpenJDK 21, OpenSSH, Xorg KMS + Mesa `virgl` + GNOME 40, official VS Code (`aarch64`) | Full corporate RPM distro with `yum update`, GNOME desktop, Java 21, and VS Code |

## Host-Speed Pure-Browser Java & Python Engines

Runs 100% inside the browser (no CheerpJ, no TeaVM, no host offload) on top of the real Linux 7.3.8 guest filesystem:
- **Native AOT WasmGC `javac`** (`public/wasm-javac/javac-wasm.js.wasm` in `public/javac-worker.mjs`) — real OpenJDK `javac` compiled to WasmGC with 9,121 body-stripped JDK module stubs, supporting `--release 8` through `25`.
- **Native V8 Maven Lifecycle Engine** (`public/mvn-engine.mjs`) — `clean`, `resources`, `compile`, `testResources`, `testCompile`, `surefire:3.2.5:test` (with JUnit XML reports in `target/surefire-reports/`), `jar`, and `install` over batched virtio-vsock TAR streams (`public/tar-zip.mjs`).
- **2-Tier Bytecode→Wasm / V8 JIT** (`public/jvm-wasm-jit.mjs`) — executes compiled Java bytecode and JUnit 5/4 tests directly in-browser with a strict static verifier gate that transparently falls back to real Linux OpenJDK for sockets, threads, native JNI, or heavy reflection frameworks (pass `--jvm` / `--full-mvn` anytime to force guest OpenJDK/Maven).
- **Native WebAssembly CPython 3.14.2** (`public/wasm-python/` in `public/python-worker.mjs` + `public/python-engine.mjs`) — real upstream CPython 3.14.2 (`wasm32`) with all 26 core C/stdlib modules (`re` `_sre`, `hashlib`, `decimal`, `json`, `sqlite3`, `zlib`, `gzip`, `bz2`, `lzma`, `unittest`, `ctypes`, `asyncio`, `tomllib`) running in a warm Web Worker (~17–19× faster than emulated guest Python, within ~1.05–1.35× of bare-metal host Python!) with real Linux pipe `stdin`, file write-back, and automatic fallback to real Linux `/usr/bin/python3` for interactive REPL, `pip`/`venv`, `subprocess`, sockets, or Linux `aarch64` C extensions (`--linux` to force guest Python).
- **Side-by-side BEFORE vs AFTER comparison (separate ports so each origin has its own OPFS disk):**
  ```powershell
  # AFTER (fast Wasm Java + Maven + Wasm CPython 3.14 on :8080):
  npm start

  # BEFORE (original stock guest OpenJDK + Maven + Python on :8081):
  npm run start:before
  ```
- `offline-kit.zip` — for offline use.

## Quick Start

Requires **Node.js 24+** and a modern browser with WebAssembly JSPI (**Chrome/Edge 137+**, **Firefox 153+**, or **Safari 27+**).

```powershell
npm start
```

Or double-click **`Start-Linux-Wasm.bat`**. Then open **`http://127.0.0.1:8080/`**.

### Minimal Windows PowerShell Command (Zero Node, Zero npm, Zero Admin)

No Windows installers, drivers, admin rights, or firewall rules are required. On a Windows 10/11 PC with only built-in **Windows PowerShell 5.1**, you can run **`bridge.ps1`** (binds strictly to `127.0.0.1` via raw `TcpListener`, avoiding admin-only `HttpListener` URL ACLs):

```powershell
# Minimal PuTTY (127.0.0.1:2222) + Wisp proxy (ws://127.0.0.1:8787/wisp/) only:
powershell -NoProfile -ExecutionPolicy Bypass -File .\bridge.ps1

# Or serve the entire pre-built app (UI + distros + PuTTY + Wisp) with NO Node.js:
powershell -NoProfile -ExecutionPolicy Bypass -File .\bridge.ps1 -Port 8080 -Serve
```

Useful flags: `-Port 8787`, `-SshPort 2222`, `-AllowPrivateIps` (RFC 1918 corporate LAN repos), `-AllowLoopbackIps`, `-AllowOrigin "https://your-host.example"`. When running bridge-only on a different port (e.g. `8787`), set both URLs in **Network / Tailscale** (`ws://127.0.0.1:8787/wisp/` and `ws://127.0.0.1:8787/ssh-bridge`).

> **Zero Windows command at all?** Open **Network / Tailscale** in the web UI to join your Tailscale/Headscale tailnet — outbound exit-node traffic and inbound PuTTY SSH work directly over WebSocket + DERP with no local bridge.
>
> **Locked-down work PC notes:** `bridge.ps1` compiles a small C# helper in memory with `Add-Type`. If corporate policy enforces PowerShell Constrained Language Mode / WDAC, use `node server.mjs` instead. If Windows reports access denied on a specific port, Hyper-V/WSL2 may have reserved it (`excludedportrange`) — just pass another `-Port` / `-SshPort`.

> **Why a local HTTP server instead of double-clicking `index.html`?**
> 1. Multi-CPU SMP Web Workers and OPFS persistent disks require `SharedArrayBuffer`, which browsers only enable on HTTP(S)/`localhost` with `COOP: same-origin` and `COEP: require-corp` headers.
> 2. Large `.erofs` images stream lazily over **HTTP `Range` requests** (only blocks actually read are downloaded; Chromium also caps any single `.wasm` file at 1 GiB).
> 3. Browsers block raw TCP sockets and inbound listening ports, so `server.mjs` also provides the built-in **Wisp** outbound proxy (`/wisp/`) and the **PuTTY SSH** TCP bridge (`127.0.0.1:2222`).

## Connecting with PuTTY

1. Boot either VM in the browser (the status bar will show `PuTTY: 127.0.0.1:2222 · ready`).
2. Open **PuTTY** → Host Name `127.0.0.1`, Port `2222`, Connection type `SSH`.
3. Login: `user` / Password: `linux` (run `passwd` to change, or place your key in `~/.ssh/authorized_keys`).

**Remote PuTTY (across machines):** Click **Network / Tailscale** in the web UI to join your Tailscale (or self-hosted Headscale) tailnet. The browser VM gets a `100.x` IP reachable directly over SSH from peers on your tailnet.

## Transferring & Caching Large Files (10 GB+)

1. **Browser File Vault (OPFS → `/mnt/vault`):** Click **Files** in the toolbar (works before or after booting) and drag-and-drop files or entire folders, or use **Add Files** / **Add Folder**.
   - Files stream in **16 MiB chunks** inside a dedicated Web Worker (`public/opfs-worker.mjs`) using `FileSystemSyncAccessHandle` — **flat RAM usage** and **no 2× `.crswap` disk spike** (unlike `createWritable()`).
   - Cached files live in the browser's Origin Private File System (OPFS), survive reloads and VM OS **Reset Disk**, and are **shared across both Alpine and Rocky 9** at **`/mnt/vault`** (read/write, 64-bit offsets for files >4 GiB, owned by `user:user`).
   - Click **Persist** in the Files panel to ask the browser not to evict cached data under disk pressure (`navigator.storage.persist()`).
   - Note: OPFS doesn't store POSIX symlinks or executable bits. If you need full POSIX metadata (e.g., extracting a tarball with symlinks), copy into `/data` (real ext4) and raise **Size** in the top bar (up to **32 GiB**, sparse 8 MiB extents).
2. **SFTP / SCP (`127.0.0.1:2222`):** While a VM is booted, connect WinSCP, FileZilla, PuTTY `psftp`, or `scp -P 2222` as `user` / `linux` and transfer directly into `/mnt/vault` or `/data` (the SSH bridge enforces 4 MiB backpressure and strict frame ordering).
3. **Browser quota note:** Standard Chrome/Edge desktop windows grant up to ~60% of the disk per origin (capped by free disk space). Incognito/Private windows and some Safari/Firefox setups have much smaller quotas; the Files panel checks live quota before every transfer.

## Launching GNOME & VS Code (Version 2)

1. Boot **Rocky Linux 9** with **GPU / Display** checked (default) — or click **Boot + GNOME**.
2. Click **Launch GNOME** (or run `start-gnome` in the terminal) and switch the view to **Split** or **Desktop**.
3. Click **Launch VS Code** (or run `code` in a GNOME terminal).
4. Run `sudo yum update` (or `sudo dnf update`) anytime — changes persist in the browser's OPFS/IndexedDB overlay disk.

## Fast Load & Save/Restore Session State

- **Save State:** While a VM is running, click **Save State** in the top bar. `unkernel` freezes the guest, omits free/zero 64 KiB pages, writes the encoded RAM + device + `/mnt/vault` mount snapshot atomically to OPFS (`kwsnap/`, separate from `/filevault`), and suspends cleanly (if saving fails, the VM keeps running safely).
- **Resume:** Click **Resume** in the top bar (or **Resume Saved** on the launcher card) to restore straight back into RAM without re-booting. `server.mjs` and `bridge.ps1` also return `304 Not Modified` on `If-None-Match` so browser reloads revalidate instantly.
- **Snapshot limits (`unkernel`):**
  - Snapshots are tied to the exact OS disk write generation — starting a fresh boot or writing to the persistent disk after resuming invalidates the old snapshot (click **Save State** again before closing to capture new work; stale snapshots are cleaned up automatically).
  - Live TCP connections and non-detachable vsock sessions (like PuTTY) reset on restore; `/mnt/vault` and your in-memory processes/RAM (`/tmp`, running shells, caches) survive.
  - `unkernel` rejects snapshots while Xorg/GNOME actively holds `virtio-gpu` WebGL2/virgl resources (`virtio-gpu resources in flight`). When prompted, click OK to close GNOME/Xorg before saving — it is flagged in snapshot metadata and relaunches automatically when you click **Resume**.

## Fullscreen & 2-Screen Mode

- **Fullscreen:** Click **Fullscreen** in the toolbar (targets the active pane) or the floating **Fullscreen** button in the top-right corner of the **Terminal** or **Desktop** pane (press `Esc` or hover the top-right **Exit Fullscreen** button to exit). Both `xterm.js` and GNOME/Xorg automatically resize to fill the monitor.
- **2nd Screen (Desktop):** Click **2nd Screen** to move the GNOME desktop canvas & input into a second same-origin window (`screen.html?mode=desktop`). Drag it to Monitor 2 and click **Fullscreen** — rendering runs on that window's `requestAnimationFrame` so it stays smooth even if Monitor 1 is minimized. Click **Dock Back** (or close the window) to return it without restarting the VM.
- **2nd Terminal:** Click **2nd Terminal** (or **2nd Window** on the terminal pane) to spawn an independent Linux shell PTY (`vm.spawn`) in a second window — great for keeping GNOME + VS Code fullscreen on Monitor 1 and a fullscreen Linux terminal on Monitor 2.
- **Single GPU scanout note:** `unkernel`'s `virtio-gpu` device exposes **1 scanout** (`num_scanouts = 1`), so it does not create two independent extended Xorg/GNOME virtual monitors inside one VM — use **2nd Screen** to move the desktop to Monitor 2 while keeping the terminal/Files/Repos on Monitor 1, or pair GNOME with one or more **2nd Terminal** windows.

## Rebuilding Images (No Docker/QEMU Required)

All image build scripts run inside `unkernel` itself on Node 24:

```powershell
npm run build:alpine17  # rebuilds distros/alpine-java17.erofs
npm run build:alpine    # rebuilds distros/alpine-java.erofs
npm run build:rocky     # rebuilds distros/rocky9-desktop.erofs
```

To rebuild `public/wasm-javac/javac-wasm.js.wasm` from source (requires local GraalVM 25+ `svm-wasm`, Binaryen `wasm-as`, and GCC), see `scripts/wasm-javac-builder/build-wasm-javac.mjs`.

Optional flags for `build-rocky9-desktop.mjs`: `--probe`, `--pack-only`, `--from-erofs`, `--add-yum-tools`, `--cli-only`, `--fresh`.

## Environment Variables (`server.mjs`)

- `HOST` (default `127.0.0.1`), `PORT` (default `8080`)
- `SSH_HOST` (default `127.0.0.1`), `SSH_PORT` (default `2222`)
- `ENGINE_MODE` (`fast` [default] or `before` for stock guest JVM/Maven)
- `ALLOW_PRIVATE_IPS=1` (allow the Wisp proxy to reach RFC 1918 LAN addresses; off by default)
- `ALLOW_LOOPBACK_IPS=1` (allow the Wisp proxy to reach `127.0.0.1`; off by default)

## Known Limits

- **Single `.wasm` ceiling & memory:** The prebuilt `unkernel.wasm` release ships the `vmlinux32.wasm` lowered linear memory build (up to ~3 GiB usable guest RAM inside Wasm32's 4 GiB cap, supplemented by `zram` and a `/data/swapfile` on Rocky 9). Building `unkernel` from source enables native `wasm64` (`memory64`) for >4 GiB RAM.
- **CPU architecture:** User-space binaries are 64-bit **`aarch64`** (ARM64), which Rocky Linux 9, Alpine, OpenJDK 21, and VS Code all ship natively. (Only x86_64-only closed-source binaries would need translation via `box64` or an x86_64 engine like `v86_64`.)
- **CPU compute speed:** Kernel syscalls and `fork()` run at near-native speed, while heavy user-space CPU compute (like large Java builds, `dnf` installs, or GNOME/Electron startup) is still slower than bare-metal Linux because user code runs through the `aarch64 → Wasm` JIT.
- **Init system:** Both images use a lightweight `kw-init` PID 1 for sub-second boot and fast overlay/vsock startup instead of full `systemd` (so `systemctl` won't manage services; `sshd` and `dbus-daemon` are started automatically by `kw-init` / `inittab`).
- **Yum / DNF & custom RPM repos (Rocky 9):** `dnf-plugins-core`, `yum-utils` (`yum-config-manager`, `yumdownloader`), `createrepo_c`, and `epel-release` (disabled by default for speed) are preinstalled, with `ip_resolve=4`, `max_parallel_downloads=8`, `metadata_expire=24h`, and a pre-warmed `dnf` cache. Use the **Yum Repos** button in the toolbar (or edit `/etc/yum.repos.d/*.repo` and `/etc/dnf/dnf.conf` directly) to enable CRB/EPEL, import `.repo` URLs, add custom `baseurl`/`mirrorlist` repos, index offline RPM folders in `/mnt/vault`, or trust a corporate CA certificate. For internal LAN/corporate IP repos (`10.x`, `172.16–31.x`, `192.168.x`), enable **Allow LAN / corporate private IPs** in **Yum Repos** or **Network / Tailscale** (guarded by strict same-origin WebSocket & API checks). Note that `yum` fetches native **`aarch64`** / **`noarch`** RPMs; `x86_64`-only vendor repos without `aarch64` packages cannot run natively.
- **Other 64-bit browser-Linux engines worth knowing:** [gbl08ma/waarm64](https://github.com/gbl08ma/waarm64) (MIT, whole-system `aarch64` Rust-to-Wasm JIT with up to 8 cores, 16 GiB RAM via multi-memory NUMA, UEFI, WebGL2/WebGPU, boots unmodified `qcow2`/ISO images; build from source with Node 26 + rustup nightly + Podman) and [portlandhodl/v86_64](https://github.com/portlandhodl/v86_64) (BSD-2-Clause, 64-bit `x86_64` fork of `v86` with x86-64-to-Wasm JIT, no GPU acceleration).
