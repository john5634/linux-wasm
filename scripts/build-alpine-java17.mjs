// Builds Alpine Linux 3.24 (aarch64) with REAL OpenJDK 17, Apache Maven 3.9.9,
// pre-seeded offline ~/.m2/repository, and the 3,509-line Java 17 Regex Log Analyzer
// Maven project at ~/java17-demo so `mvn clean install` works immediately out-of-the-box!

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createKernel, directBackend, fetchDistro, nodeFs, openDisk } from "unkernel/node";

const ROOT = path.resolve(import.meta.dirname, "..");
const BUILD_DIR = path.join(ROOT, "build");
const DISTROS_DIR = path.join(ROOT, "distros");
const WORK_IMG = path.join(BUILD_DIR, "work-alpine17.img");
const OUT_EROFS = path.join(DISTROS_DIR, "alpine-java17.erofs");
const WORK_BYTES = 2n * 1024n * 1024n * 1024n;

const DEMO_SRC = process.env.DEMO_SRC || path.join(ROOT, "demo", "java17-demo");
const PY_DEMO_SRC = process.env.PY_DEMO_SRC || path.join(ROOT, "demo", "python-demo");
const M2_SRC = process.env.M2_SRC || path.join(ROOT, "demo", "m2repo-java17");
const MVN_SRC = process.env.MVN_SRC || path.join(ROOT, "tools", "apache-maven-3.9.9");

fs.mkdirSync(BUILD_DIR, { recursive: true });
fs.mkdirSync(DISTROS_DIR, { recursive: true });
// Clean target/ in demo src so image ships clean source project
fs.rmSync(path.join(DEMO_SRC, "target"), { recursive: true, force: true });

function makeSparseFile(filePath, bytes) {
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  const fd = fs.openSync(filePath, "w");
  fs.closeSync(fd);
  if (process.platform === "win32") {
    try { execFileSync("fsutil", ["sparse", "setflag", filePath], { stdio: "ignore" }); } catch {}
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
  if (end.code !== 0) throw new Error(`${label} failed with exit code ${end.code}`);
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
    "/mnt/demo": { fs: nodeFs(DEMO_SRC), readOnly: true },
    "/mnt/pydemo": { fs: nodeFs(PY_DEMO_SRC), readOnly: true },
    "/mnt/m2": { fs: nodeFs(M2_SRC), readOnly: true },
    "/mnt/mvn": { fs: nodeFs(MVN_SRC), readOnly: true },
  },
  onProgress: (p) => {
    if (p.stage === "ready" || p.stage === "boot") console.log(`[kernel] ${p.stage}`);
  },
});

