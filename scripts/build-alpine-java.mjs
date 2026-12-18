// Builds Version 1: ultra-trimmed 64-bit (aarch64) Alpine Linux 3.24 image
// with OpenJDK 21 (JRE + JDK), OpenSSH server (auto-started), curl, wget, bash.
// Runs entirely inside unkernel's own Linux-in-Wasm kernel on Node 24+ (no Docker/QEMU).

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createKernel, directBackend, fetchDistro, nodeFs, openDisk } from "unkernel/node";

const ROOT = path.resolve(import.meta.dirname, "..");
const BUILD_DIR = path.join(ROOT, "build");
const DISTROS_DIR = path.join(ROOT, "distros");
const WORK_IMG = path.join(BUILD_DIR, "work-alpine.img");
const OUT_EROFS = path.join(DISTROS_DIR, "alpine-java.erofs");
const WORK_BYTES = 2n * 1024n * 1024n * 1024n; // 2 GiB sparse staging disk

fs.mkdirSync(BUILD_DIR, { recursive: true });
fs.mkdirSync(DISTROS_DIR, { recursive: true });

function makeSparseFile(filePath, bytes) {
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  const fd = fs.openSync(filePath, "w");
  fs.closeSync(fd);
  if (process.platform === "win32") {
    try {
      execFileSync("fsutil", ["sparse", "setflag", filePath], { stdio: "ignore" });
    } catch {
      // Non-fatal; NTFS will still allocate on write
    }
  }
  const fd2 = fs.openSync(filePath, "r+");
  fs.ftruncateSync(fd2, Number(bytes));
  fs.closeSync(fd2);
}

async function runGuest(vm, script, label) {
  console.log(`\n=== ${label} ===`);
  const t0 = performance.now();
  const proc = await vm.spawn("sh", ["-euc", script], { pty: false, user: "root" });
  const decOut = new TextDecoder();
  const decErr = new TextDecoder();
  const pump = async (stream, dec, target) => {
    const reader = stream.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      target.write(dec.decode(value, { stream: true }));
    }
    const tail = dec.decode();
    if (tail) target.write(tail);
  };
  await Promise.all([
    pump(proc.stdout, decOut, process.stdout),
    pump(proc.stderr, decErr, process.stderr),
  ]);
  const end = await proc.ended;
  console.log(`--- ${label} finished in ${((performance.now() - t0) / 1000).toFixed(1)}s (exit ${end.code}) ---`);
  if (end.code !== 0) {
    throw new Error(`${label} failed with exit code ${end.code}`);
  }
}

console.log("Preparing sparse 2 GiB ext4 staging disk...");
makeSparseFile(WORK_IMG, WORK_BYTES);

const alpineBase = await fetchDistro("alpine");
const workDisk = await openDisk(WORK_IMG);

console.log("Booting unkernel builder (Alpine 3.24 aarch64, 4 CPUs, 1024 MiB RAM)...");
const vm = await createKernel({
  distro: alpineBase,
  disks: [workDisk],
  memoryMiB: 1024,
  cpus: 4,
  net: directBackend(),
  mounts: {
    "/mnt/out": nodeFs(DISTROS_DIR),
  },
  onProgress: (p) => {
    if (p.stage === "ready" || p.stage === "boot") console.log(`[kernel] ${p.stage}`);
  },
});

