// Builds Version 2: Rocky Linux 9 (aarch64) enterprise image with RPM/yum/dnf update,
// OpenJDK 21 (java/javac), OpenSSH server, GNOME desktop (Xorg KMS + Mesa virgl + Wayland libs),
// and official Microsoft VS Code (aarch64).
//
// Stage 1: Unpack Rocky 9 base tarball into sparse 12 GiB ext4 staging disk (kept for resume).
// Stage 2: Install CLI/Java/SSH + Mesa/Xorg/GNOME + VS Code RPM, configure kw-init & helpers.
// Stage 3: Pack into distros/rocky9-desktop.erofs (LZ4HC EROFS, lazy Range-streamed in browser).
//
// Run with --probe to only unpack and check dnf transaction sizes without installing.
// Run with --pack-only to skip dnf install and re-pack the existing staging rootfs.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createKernel, directBackend, fetchDistro, nodeFs, openDisk } from "unkernel/node";

const ROOT = path.resolve(import.meta.dirname, "..");
const BUILD_DIR = path.join(ROOT, "build");
const CACHE_DIR = path.join(BUILD_DIR, "cache");
const DISTROS_DIR = path.join(ROOT, "distros");
const WORK_IMG = path.join(BUILD_DIR, "work-rocky9.img");
const TARBALL = path.join(CACHE_DIR, "rocky9-base-aarch64.tar.xz");
const OUT_EROFS = path.join(DISTROS_DIR, "rocky9-desktop.erofs");
const WORK_BYTES = 14n * 1024n * 1024n * 1024n; // 14 GiB sparse staging disk

const PROBE = process.argv.includes("--probe");
const PACK_ONLY = process.argv.includes("--pack-only");
const FROM_EROFS = process.argv.includes("--from-erofs");
const ADD_YUM_TOOLS = process.argv.includes("--add-yum-tools");
const CLI_ONLY = process.argv.includes("--cli-only");
const FRESH = process.argv.includes("--fresh") || FROM_EROFS;

fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.mkdirSync(DISTROS_DIR, { recursive: true });

if (!fs.existsSync(TARBALL)) {
  console.log("Downloading Rocky-9-Container-Base.latest.aarch64.tar.xz...");
  execFileSync(
    "curl",
    [
      "-fsSL",
      "-o",
      TARBALL,
      "https://dl.rockylinux.org/pub/rocky/9/images/aarch64/Rocky-9-Container-Base.latest.aarch64.tar.xz",
    ],
    { stdio: "inherit" },
  );
}