const buildScript = `
set -eu
echo "Builder: $(uname -a), CPUs: $(nproc)"
[ -f /etc/kw-apk-lazy ] && cat /etc/kw-apk-lazy >> /etc/apk/repositories
apk update -q
apk add -q --no-cache e2fsprogs erofs-utils

mkfs.ext4 -q -F /dev/wdb
mkdir -p /mnt/work /mnt/base
mount -o noatime /dev/wdb /mnt/work

mount -t erofs -o ro /dev/wda /mnt/base
mkdir -p /mnt/work/root
cp -a /mnt/base/. /mnt/work/root/
umount /mnt/base

R=/mnt/work/root

if [ -f "$R/etc/kw-apk-lazy" ]; then
  cat "$R/etc/kw-apk-lazy" >> "$R/etc/apk/repositories"
  rm -f "$R/etc/kw-apk-lazy"
fi
cp /etc/resolv.conf "$R/etc/resolv.conf"

apk --root "$R" update -q
echo "Installing OpenJDK 17, Python 3, OpenSSH, curl, wget, ca-certificates, bash, nano..."
rm -f "$R/usr/local/bin/curl"
apk --root "$R" add --no-cache \
  openjdk17-jre-headless \
  openjdk17-jdk \
  python3 \
  openssh-server \
  openssh-client-default \
  openssh-keygen \
  curl \
  wget \
  ca-certificates \
  bash \
  nano \
  tzdata
ln -sf /usr/bin/python3 "$R/usr/bin/python"

echo "Installing Apache Maven 3.9.9 into /opt/maven..."
mkdir -p "$R/opt/maven"
cp -a /mnt/mvn/. "$R/opt/maven/"
chmod +x "$R/opt/maven/bin/mvn" "$R/opt/maven/bin/mvnDebug"
ln -sf /opt/maven/bin/mvn "$R/usr/local/bin/mvn"
ln -sf /opt/maven/bin/mvn "$R/usr/bin/mvn"

echo "Staging 4,001-line Java 17 Maven project (27 files, 27 JUnit 5 tests), 2,150-line Python 3 regex demo, and offline repo..."
mkdir -p "$R/opt/java17-demo" "$R/opt/python-demo" "$R/opt/m2repo"
cp -a /mnt/demo/. "$R/opt/java17-demo/"
cp -a /mnt/pydemo/. "$R/opt/python-demo/"
cp -a /mnt/m2/. "$R/opt/m2repo/"
rm -rf "$R/opt/java17-demo/target"

# Create convenient run.sh to execute the built Java 17 app with all Maven deps
cat > "$R/opt/java17-demo/run.sh" <<'EOF'
#!/bin/sh
set -e
M2="\${HOME}/.m2/repository"
JAR="target/enterprise-log-analyzer-1.0.0.jar"
if [ ! -f "$JAR" ]; then
  echo "JAR not built yet — run 'mvn clean install' first!" >&2
  exit 1
fi
CP="$JAR:$M2/org/apache/commons/commons-lang3/3.12.0/commons-lang3-3.12.0.jar:$M2/com/google/code/gson/gson/2.10.1/gson-2.10.1.jar:$M2/commons-io/commons-io/2.11.0/commons-io-2.11.0.jar:$M2/org/slf4j/slf4j-api/1.7.36/slf4j-api-1.7.36.jar"
exec java -cp "$CP" com.demo.app.LogAnalyzerApp "\${1:-600}" "\${2:-}"
EOF
chmod 755 "$R/opt/java17-demo/run.sh"

# Seed /home/user directly as well (for RAM / no-disk boots)
mkdir -p "$R/home/user/.m2"
cp -a "$R/opt/java17-demo" "$R/home/user/java17-demo"
cp -a "$R/opt/python-demo" "$R/home/user/python-demo"
cp -a "$R/opt/m2repo" "$R/home/user/.m2/repository"
chown -R 1000:1000 "$R/home/user/java17-demo" "$R/home/user/python-demo" "$R/home/user/.m2"

echo "Configuring Java 17 + Maven + Python 3 environment & auto-sync..."
cat > "$R/etc/profile.d/kw-java.sh" <<'EOF'
export JAVA_HOME=/usr/lib/jvm/java-17-openjdk
export M2_HOME=/opt/maven
case ":$PATH:" in
  *":$JAVA_HOME/bin:"*) ;;
  *) export PATH="$JAVA_HOME/bin:$M2_HOME/bin:$PATH" ;;
esac
# Ensure ~/java17-demo, ~/python-demo, and ~/.m2/repository exist even on an existing persistent /data disk
if [ -n "\${HOME:-}" ] && [ -w "\$HOME" ]; then
  if [ ! -d "\$HOME/java17-demo/src/test" ] && [ -d /opt/java17-demo ]; then
    rm -rf "\$HOME/java17-demo" 2>/dev/null || true
    cp -a /opt/java17-demo "\$HOME/java17-demo" 2>/dev/null || true
  fi
  if [ ! -d "\$HOME/python-demo/py_analyzer" ] && [ -d /opt/python-demo ]; then
    rm -rf "\$HOME/python-demo" 2>/dev/null || true
    cp -a /opt/python-demo "\$HOME/python-demo" 2>/dev/null || true
  fi
  if [ ! -d "\$HOME/.m2/repository/org/junit" ] && [ -d /opt/m2repo ]; then
    mkdir -p "\$HOME/.m2/repository"
    cp -a /opt/m2repo/. "\$HOME/.m2/repository/" 2>/dev/null || true
  fi
fi
EOF
chmod 644 "$R/etc/profile.d/kw-java.sh"

# Also default interactive login shell into ~/java17-demo for immediate mvn clean install!
cat > "$R/home/user/.profile" <<'EOF'
[ -d "$HOME/java17-demo" ] && cd "$HOME/java17-demo"
EOF
chown 1000:1000 "$R/home/user/.profile"

echo "Configuring OpenSSH server..."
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
echo 'user:linux' | chroot "$R" /usr/sbin/chpasswd
if ! grep -q 'kw-sshd' "$R/etc/inittab"; then
  sed -i '/kwbox tty serve/a ::respawn:/usr/local/sbin/kw-sshd' "$R/etc/inittab"
fi

mkdir -p "$R/dev" "$R/proc" "$R/sys" "$R/run" "$R/tmp" "$R/data" "$R/mnt" "$R/usr/lib"
printf 'alpine-java17\n' > "$R/etc/hostname"
printf 'alpinejava17\n' > "$R/usr/lib/kw-distro"
printf 'alpinejava17-3.24.4-jdk17-mvn399-py3-v3\n' > "$R/usr/lib/kw-image"

cat > "$R/etc/motd" <<'EOF'
========================================================================
  Alpine Linux 3.24 (aarch64) · OpenJDK 17 + Maven 3.9.9 + Python 3
  Java 17 demo:  ~/java17-demo  (27 files, 4,001 lines, 27 JUnit 5 tests)
                 Run: mvn clean install && ./run.sh 600
  Python 3 demo: ~/python-demo  (20 files, 2,150 lines, 70+ complex regexes)
                 Run: cd ~/python-demo && python3 -m unittest discover -s tests
                      python3 -m py_analyzer.cli 2500
========================================================================
EOF

rm -rf "$R/var/cache/apk/"* "$R/tmp/"* "$R/run/"* "$R/etc/resolv.conf"
mkdir -p "$R/run/sshd"
touch "$R/etc/resolv.conf"

echo "Unpacked rootfs size:"
du -sh "$R"

echo "Packing /mnt/work/alpine-java17.erofs..."
rm -f /mnt/work/alpine-java17.erofs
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
mkfs.erofs $WFLAG -L kwroot $ZFLAG -T 1766000000 /mnt/work/alpine-java17.erofs "$R"
fsck.erofs /mnt/work/alpine-java17.erofs
ls -lh /mnt/work/alpine-java17.erofs
cp -f /mnt/work/alpine-java17.erofs /mnt/out/alpine-java17.erofs.tmp
mv -f /mnt/out/alpine-java17.erofs.tmp /mnt/out/alpine-java17.erofs
sync
umount /mnt/work
echo "DONE!"
`;

try {
  await runGuest(vm, buildScript, "Build alpine-java17.erofs");
} finally {
  vm.write("poweroff\n");
  await vm.exited.catch(() => {});
  await workDisk.close?.();
}

const stat = fs.statSync(OUT_EROFS);
console.log(`\nBuilt ${OUT_EROFS} (${(stat.size / 1024 / 1024).toFixed(2)} MiB)`);
process.exit(0);