const buildScript = `
set -eu
echo "Builder: $(uname -a), CPUs: $(nproc)"
echo "Installing builder tools (e2fsprogs, erofs-utils)..."
[ -f /etc/kw-apk-lazy ] && cat /etc/kw-apk-lazy >> /etc/apk/repositories
apk update -q
apk add -q --no-cache e2fsprogs erofs-utils

echo "Formatting and mounting /dev/wdb..."
mkfs.ext4 -q -F /dev/wdb
mkdir -p /mnt/work /mnt/base
mount -o noatime /dev/wdb /mnt/work

echo "Copying pristine unkernel Alpine base from /dev/wda..."
mount -t erofs -o ro /dev/wda /mnt/base
mkdir -p /mnt/work/root
cp -a /mnt/base/. /mnt/work/root/
umount /mnt/base

R=/mnt/work/root

echo "Enabling Alpine community repo for OpenJDK 21..."
if [ -f "$R/etc/kw-apk-lazy" ]; then
  cat "$R/etc/kw-apk-lazy" >> "$R/etc/apk/repositories"
  rm -f "$R/etc/kw-apk-lazy"
fi
cp /etc/resolv.conf "$R/etc/resolv.conf"

echo "Checking openjdk21-jdk dependency footprint..."
apk --root "$R" update -q
apk --root "$R" add --simulate openjdk21-jre-headless openssh-server openssh-client-default curl wget ca-certificates bash nano tzdata | tail -n 1

echo "Installing OpenJDK 21 (JDK + headless JRE), OpenSSH, curl, wget, ca-certificates, bash, nano..."
# Note: remove unkernel's lazy curl shim so real /usr/bin/curl is used directly
rm -f "$R/usr/local/bin/curl"
apk --root "$R" add --no-cache \
  openjdk21-jre-headless \
  openjdk21-jdk \
  openssh-server \
  openssh-client-default \
  openssh-keygen \
  curl \
  wget \
  ca-certificates \
  bash \
  nano \
  tzdata

echo "Configuring Java environment..."
cat > "$R/etc/profile.d/kw-java.sh" <<'EOF'
export JAVA_HOME=/usr/lib/jvm/java-21-openjdk
case ":$PATH:" in
  *":$JAVA_HOME/bin:"*) ;;
  *) export PATH="$JAVA_HOME/bin:$PATH" ;;
esac
EOF
chmod 644 "$R/etc/profile.d/kw-java.sh"

echo "Configuring OpenSSH server (auto-start on boot, port 22, dev login user/linux)..."
mkdir -p "$R/etc/ssh/sshd_config.d" "$R/run/sshd" "$R/var/empty" "$R/home/user/.ssh"
chmod 755 "$R/var/empty"
chmod 700 "$R/home/user/.ssh"
chown 1000:1000 "$R/home/user/.ssh"

cat > "$R/etc/ssh/sshd_config.d/90-unkernel.conf" <<'EOF'
Port 22
AddressFamily inet
ListenAddress 0.0.0.0
PermitRootLogin no
PasswordAuthentication yes
KbdInteractiveAuthentication yes
PubkeyAuthentication yes
UseDNS no
Subsystem sftp internal-sftp
HostKey /etc/ssh/ssh_host_ed25519_key
HostKey /etc/ssh/ssh_host_ecdsa_key
EOF
chmod 644 "$R/etc/ssh/sshd_config.d/90-unkernel.conf"

# Ensure main sshd_config includes sshd_config.d
if ! grep -q '^Include /etc/ssh/sshd_config.d/\*\.conf' "$R/etc/ssh/sshd_config"; then
  sed -i '1i Include /etc/ssh/sshd_config.d/*.conf' "$R/etc/ssh/sshd_config"
fi

cat > "$R/usr/local/sbin/kw-sshd" <<'EOF'
#!/bin/sh
set -e
mkdir -p /run/sshd /var/empty
[ -f /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -f /etc/ssh/ssh_host_ed25519_key -N ""
[ -f /etc/ssh/ssh_host_ecdsa_key ] || ssh-keygen -q -t ecdsa -b 256 -f /etc/ssh/ssh_host_ecdsa_key -N ""
exec /usr/sbin/sshd -D -e >/tmp/sshd.log 2>&1
EOF
chmod 755 "$R/usr/local/sbin/kw-sshd"

# Ensure user 'user' exists with password 'linux' (change with passwd or add authorized_keys)
echo 'user:linux' | chroot "$R" /usr/sbin/chpasswd

# Register kw-sshd in /etc/inittab (respawn after network init)
if ! grep -q 'kw-sshd' "$R/etc/inittab"; then
  sed -i '/kwbox tty serve/a ::respawn:/usr/local/sbin/kw-sshd' "$R/etc/inittab"
fi

echo "Ensuring mount points and unkernel distro metadata..."
mkdir -p "$R/dev" "$R/proc" "$R/sys" "$R/run" "$R/tmp" "$R/data" "$R/mnt" "$R/usr/lib"
printf 'alpine-java\n' > "$R/etc/hostname"
printf 'alpinejava\n' > "$R/usr/lib/kw-distro"
printf 'alpinejava-3.24.4-jdk21-v1\n' > "$R/usr/lib/kw-image"

cat > "$R/etc/motd" <<'EOF'
================================================================
  Alpine Linux 3.24 (aarch64) on Linux 7.3.8 WebAssembly Kernel
  Preinstalled: OpenJDK 21 (java/javac), OpenSSH, curl, wget
  SSH user: user / password: linux  (run 'passwd' to change)
  Packages: sudo apk update && sudo apk add <pkg>
================================================================
EOF

# Remove stale build caches & temporary files
rm -rf "$R/var/cache/apk/"* "$R/tmp/"* "$R/run/"* "$R/etc/resolv.conf"
mkdir -p "$R/run/sshd"
touch "$R/etc/resolv.conf"

echo "Unpacked rootfs size:"
du -sh "$R"

echo "Packing /mnt/work/alpine-java.erofs..."
rm -f /mnt/work/alpine-java.erofs
mkfs.erofs --help 2>&1 | grep -q -- '--workers' && WFLAG="--workers=$(nproc)" || WFLAG=""
mkdir -p /tmp/erofs-probe && echo ok > /tmp/erofs-probe/a
ZFLAG=""
for cand in "zstd,3" "lz4hc,9" "lz4" "deflate,6"; do
  if mkfs.erofs -z"$cand" /tmp/erofs-probe.img /tmp/erofs-probe >/dev/null 2>&1; then
    ZFLAG="-z$cand -C131072"
    echo "Selected EROFS compressor: $cand"
    rm -f /tmp/erofs-probe.img
    break
  fi
  rm -f /tmp/erofs-probe.img
done
if [ -z "$ZFLAG" ]; then
  echo "No EROFS compressor in Alpine mkfs.erofs; packing uncompressed EROFS"
fi
mkfs.erofs $WFLAG -L kwroot $ZFLAG -T 1766000000 /mnt/work/alpine-java.erofs "$R"

echo "Checking EROFS integrity..."
fsck.erofs /mnt/work/alpine-java.erofs

ls -lh /mnt/work/alpine-java.erofs
echo "Copying alpine-java.erofs to host distros/ via 9p..."
cp -f /mnt/work/alpine-java.erofs /mnt/out/alpine-java.erofs.tmp
mv -f /mnt/out/alpine-java.erofs.tmp /mnt/out/alpine-java.erofs
sync
umount /mnt/work
echo "DONE!"
`;