function ensureSparseFile(filePath, bytes) {
  if (FRESH && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  if (fs.existsSync(filePath) && BigInt(fs.statSync(filePath).size) >= bytes) {
    console.log(`Reusing existing staging disk ${filePath}`);
    return false;
  }
  const fd = fs.openSync(filePath, "w");
  fs.closeSync(fd);
  if (process.platform === "win32") {
    try {
      execFileSync("fsutil", ["sparse", "setflag", filePath], { stdio: "ignore" });
    } catch {
      // Non-fatal
    }
  }
  const fd2 = fs.openSync(filePath, "r+");
  fs.ftruncateSync(fd2, Number(bytes));
  fs.closeSync(fd2);
  return true;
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

const isNew = ensureSparseFile(WORK_IMG, WORK_BYTES);
const alpineBase = await fetchDistro("alpine");
const workDisk = await openDisk(WORK_IMG);

console.log("Booting unkernel builder (Alpine 3.24 aarch64, 4 CPUs, 2560 MiB RAM)...");
const vm = await createKernel({
  distro: alpineBase,
  disks: [workDisk],
  memoryMiB: 2560,
  cpus: 4,
  net: directBackend(),
  mounts: {
    "/mnt/cache": nodeFs(CACHE_DIR),
    "/mnt/out": nodeFs(DISTROS_DIR),
  },
});

const mountAndPrepare = `
set -eu
echo "Builder: $(uname -a), CPUs: $(nproc)"
free -m
[ -f /etc/kw-apk-lazy ] && cat /etc/kw-apk-lazy >> /etc/apk/repositories
apk update -q
apk add -q --no-cache e2fsprogs erofs-utils tar xz coreutils

mkdir -p /mnt/work
e2fsck -fy /dev/wdb >/dev/null 2>&1 || true
if ! mount -o noatime /dev/wdb /mnt/work 2>/dev/null; then
  echo "Formatting /dev/wdb as ext4..."
  mkfs.ext4 -q -F /dev/wdb
  mount -o noatime /dev/wdb /mnt/work
fi

R=/mnt/work/root
if [ "${FROM_EROFS ? "1" : "0"}" = "1" ]; then
  echo "Seeding fresh staging root from verified /mnt/out/rocky9-desktop.erofs (userspace fsck.erofs --extract)..."
  sysctl -q -w vm.dirty_ratio=10 vm.dirty_background_ratio=5 2>/dev/null || true
  rm -rf "$R" /mnt/work/src.erofs
  cp /mnt/out/rocky9-desktop.erofs /mnt/work/src.erofs
  sync
  echo 3 > /proc/sys/vm/drop_caches 2>/dev/null || true
  fsck.erofs --extract="$R" --overwrite /mnt/work/src.erofs
  rm -f /mnt/work/src.erofs
  sync
  echo 3 > /proc/sys/vm/drop_caches 2>/dev/null || true
  echo "Seeded."
elif [ ! -x "$R/usr/bin/dnf" ] || [ "${FRESH ? "1" : "0"}" = "1" ]; then
  echo "Extracting Rocky Linux 9 aarch64 OCI archive into /mnt/work/oci..."
  rm -rf "$R" /mnt/work/oci
  mkdir -p "$R" /mnt/work/oci
  tar -xJf /mnt/cache/rocky9-base-aarch64.tar.xz -C /mnt/work/oci
  if [ -f /mnt/work/oci/oci-layout ]; then
    # Pick the largest blob in blobs/sha256 (Rocky 9 Container Base is a single-layer OCI image)
    LAYER=$(ls -S /mnt/work/oci/blobs/sha256/* | head -n 1)
    echo "Extracting OCI rootfs layer: $(basename "$LAYER") ($(ls -lh "$LAYER" | awk '{print $5}'))"
    tar --numeric-owner -xf "$LAYER" -C "$R"
  else
    mv /mnt/work/oci/* "$R/" 2>/dev/null || cp -a /mnt/work/oci/. "$R/"
  fi
  rm -rf /mnt/work/oci
  echo "Extracted."
fi

for d in dev proc sys run; do
  mkdir -p "$R/$d"
done
mountpoint -q "$R/dev" || mount --rbind /dev "$R/dev"
mountpoint -q "$R/proc" || mount -t proc proc "$R/proc"
mountpoint -q "$R/sys" || mount -t sysfs sysfs "$R/sys"
mountpoint -q "$R/run" || mount -t tmpfs tmpfs "$R/run"
mkdir -p "$R/dev/pts" "$R/dev/shm" "$R/tmp" "$R/var/tmp"
chmod 1777 "$R/tmp" "$R/var/tmp" "$R/dev/shm"
cp -f /etc/resolv.conf "$R/etc/resolv.conf"

echo "Rocky release:"
cat "$R/etc/redhat-release"
chroot "$R" /usr/bin/dnf --version | head -n 3
`;

const probeScript = `
set -eu
R=/mnt/work/root
echo "Checking evdev vs libinput and GNOME/Java/VSCode package availability..."
chroot "$R" /usr/bin/dnf repoquery --quiet xorg-x11-drv-evdev xorg-x11-drv-libinput gnome-shell gnome-session-xsession gnome-terminal nautilus gedit gnome-text-editor gdm mesa-dri-drivers mesa-libGL mesa-libEGL xorg-x11-server-Xorg xorg-x11-xinit xrandr java-21-openjdk-devel openssh-server 2>&1 || true

cat > "$R/etc/yum.repos.d/vscode.repo" <<'EOF'
[code]
name=Visual Studio Code
baseurl=https://packages.microsoft.com/yumrepos/vscode
enabled=1
gpgcheck=1
gpgkey=https://packages.microsoft.com/keys/microsoft.asc
EOF

echo "Checking VS Code repo and dnf install sizes..."
chroot "$R" /usr/bin/rpm --import https://packages.microsoft.com/keys/microsoft.asc
chroot "$R" /usr/bin/dnf install --assumeno --setopt=install_weak_deps=False \
  java-21-openjdk-devel openssh-server openssh-clients sudo curl wget git nano \
  procps-ng iproute findutils which passwd dbus-daemon dbus-x11 perl \
  xorg-x11-server-Xorg xorg-x11-drv-libinput xorg-x11-xinit xrandr \
  mesa-dri-drivers mesa-libEGL mesa-libGL vulkan-loader glx-utils libva \
  gnome-shell gnome-session-xsession gnome-terminal nautilus gnome-settings-daemon \
  gnome-control-center adwaita-icon-theme dejavu-sans-fonts dejavu-sans-mono-fonts \
  google-noto-sans-fonts xdg-user-dirs polkit dconf code 2>&1 | tail -n 35 || true
umount -l "$R/run" "$R/sys" "$R/proc" "$R/dev" 2>/dev/null || true
umount /mnt/work 2>/dev/null || true
`;

const installScript = `
set -eu
R=/mnt/work/root

echo "Step A: Update base system (yum/dnf update) and install CLI + Java 21 + OpenSSH..."
DNF_OPTS="-y --allowerasing --setopt=install_weak_deps=False --setopt=tsflags=nodocs --setopt=max_parallel_downloads=8"
chroot "$R" /usr/bin/dnf $DNF_OPTS upgrade
chroot "$R" /usr/bin/dnf $DNF_OPTS install \
  java-21-openjdk-devel \
  openssh-server \
  openssh-clients \
  dnf-plugins-core \
  yum-utils \
  createrepo_c \
  sudo \
  curl \
  wget \
  git \
  nano \
  vim-minimal \
  bash-completion \
  procps-ng \
  iproute \
  findutils \
  which \
  passwd \
  util-linux \
  less \
  tar \
  gzip \
  xz \
  unzip \
  ca-certificates \
  dbus-daemon \
  dbus-x11 \
  dbus-tools \
  perl \
  glibc-langpack-en

${
  CLI_ONLY
    ? 'echo "CLI_ONLY mode: skipping GNOME and VS Code."'
    : `
echo "Step B: Enable Microsoft VS Code RPM repo (aarch64)..."
chroot "$R" /usr/bin/rpm --import https://packages.microsoft.com/keys/microsoft.asc
cat > "$R/etc/yum.repos.d/vscode.repo" <<'EOF'
[code]
name=Visual Studio Code
baseurl=https://packages.microsoft.com/yumrepos/vscode
enabled=1
gpgcheck=1
gpgkey=https://packages.microsoft.com/keys/microsoft.asc
EOF

echo "Step C: Install Xorg + Mesa (virgl GL/GLES) + GNOME desktop + VS Code..."
chroot "$R" /usr/bin/dnf $DNF_OPTS install \
  xorg-x11-server-Xorg \
  xorg-x11-drv-evdev \
  xorg-x11-drv-libinput \
  xorg-x11-xinit \
  xorg-x11-xauth \
  xkeyboard-config \
  mesa-dri-drivers \
  mesa-libEGL \
  mesa-libGL \
  mesa-libgbm \
  vulkan-loader \
  libva \
  gnome-shell \
  gnome-session \
  gnome-session-xsession \
  gnome-terminal \
  nautilus \
  gedit \
  gnome-settings-daemon \
  gnome-control-center \
  gnome-backgrounds \
  gnome-themes-extra \
  adwaita-icon-theme \
  gsettings-desktop-schemas \
  dconf \
  dejavu-sans-fonts \
  dejavu-sans-mono-fonts \
  dejavu-serif-fonts \
  fontconfig \
  xdg-user-dirs \
  xdg-utils \
  polkit \
  at-spi2-core \
  gvfs \
  code

echo "Step D: Install helpful optional X11/GPU utilities and EPEL release (best-effort)..."
chroot "$R" /usr/bin/dnf $DNF_OPTS --skip-broken install \
  xkbcomp setxkbmap xrandr xsetroot glx-utils vulkan-tools xorg-x11-drv-fbdev google-noto-sans-fonts net-tools gnome-session-wayland-session epel-release || true
`
}

echo "Refreshing font cache (if fc-cache installed)..."
[ -x "$R/usr/bin/fc-cache" ] && chroot "$R" /usr/bin/fc-cache -f || true
`;

const configureScript = `
set -eu
R=/mnt/work/root

echo "Creating user 'user' (uid 1000, password 'linux', passwordless sudo)..."
rm -f "$R/etc/.pwd.lock" "$R/etc/passwd.lock" "$R/etc/shadow.lock" "$R/etc/group.lock" "$R/etc/gshadow.lock" "$R/etc/subuid.lock" "$R/etc/subgid.lock"
if ! chroot "$R" id user >/dev/null 2>&1; then
  chroot "$R" /usr/sbin/useradd -m -u 1000 -s /bin/bash -G wheel,video,audio,input user
else
  chroot "$R" /usr/sbin/usermod -aG wheel,video,audio,input user
fi
echo 'user:linux' | chroot "$R" /usr/sbin/chpasswd
mkdir -p "$R/etc/sudoers.d"
echo 'user ALL=(ALL) NOPASSWD: ALL' > "$R/etc/sudoers.d/kw-user"
chmod 440 "$R/etc/sudoers.d/kw-user"

echo "Configuring Java environment & shell rc..."
cat > "$R/etc/profile.d/kw-java.sh" <<'EOF'
if [ -d /usr/lib/jvm/java-21-openjdk ]; then
  export JAVA_HOME=/usr/lib/jvm/java-21-openjdk
  case ":$PATH:" in
    *":$JAVA_HOME/bin:"*) ;;
    *) export PATH="$JAVA_HOME/bin:$PATH" ;;
  esac
fi
export LANG=en_US.UTF-8
EOF
chmod 644 "$R/etc/profile.d/kw-java.sh"

# Ensure interactive bash shells source /usr/lib/kw/shrc
if ! grep -q '/usr/lib/kw/shrc' "$R/etc/bashrc" 2>/dev/null; then
  printf '\n[ -r /usr/lib/kw/shrc ] && . /usr/lib/kw/shrc\n' >> "$R/etc/bashrc"
fi

echo "Configuring OpenSSH server (port 22, user/linux, auto-started)..."
mkdir -p "$R/etc/ssh/sshd_config.d" "$R/run/sshd" "$R/var/empty/sshd" "$R/home/user/.ssh"
chmod 711 "$R/var/empty/sshd"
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
UsePAM no
Subsystem sftp internal-sftp
HostKey /etc/ssh/ssh_host_ed25519_key
HostKey /etc/ssh/ssh_host_ecdsa_key
EOF
chmod 600 "$R/etc/ssh/sshd_config.d/90-unkernel.conf"

cat > "$R/usr/local/sbin/kw-sshd" <<'EOF'
#!/bin/bash
set -e
mkdir -p /run/sshd /var/empty/sshd
[ -f /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -f /etc/ssh/ssh_host_ed25519_key -N ""
[ -f /etc/ssh/ssh_host_ecdsa_key ] || ssh-keygen -q -t ecdsa -b 256 -f /etc/ssh/ssh_host_ecdsa_key -N ""
exec /usr/sbin/sshd -D -e
EOF
chmod 755 "$R/usr/local/sbin/kw-sshd"

echo "Configuring self-contained /etc/X11/rocky-kms.conf (modesetting + glamor + evdev, isolated from 10-kw-fb.conf)..."
mkdir -p "$R/etc/X11/rocky-empty.d"
cat > "$R/etc/X11/rocky-kms.conf" <<'EOF'
Section "ServerFlags"
    Option "AutoAddDevices" "false"
    Option "AutoAddGPU" "false"
    Option "DontVTSwitch" "true"
EndSection

Section "Device"
    Identifier "kms"
    Driver "modesetting"
    Option "kmsdev" "/dev/dri/card0"
    Option "AccelMethod" "glamor"
    Option "SWcursor" "true"
EndSection

Section "Screen"
    Identifier "kms"
    Device "kms"
EndSection

Section "InputDevice"
    Identifier "kwinput keyboard"
    Driver "evdev"
    Option "Device" "/dev/input/event0"
    Option "XkbRules" "evdev"
    Option "XkbModel" "pc105"
    Option "XkbLayout" "us"
EndSection

Section "InputDevice"
    Identifier "kwinput tablet"
    Driver "evdev"
    Option "Device" "/dev/input/event2"
EndSection

Section "InputDevice"
    Identifier "kwinput mouse"
    Driver "evdev"
    Option "Device" "/dev/input/event1"
EndSection

Section "ServerLayout"
    Identifier "kms"
    Screen 0 "kms"
    InputDevice "kwinput keyboard" "CoreKeyboard"
    InputDevice "kwinput tablet" "CorePointer"
    InputDevice "kwinput mouse" "SendCoreEvents"
EndSection
EOF

cat > "$R/etc/X11/rocky-fb.conf" <<'EOF'
Section "ServerFlags"
    Option "AutoAddDevices" "false"
    Option "DontVTSwitch" "true"
EndSection

Section "Device"
    Identifier "kwfb"
    Driver "fbdev"
EndSection

Section "Screen"
    Identifier "kwfb"
    Device "kwfb"
EndSection

Section "InputDevice"
    Identifier "kwinput keyboard"
    Driver "evdev"
    Option "Device" "/dev/input/event0"
    Option "XkbRules" "evdev"
    Option "XkbModel" "pc105"
    Option "XkbLayout" "us"
EndSection

Section "InputDevice"
    Identifier "kwinput tablet"
    Driver "evdev"
    Option "Device" "/dev/input/event2"
EndSection

Section "InputDevice"
    Identifier "kwinput mouse"
    Driver "evdev"
    Option "Device" "/dev/input/event1"
EndSection

Section "ServerLayout"
    Identifier "kwfb"
    Screen 0 "kwfb"
    InputDevice "kwinput keyboard" "CoreKeyboard"
    InputDevice "kwinput tablet" "CorePointer"
    InputDevice "kwinput mouse" "SendCoreEvents"
EndSection
EOF

echo "Creating start-gnome and code-browser wrapper scripts..."
cat > "$R/usr/local/bin/start-gnome" <<'EOF'
#!/bin/bash
set -e
if [ "$(id -u)" = "0" ]; then
  exec sudo -u user -H /usr/local/bin/start-gnome "$@"
fi

export XDG_RUNTIME_DIR="/tmp/runtime-$(id -u)"
mkdir -p "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"

# Ensure system dbus is up
if [ ! -S /run/dbus/system_bus_socket ]; then
  sudo mkdir -p /run/dbus
  sudo dbus-daemon --system --fork 2>/dev/null || true
fi

# Clean stale lock if Xorg isn't running
if [ ! -S /tmp/.X11-unix/X0 ] || ! pgrep -x Xorg >/dev/null; then
  sudo rm -f /tmp/.X0-lock /tmp/.X11-unix/X0
  XFLAGS="-seat seat1 -sharevts -novtswitch -nolisten tcp -configdir /etc/X11/rocky-empty.d"
  if [ -e /dev/dri/card0 ]; then
    echo "Starting Xorg KMS + glamor (virgl GPU -> WebGL2)..."
    sudo sh -c "/usr/libexec/Xorg :0 -config rocky-kms.conf $XFLAGS >/tmp/Xorg.kms.out 2>&1 &"
  else
    echo "No /dev/dri/card0 — starting Xorg fbdev..."
    sudo sh -c "/usr/libexec/Xorg :0 -config rocky-fb.conf $XFLAGS >/tmp/Xorg.kms.out 2>&1 &"
  fi
  i=0
  while [ ! -S /tmp/.X11-unix/X0 ]; do
    i=$((i + 1))
    if [ $i -gt 60 ] || { [ $i -gt 4 ] && ! pgrep -x Xorg >/dev/null; }; then
      echo "Xorg KMS did not stay up; retrying with fbdev..."
      tail -n 15 /var/log/Xorg.0.log /tmp/Xorg.kms.out 2>/dev/null || true
      sudo rm -f /tmp/.X0-lock /tmp/.X11-unix/X0
      sudo sh -c "/usr/libexec/Xorg :0 -config rocky-fb.conf $XFLAGS >/tmp/Xorg.kms.out 2>&1 &"
      sleep 2
      break
    fi
    sleep 0.5
  done
  sleep 0.5
fi

if ! pgrep -x Xorg >/dev/null; then
  echo "Xorg failed to start:"
  tail -n 30 /var/log/Xorg.0.log /tmp/Xorg.kms.out 2>/dev/null || true
  exit 1
fi

export DISPLAY=:0
export XDG_SESSION_TYPE=x11
export XDG_CURRENT_DESKTOP=GNOME
export GDK_BACKEND=x11
export QT_QPA_PLATFORM=xcb
export CLUTTER_BACKEND=x11
export MUTTER_DEBUG_ENABLE_ATOMIC_KMS=0
export GNOME_SHELL_SESSION_MODE=user
export LIBGL_DRI3_DISABLE=1
unset WAYLAND_DISPLAY

# Keep X resolution synced with browser canvas hotplug events
perl -MSocket -e '
socket(my $s, 16, SOCK_DGRAM, 15) or exit 0;
bind($s, pack("S S L L", 16, 0, 0, 1)) or exit 0;
while (defined recv($s, my $m, 8192, 0)) {
  my %e = map { split /=/, $_, 2 } grep { /=/ } split /\\0/, $m;
  next unless ($e{SUBSYSTEM} // "") eq "drm" && ($e{HOTPLUG} // "") eq "1";
  for my $o (map { /^(\\S+) connected/ ? $1 : () } \`xrandr 2>/dev/null\`) {
    system("xrandr", "--output", $o, "--auto");
  }
}
' >/dev/null 2>&1 &
FOLLOW_PID=$!
trap 'kill $FOLLOW_PID 2>/dev/null || true' EXIT

# Pre-seed GNOME settings (dark theme, no screen lock, no animations for crisp speed)
dbus-run-session -- bash -lc '
  gsettings set org.gnome.desktop.interface enable-animations false 2>/dev/null || true
  gsettings set org.gnome.desktop.screensaver lock-enabled false 2>/dev/null || true
  gsettings set org.gnome.desktop.session idle-delay 0 2>/dev/null || true
  gsettings set org.gnome.desktop.wm.preferences button-layout "appmenu:minimize,maximize,close" 2>/dev/null || true
  echo "Launching GNOME Shell on :0..."
  exec gnome-shell --x11 --replace --mode=user > >(tee /tmp/gnome.log) 2>&1
'
EOF
chmod 755 "$R/usr/local/bin/start-gnome"

# Wrapper so 'code' works cleanly without setuid chrome-sandbox / GPU-sandbox inside Wasm VM
if [ -x "$R/usr/share/code/bin/code" ] || [ -x "$R/usr/bin/code" ]; then
  cat > "$R/usr/local/bin/code" <<'EOF'
#!/bin/bash
exec /usr/bin/code --no-sandbox --disable-gpu-sandbox --disable-dev-shm-usage "$@"
EOF
  chmod 755 "$R/usr/local/bin/code"
fi

# Desktop shortcut for VS Code + patch .desktop to use our flags
if [ -f "$R/usr/share/applications/code.desktop" ]; then
  sed -i 's|^Exec=/usr/share/code/code |Exec=/usr/local/bin/code |g' "$R/usr/share/applications/code.desktop"
  mkdir -p "$R/home/user/Desktop"
  cp "$R/usr/share/applications/code.desktop" "$R/home/user/Desktop/"
  chmod 755 "$R/home/user/Desktop/code.desktop"
  chown -R 1000:1000 "$R/home/user/Desktop"
fi

# Poweroff/reboot helpers for kw-init (so unkernel shuts down cleanly without systemd)
cat > "$R/usr/local/sbin/poweroff" <<'EOF'
#!/bin/sh
[ "$(id -u)" = 0 ] || exec sudo -n "$0" "$@"
exec kill -USR1 1
EOF
cat > "$R/usr/local/sbin/reboot" <<'EOF'
#!/bin/sh
[ "$(id -u)" = 0 ] || exec sudo -n "$0" "$@"
exec kill -USR2 1
EOF
cat > "$R/usr/local/sbin/halt" <<'EOF'
#!/bin/sh
[ "$(id -u)" = 0 ] || exec sudo -n "$0" "$@"
exec kill -USR1 1
EOF
chmod 755 "$R/usr/local/sbin/poweroff" "$R/usr/local/sbin/reboot" "$R/usr/local/sbin/halt"

# PID 1 kw-init (modeled directly on unkernel's Debian kw-init, with dbus + sshd + optional kw.desktop=gnome)
cat > "$R/usr/local/sbin/kw-init" <<'EOF'
#!/bin/bash
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin
if [ $$ != 1 ]; then
  echo "kw-init: not PID 1" >&2
  exit 1
fi

/usr/lib/kw/rc
/usr/lib/kw/welcome
/usr/lib/kw/net background

# Generate machine-id once (persisted in overlay)
if [ ! -s /etc/machine-id ]; then
  read -r id < /proc/sys/kernel/random/uuid && echo "\${id//-/}" > /etc/machine-id
fi
mkdir -p /var/lib/dbus /run/dbus
[ -e /var/lib/dbus/machine-id ] || ln -sf /etc/machine-id /var/lib/dbus/machine-id

# Start system D-Bus
if [ -x /usr/bin/dbus-daemon ] && [ ! -S /run/dbus/system_bus_socket ]; then
  rm -f /run/dbus/pid
  /usr/bin/dbus-daemon --system --fork 2>/dev/null || true
fi

action=
trap 'action=poweroff' USR1
trap 'action=reboot' USR2
: > /run/kw-init
export HOME=/root
cd /root

declare -A role started
console() { setsid -c /usr/bin/kwbox tty login <>/dev/hvc0 >&0 2>&0 & role[$!]=console; started[$!]=$SECONDS; }
kwtty()   { { /usr/lib/kw/net wait 2>/dev/null; exec /usr/bin/kwbox tty serve; } </dev/null & role[$!]=kwtty; started[$!]=$SECONDS; }
sshd_fn() { { /usr/lib/kw/net wait 2>/dev/null; exec /usr/local/sbin/kw-sshd; } </dev/null >/tmp/sshd.log 2>&1 & role[$!]=sshd_fn; started[$!]=$SECONDS; }

console
kwtty
sshd_fn

while [ -z "$action" ]; do
  pid=
  wait -n -p pid || true
  [ -n "$pid" ] && [ -n "\${role[$pid]-}" ] || continue
  r=\${role[$pid]}
  [ $((SECONDS - started[$pid])) -ge 1 ] || sleep 1
  unset "role[$pid]" "started[$pid]"
  [ -n "$action" ] || $r
done

trap '' USR1 USR2
exec 3>&2 2>/dev/null
kill -TERM -1
sleep 0.3
kill -KILL -1
wait
/usr/lib/kw/shutdown 2>&3
exec /run/kw-lower/bin/busybox "$action" -f 2>&3
EOF
chmod 755 "$R/usr/local/sbin/kw-init"

echo "Tuning /etc/dnf/dnf.conf for IPv4 Wasm networking and fast metadata caching..."
ensure_dnf_opt() {
  local key="$1" val="$2" file="$R/etc/dnf/dnf.conf"
  if grep -qE "^[[:space:]]*\${key}=" "$file"; then
    sed -i -E "s|^[[:space:]]*\${key}=.*|\${key}=\${val}|" "$file"
  else
    printf '%s=%s\n' "$key" "$val" >> "$file"
  fi
}
ensure_dnf_opt ip_resolve 4
ensure_dnf_opt max_parallel_downloads 8
ensure_dnf_opt metadata_expire 24h
ensure_dnf_opt retries 5
ensure_dnf_opt timeout 30
if [ -f "$R/etc/yum.repos.d/vscode.repo" ] && ! grep -q '^metadata_expire=' "$R/etc/yum.repos.d/vscode.repo"; then
  printf 'metadata_expire=48h\n' >> "$R/etc/yum.repos.d/vscode.repo"
fi

# Keep EPEL installed for 1-click enabling without slowing default yum metadata parsing
for ef in "$R/etc/yum.repos.d/epel.repo" "$R/etc/yum.repos.d/epel-testing.repo" "$R/etc/yum.repos.d/epel-cisco-openh264.repo"; do
  [ -f "$ef" ] && sed -i 's/^enabled=1/enabled=0/' "$ef"
done

echo "Ensuring mount points and unkernel distro metadata..."
mkdir -p "$R/dev" "$R/proc" "$R/sys" "$R/run" "$R/tmp" "$R/data" "$R/mnt" "$R/usr/lib"
printf 'rocky9\n' > "$R/etc/hostname"
printf '${CLI_ONLY ? "rocky9cli" : "rocky9"}\n' > "$R/usr/lib/kw-distro"
printf '${CLI_ONLY ? "rocky9cli" : "rocky9"}-el9-jdk21-v2\n' > "$R/usr/lib/kw-image"

cat > "$R/etc/motd" <<'EOF'
====================================================================
  Rocky Linux 9 (aarch64) on Linux 7.3.8 WebAssembly Kernel
  Preinstalled: OpenJDK 21, OpenSSH, yum/dnf (RPM)${CLI_ONLY ? "" : ", GNOME, VS Code"}
  SSH login: user / linux  (run 'passwd' to change)
  Updates:   sudo yum update
${CLI_ONLY ? "" : "  Desktop:   start-gnome   (then launch VS Code with 'code' or menu)\n"}====================================================================
EOF

echo "Warming dnf metadata cache (keeps first yum install fast) and removing RPM downloads..."
chroot "$R" /usr/bin/dnf -y makecache --setopt=metadata_expire=24h || true
chroot "$R" /usr/bin/dnf clean packages
rm -rf "$R/tmp/"* "$R/var/tmp/"* "$R/run/"* "$R/etc/machine-id" "$R/etc/resolv.conf" "$R/var/lib/rpm/.rpm.lock"
touch "$R/etc/resolv.conf"
mkdir -p "$R/run/sshd" "$R/run/dbus"

echo "Unmounting pseudo-filesystems..."
umount -l "$R/run" "$R/sys" "$R/proc" "$R/dev" 2>/dev/null || true

echo "Unpacked Rocky 9 rootfs size:"
du -sh "$R"

OUT_NAME="${CLI_ONLY ? "rocky9-cli.erofs" : "rocky9-desktop.erofs"}"
echo "Packing /mnt/work/$OUT_NAME (EROFS lz4hc,9, 128 KiB clusters)..."
rm -f "/mnt/work/$OUT_NAME"
mkfs.erofs --help 2>&1 | grep -q -- '--workers' && WFLAG="--workers=$(nproc)" || WFLAG=""
mkfs.erofs -d0 $WFLAG -L kwroot -zlz4hc,9 -C131072 -T 1766000000 "/mnt/work/$OUT_NAME" "$R"

echo "Checking EROFS integrity..."
fsck.erofs "/mnt/work/$OUT_NAME"
ls -lh "/mnt/work/$OUT_NAME"

echo "Copying $OUT_NAME to host distros/ via 9p..."
cp -f "/mnt/work/$OUT_NAME" "/mnt/out/$OUT_NAME.tmp"
mv -f "/mnt/out/$OUT_NAME.tmp" "/mnt/out/$OUT_NAME"
sync
umount /mnt/work
echo "DONE!"
`;

try {
  await runGuest(vm, mountAndPrepare, "Prepare staging disk & unpack Rocky 9");
  if (PROBE) {
    await runGuest(vm, probeScript, "Probe Rocky 9 dnf packages & sizes");
  } else {
    if (ADD_YUM_TOOLS) {
      await runGuest(
        vm,
        `set -eu
R=/mnt/work/root
chroot "$R" /usr/bin/dnf -y --allowerasing --setopt=install_weak_deps=False --setopt=tsflags=nodocs --setopt=max_parallel_downloads=8 --setopt=ip_resolve=4 install dnf-plugins-core yum-utils createrepo_c
chroot "$R" /usr/bin/dnf -y --setopt=install_weak_deps=False --setopt=tsflags=nodocs install epel-release || true
`,
        "Install dnf-plugins-core, yum-utils, createrepo_c, epel-release",
      );
    } else if (!PACK_ONLY && !FROM_EROFS) {
      await runGuest(vm, installScript, "Install Rocky 9 packages via dnf");
    }
    await runGuest(vm, configureScript, "Configure Rocky 9 & pack EROFS");
  }
} finally {
  vm.write("poweroff\n");
  await vm.exited.catch(() => {});
  await workDisk.close?.();
}

if (!PROBE) {
  const outPath = CLI_ONLY ? path.join(DISTROS_DIR, "rocky9-cli.erofs") : OUT_EROFS;
  const st = fs.statSync(outPath);
  console.log(`\nBuilt ${outPath} (${(st.size / 1024 / 1024).toFixed(2)} MiB)`);
}