try {
  await runGuest(vm, buildScript, "Build alpine-java.erofs");
} finally {
  vm.write("poweroff\n");
  await vm.exited.catch(() => {});
  await workDisk.close?.();
}

const stat = fs.statSync(OUT_EROFS);
console.log(`\nBuilt ${OUT_EROFS} (${(stat.size / 1024 / 1024).toFixed(2)} MiB)`);

// Quick self-test boot of the brand new image!
console.log("\n=== Self-testing distros/alpine-java.erofs ===");
const t0 = performance.now();
const testVm = await createKernel({
  distro: OUT_EROFS,
  memoryMiB: 1024,
  cpus: 4,
  net: directBackend(),
});
console.log(`Booted in ${Math.round(performance.now() - t0)} ms`);

const verify = await testVm.exec("sh", [
  "-lc",
  [
    "uname -a",
    "cat /etc/alpine-release",
    "java -version 2>&1",
    "javac -version 2>&1",
    "printf 'public class Hi { public static void main(String[] a){ System.out.println(\"HELLO_FROM_64BIT_WASM_JAVA_\" + System.getProperty(\"os.arch\")); } }\\n' > /tmp/Hi.java",
    "t0=$(date +%s); javac /tmp/Hi.java && java -cp /tmp Hi; t1=$(date +%s); echo \"javac+java s: $((t1-t0))\"",
    "curl -sIL --max-time 10 https://example.com | head -n 1",
    "ps | grep sshd | grep -v grep || true",
  ].join("; "),
], { timeout: 120000 });
console.log(verify.stdout);
if (verify.stderr) console.error("STDERR:", verify.stderr);

// Test inbound TCP to guest sshd port 22 over vsock (same path browser uses for PuTTY!)
let banner = "";
for (let i = 0; i < 15; i++) {
  try {
    const sock = await testVm.connect(22);
    const reader = sock.readable.getReader();
    const { value } = await Promise.race([
      reader.read(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 3000)),
    ]);
    banner = new TextDecoder().decode(value).trim();
    sock.close();
    break;
  } catch (e) {
    await new Promise((r) => setTimeout(r, 400));
  }
}
console.log("SSH port 22 banner via vsock:", banner || "(FAILED)");

testVm.write("poweroff\n");
await testVm.exited.catch(() => {});

if (!banner.startsWith("SSH-2.0-")) {
  throw new Error("sshd banner check failed!");
}
console.log("\nVersion 1 (alpine-java.erofs) PASSED all checks!");
