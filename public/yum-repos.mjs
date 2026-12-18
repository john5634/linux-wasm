// Yum / DNF repository manager dialog for Rocky Linux 9 (runs over unkernel vm.exec / vm.spawn).
// Uses JSON over stdin to python3 (no shell interpolation of user URLs, repo IDs, or .repo contents).

const PY_LIST_REPOS = `
import configparser, glob, json, os

repos = []
for path in sorted(glob.glob('/etc/yum.repos.d/*.repo')):
    cp = configparser.ConfigParser(interpolation=None)
    try:
        cp.read(path, encoding='utf-8')
    except Exception as e:
        repos.append({'id': os.path.basename(path), 'name': f'Parse error: {e}', 'enabled': False, 'url': '', 'file': path, 'invalid': True})
        continue
    for sec in cp.sections():
        raw_en = str(cp.get(sec, 'enabled', fallback='1')).strip().lower()
        enabled = raw_en in ('1', 'true', 'yes', 'on')
        url = (cp.get(sec, 'baseurl', fallback='') or cp.get(sec, 'mirrorlist', fallback='') or cp.get(sec, 'metalink', fallback='')).strip().splitlines()[0] if any(cp.has_option(sec, k) for k in ('baseurl','mirrorlist','metalink')) else ''
        repos.append({
            'id': sec,
            'name': cp.get(sec, 'name', fallback=sec).strip(),
            'enabled': enabled,
            'url': url,
            'gpgcheck': str(cp.get(sec, 'gpgcheck', fallback='1')).strip().lower() in ('1', 'true', 'yes', 'on'),
            'file': path,
            'invalid': False,
        })

files = sorted(glob.glob('/etc/yum.repos.d/*.repo')) + ['/etc/dnf/dnf.conf']
print(json.dumps({'repos': repos, 'files': files}))
`;

const PY_TOGGLE_REPO = `
import json, re, subprocess, sys

req = json.load(sys.stdin)
rid = req['id']
enable = bool(req['enable'])
if not re.fullmatch(r'[A-Za-z0-9._-]+', rid):
    sys.stderr.write('Invalid repo id\\n')
    sys.exit(2)

# Prefer dnf config-manager when available; fall back to editing the matching .repo file directly
r = subprocess.run(['dnf', 'config-manager', '--set-enabled' if enable else '--set-disabled', rid], capture_output=True, text=True)
if r.returncode == 0:
    print((r.stdout or '').strip() or f"{'Enabled' if enable else 'Disabled'} {rid}")
    sys.exit(0)

# Fallback: update enabled= inside the repo section preserving comments/other keys
import glob
for path in sorted(glob.glob('/etc/yum.repos.d/*.repo')):
    with open(path, 'r', encoding='utf-8') as f:
        lines = f.readlines()
    in_sec = False
    found_sec = False
    set_key = False
    out = []
    for line in lines:
        m = re.match(r'^\\s*\\[([^\\]]+)\\]\\s*$', line)
        if m:
            if in_sec and not set_key:
                out.append(f"enabled={'1' if enable else '0'}\\n")
                set_key = True
            in_sec = (m.group(1).strip() == rid)
            if in_sec:
                found_sec = True
            out.append(line)
            continue
        if in_sec and re.match(r'^\\s*enabled\\s*=', line):
            out.append(f"enabled={'1' if enable else '0'}\\n")
            set_key = True
            continue
        out.append(line)
    if in_sec and not set_key:
        out.append(f"enabled={'1' if enable else '0'}\\n")
    if found_sec:
        with open(path, 'w', encoding='utf-8') as f:
            f.writelines(out)
        print(f"{'Enabled' if enable else 'Disabled'} {rid} in {path}")
        sys.exit(0)

sys.stderr.write(f'Repo {rid} not found\\n' + (r.stderr or ''))
sys.exit(1)
`;

const PY_WRITE_FILE = `
import json, os, re, sys

req = json.load(sys.stdin)
path = req['path']
content = req['content']
if path != '/etc/dnf/dnf.conf':
    if not re.fullmatch(r'/etc/yum\\.repos\\.d/[A-Za-z0-9._-]+\\.repo', path):
        sys.stderr.write('Path must be /etc/yum.repos.d/<name>.repo or /etc/dnf/dnf.conf\\n')
        sys.exit(2)
os.makedirs(os.path.dirname(path), exist_ok=True)
if content and not content.endswith('\\n'):
    content += '\\n'
with open(path, 'w', encoding='utf-8') as f:
    f.write(content)
os.chmod(path, 0o644)
print(f'Saved {path} ({len(content.encode("utf-8"))} bytes)')
`;

const PY_READ_FILE = `
import json, re, sys

req = json.load(sys.stdin)
path = req['path']
if path != '/etc/dnf/dnf.conf' and not re.fullmatch(r'/etc/yum\\.repos\\.d/[A-Za-z0-9._-]+\\.repo', path):
    sys.stderr.write('Disallowed path\\n')
    sys.exit(2)
with open(path, 'r', encoding='utf-8', errors='replace') as f:
    sys.stdout.write(f.read())
`;

const PY_DELETE_FILE = `
import json, os, re, sys

req = json.load(sys.stdin)
path = req['path']
if not re.fullmatch(r'/etc/yum\\.repos\\.d/[A-Za-z0-9._-]+\\.repo', path):
    sys.stderr.write('Can only delete /etc/yum.repos.d/<name>.repo files\\n')
    sys.exit(2)
os.remove(path)
print(f'Deleted {path}')
`;

const PY_TRUST_CA = `
import json, os, re, shutil, subprocess, sys

req = json.load(sys.stdin)
rel = str(req['name'] or '').strip().lstrip('/')
if not rel or '..' in rel.split('/'):
    sys.stderr.write('Invalid certificate path\\n')
    sys.exit(2)
src = '/mnt/vault/' + rel
if not os.path.isfile(src):
    sys.stderr.write(f'Not found: {src} (upload it via the Files panel first)\\n')
    sys.exit(1)
base = re.sub(r'[^A-Za-z0-9._-]', '_', os.path.basename(src))
if not base.endswith(('.crt', '.pem')):
    base += '.crt'
dst = '/etc/pki/ca-trust/source/anchors/' + base
shutil.copyfile(src, dst)
os.chmod(dst, 0o644)
r = subprocess.run(['update-ca-trust', 'extract'], capture_output=True, text=True)
if r.returncode != 0:
    sys.stderr.write(r.stderr or 'update-ca-trust failed\\n')
    sys.exit(r.returncode)
print(f'Trusted {dst} and refreshed system CA store.')
`;

export function createYumRepoManager({ getVm, getWispConfig, setWispConfig, logToTerminal }) {
  const $ = (id) => document.getElementById(id);

  const dialog = $("repos-dialog");
  const closeBtn = $("repos-close-btn");
  const lanCheck = $("repos-lan-check");
  const searchInput = $("repo-search");
  const showDebugCheck = $("repo-show-debug");
  const listEl = $("repos-list");
  const crbBtn = $("repo-crb-btn");
  const epelBtn = $("repo-epel-btn");
  const makecacheBtn = $("repo-makecache-btn");
  const reloadBtn = $("repo-reload-btn");
  const quickPkgInput = $("repo-quick-pkg");
  const quickInstallBtn = $("repo-quick-install-btn");

  const importUrlInput = $("repo-import-url");
  const importBtn = $("repo-import-btn");
  const addIdInput = $("repo-add-id");
  const addNameInput = $("repo-add-name");
  const addUrlType = $("repo-add-urltype");
  const addUrlInput = $("repo-add-url");
  const addGpgKeyInput = $("repo-add-gpgkey");
  const addEnabledCheck = $("repo-add-enabled");
  const addGpgCheck = $("repo-add-gpgcheck");
  const addNoSslCheck = $("repo-add-nossl");
  const addBtn = $("repo-add-btn");
  const localDirInput = $("repo-local-dir");
  const localBtn = $("repo-local-btn");
  const caPathInput = $("repo-ca-path");
  const caBtn = $("repo-ca-btn");

  const fileSelect = $("repo-file-select");
  const fileNewBtn = $("repo-file-new-btn");
  const fileSaveBtn = $("repo-file-save-btn");
  const fileDelBtn = $("repo-file-del-btn");
  const fileEditor = $("repo-file-editor");
  const logEl = $("repo-log");

  let repos = [];
  let repoFiles = [];
  let busy = false;

  function setLog(text, { append = false } = {}) {
    if (append) logEl.textContent += text;
    else logEl.textContent = text;
    logEl.scrollTop = logEl.scrollHeight;
  }

  function setBusy(next) {
    busy = next;
    for (const btn of [crbBtn, epelBtn, makecacheBtn, reloadBtn, quickInstallBtn, importBtn, addBtn, localBtn, caBtn, fileSaveBtn, fileDelBtn]) {
      btn.disabled = next;
    }
  }

  function requireVm() {
    const vm = getVm();
    if (!vm) throw new Error("No VM is running.");
    return vm;
  }

  async function runPy(script, payload, timeout = 30_000) {
    const vm = requireVm();
    const res = await vm.exec("python3", ["-c", script], {
      user: "root",
      input: payload === undefined ? "" : JSON.stringify(payload),
      timeout,
    });
    if (res.exitCode !== 0) {
      throw new Error((res.stderr || res.stdout || `exit ${res.exitCode}`).trim());
    }
    return res.stdout;
  }

  async function runStream(cmd, args, label) {
    const vm = requireVm();
    setLog(`$ ${cmd} ${args.join(" ")}\n`);
    const proc = await vm.spawn(cmd, args, { user: "root", pty: false });
    const dec = new TextDecoder();
    const pump = async (stream) => {
      const reader = stream.getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const txt = dec.decode(value, { stream: true });
        // Keep the last ~16 KiB in the dialog log box so huge dnf output stays snappy
        const next = (logEl.textContent + txt).slice(-16384);
        logEl.textContent = next;
        logEl.scrollTop = logEl.scrollHeight;
      }
    };
    await Promise.all([pump(proc.stdout), pump(proc.stderr)]);
    const end = await proc.ended;
    setLog(`\n[${label}: exit ${end.code}]\n`, { append: true });
    if (end.code !== 0) throw new Error(`${label} failed (exit ${end.code})`);
  }

  function switchTab(name) {
    for (const b of dialog.querySelectorAll("[data-rtab]")) {
      b.classList.toggle("active", b.dataset.rtab === name);
    }
    for (const pane of dialog.querySelectorAll(".rtab-pane")) {
      pane.classList.toggle("hidden", pane.id !== `rtab-${name}`);
    }
  }
  for (const b of dialog.querySelectorAll("[data-rtab]")) {
    b.addEventListener("click", () => switchTab(b.dataset.rtab));
  }

  function renderRepos() {
    const q = searchInput.value.trim().toLowerCase();
    const showDebug = showDebugCheck.checked;
    listEl.textContent = "";

    const filtered = repos.filter((r) => {
      if (!showDebug && !r.enabled && /-(debuginfo|source|devel)$/.test(r.id)) return false;
      if (!q) return true;
      return r.id.toLowerCase().includes(q) || r.name.toLowerCase().includes(q) || r.url.toLowerCase().includes(q);
    });

    if (!filtered.length) {
      const empty = document.createElement("div");
      empty.className = "files-empty small";
      empty.textContent = repos.length ? "No repositories match your filter." : "No .repo files found in /etc/yum.repos.d/.";
      listEl.appendChild(empty);
      return;
    }

    for (const r of filtered) {
      const row = document.createElement("div");
      row.className = "repo-row";

      const info = document.createElement("div");
      info.className = "repo-row-info";
      const idEl = document.createElement("div");
      idEl.className = "repo-row-id";
      idEl.textContent = r.id;
      info.appendChild(idEl);

      const meta = document.createElement("div");
      meta.className = "repo-row-meta";
      const shortFile = r.file.split("/").pop();
      meta.textContent = `${r.name} · ${shortFile}${r.url ? ` · ${r.url}` : ""}`;
      meta.title = `${r.file}\n${r.url}`;
      info.appendChild(meta);
      row.appendChild(info);

      const actions = document.createElement("div");
      actions.className = "repo-row-actions";

      const pill = document.createElement("span");
      pill.className = r.invalid ? "pill warn" : r.enabled ? "pill ok" : "pill";
      pill.textContent = r.invalid ? "error" : r.enabled ? "enabled" : "disabled";
      actions.appendChild(pill);

      if (!r.invalid) {
        const tog = document.createElement("button");
        tog.className = "btn-icon";
        tog.type = "button";
        tog.textContent = r.enabled ? "Disable" : "Enable";
        tog.disabled = busy;
        tog.addEventListener("click", async () => {
          await withBusy(async () => {
            setLog(`${r.enabled ? "Disabling" : "Enabling"} ${r.id}…`);
            const out = await runPy(PY_TOGGLE_REPO, { id: r.id, enable: !r.enabled });
            setLog(out.trim());
            await refresh();
          });
        });
        actions.appendChild(tog);
      }

      const ed = document.createElement("button");
      ed.className = "btn-icon";
      ed.type = "button";
      ed.textContent = "Edit";
      ed.addEventListener("click", async () => {
        fileSelect.value = r.file;
        switchTab("edit");
        await loadSelectedFile();
      });
      actions.appendChild(ed);

      row.appendChild(actions);
      listEl.appendChild(row);
    }
  }

  function renderFileSelect(keep) {
    const prev = keep || fileSelect.value;
    fileSelect.textContent = "";
    for (const f of repoFiles) {
      const opt = document.createElement("option");
      opt.value = f;
      opt.textContent = f;
      fileSelect.appendChild(opt);
    }
    if (prev && repoFiles.includes(prev)) fileSelect.value = prev;
    fileDelBtn.disabled = busy || fileSelect.value === "/etc/dnf/dnf.conf" || !fileSelect.value;
  }

  async function loadSelectedFile() {
    const p = fileSelect.value;
    fileDelBtn.disabled = busy || p === "/etc/dnf/dnf.conf" || !p;
    if (!p) {
      fileEditor.value = "";
      return;
    }
    try {
      fileEditor.value = await runPy(PY_READ_FILE, { path: p });
      setLog(`Loaded ${p}`);
    } catch (e) {
      setLog(`Read failed: ${e.message}`);
    }
  }

  async function refresh() {
    try {
      const out = await runPy(PY_LIST_REPOS);
      const data = JSON.parse(out);
      repos = data.repos || [];
      repoFiles = data.files || [];
      renderRepos();
      renderFileSelect();
      if (!fileEditor.value && repoFiles.length) {
        await loadSelectedFile();
      }
      const hasEpel = repos.some((r) => r.id === "epel");
      epelBtn.textContent = hasEpel ? "Enable EPEL 9" : "Install EPEL 9";
    } catch (e) {
      listEl.textContent = "";
      const err = document.createElement("div");
      err.className = "files-empty small";
      err.textContent = `Could not inspect repos: ${e.message}`;
      listEl.appendChild(err);
      setLog(`Error: ${e.message}`);
    }
  }

  async function withBusy(fn) {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setLog(`Error: ${e?.message || e}`, { append: logEl.textContent.length > 0 && !logEl.textContent.endsWith("\n") ? false : true });
      if (!logEl.textContent.includes(String(e?.message || e))) setLog(`Error: ${e?.message || e}`);
    } finally {
      setBusy(false);
      renderRepos();
      fileDelBtn.disabled = fileSelect.value === "/etc/dnf/dnf.conf" || !fileSelect.value;
    }
  }

  closeBtn.addEventListener("click", () => dialog.close());
  searchInput.addEventListener("input", renderRepos);
  showDebugCheck.addEventListener("change", renderRepos);
  fileSelect.addEventListener("change", loadSelectedFile);
  reloadBtn.addEventListener("click", () => withBusy(async () => { setLog("Reloading…"); await refresh(); setLog(`Loaded ${repos.length} repositories.`); }));

  lanCheck.addEventListener("change", async () => {
    try {
      await setWispConfig({ allowPrivateIps: lanCheck.checked });
      setLog(`Local proxy private/LAN IP access ${lanCheck.checked ? "ENABLED" : "DISABLED"}.`);
    } catch (e) {
      lanCheck.checked = !lanCheck.checked;
      setLog(`Failed to update proxy config: ${e.message}`);
    }
  });

  crbBtn.addEventListener("click", () => withBusy(async () => {
    const out = await runPy(PY_TOGGLE_REPO, { id: "crb", enable: true });
    setLog(out.trim());
    await refresh();
  }));

  epelBtn.addEventListener("click", () => withBusy(async () => {
    const hasEpel = repos.some((r) => r.id === "epel");
    if (hasEpel) {
      const out = await runPy(PY_TOGGLE_REPO, { id: "epel", enable: true });
      setLog(out.trim());
    } else {
      await runStream("dnf", ["install", "-y", "epel-release"], "install epel-release");
    }
    await refresh();
  }));

  makecacheBtn.addEventListener("click", () => withBusy(async () => {
    await runStream("dnf", ["makecache", "--refresh"], "dnf makecache");
  }));

  quickInstallBtn.addEventListener("click", () => withBusy(async () => {
    const pkgs = quickPkgInput.value.trim().split(/\s+/).filter(Boolean);
    if (!pkgs.length) return;
    await runStream("dnf", ["install", "-y", ...pkgs], "yum install");
    logToTerminal?.(`\r\n\x1b[1;32m[yum]\x1b[0m Installed: ${pkgs.join(" ")}\r\n`);
    quickPkgInput.value = "";
    await refresh();
  }));

  quickPkgInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      quickInstallBtn.click();
    }
  });

  importBtn.addEventListener("click", () => withBusy(async () => {
    const url = importUrlInput.value.trim();
    if (!/^https?:\/\/\S+$/i.test(url)) throw new Error("Enter a valid http:// or https:// .repo URL.");
    const vm = requireVm();
    setLog(`Importing ${url}…\n`);
    const res = await vm.exec("dnf", ["config-manager", "--add-repo", url], { user: "root", timeout: 60_000 });
    if (res.exitCode === 0) {
      setLog((res.stdout || res.stderr || "Imported.").trim());
    } else {
      // Fallback: curl directly into /etc/yum.repos.d/<basename>.repo
      const fname = (url.split("/").pop() || "custom.repo").replace(/[^A-Za-z0-9._-]/g, "_");
      const outPath = `/etc/yum.repos.d/${fname.endsWith(".repo") ? fname : fname + ".repo"}`;
      const c = await vm.exec("curl", ["-fsSL", "--max-time", "30", "-o", outPath, url], { user: "root", timeout: 45_000 });
      if (c.exitCode !== 0) throw new Error((c.stderr || res.stderr || "Failed to download .repo").trim());
      setLog(`Downloaded ${outPath}`);
    }
    importUrlInput.value = "";
    await refresh();
    switchTab("list");
  }));

  addBtn.addEventListener("click", () => withBusy(async () => {
    const id = addIdInput.value.trim();
    const name = addNameInput.value.trim() || id;
    const url = addUrlInput.value.trim();
    const urlType = addUrlType.value;
    const gpgKey = addGpgKeyInput.value.trim();
    if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error("Repo ID must match [A-Za-z0-9._-]+.");
    if (!/^(https?|file):\/\/\S+$/i.test(url)) throw new Error("URL must start with https://, http://, or file://.");
    if (gpgKey && !/^(https?|file):\/\/\S+$/i.test(gpgKey)) throw new Error("GPG key URL must start with https://, http://, or file://.");

    const lines = [
      `[${id}]`,
      `name=${name}`,
      `${urlType}=${url}`,
      `enabled=${addEnabledCheck.checked ? 1 : 0}`,
      `gpgcheck=${addGpgCheck.checked ? 1 : 0}`,
    ];
    if (gpgKey) lines.push(`gpgkey=${gpgKey}`);
    if (addNoSslCheck.checked) lines.push("sslverify=0");

    const outPath = `/etc/yum.repos.d/${id}.repo`;
    const out = await runPy(PY_WRITE_FILE, { path: outPath, content: lines.join("\n") + "\n" });
    setLog(out.trim());
    addIdInput.value = "";
    addNameInput.value = "";
    addUrlInput.value = "";
    addGpgKeyInput.value = "";
    await refresh();
    switchTab("list");
  }));

  localBtn.addEventListener("click", () => withBusy(async () => {
    const rel = localDirInput.value.trim().replaceAll("\\", "/").replace(/^\/+/, "");
    if (!rel || rel.split("/").includes("..")) throw new Error("Enter a folder name inside /mnt/vault (e.g. myrpms).");
    const fullDir = `/mnt/vault/${rel}`;
    const repoId = "local-" + rel.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 40);
    await runStream("createrepo_c", [fullDir], "createrepo_c");
    const content = `[${repoId}]\nname=Local Vault RPMs (${rel})\nbaseurl=file://${fullDir}\nenabled=1\ngpgcheck=0\nmetadata_expire=0\n`;
    const out = await runPy(PY_WRITE_FILE, { path: `/etc/yum.repos.d/${repoId}.repo`, content });
    setLog(out.trim() + "\n", { append: true });
    localDirInput.value = "";
    await refresh();
    switchTab("list");
  }));

  caBtn.addEventListener("click", () => withBusy(async () => {
    const rel = caPathInput.value.trim();
    if (!rel) throw new Error("Enter the certificate path inside /mnt/vault (e.g. corp-ca.crt).");
    const out = await runPy(PY_TRUST_CA, { name: rel });
    setLog(out.trim());
    caPathInput.value = "";
  }));

  fileNewBtn.addEventListener("click", () => {
    const raw = prompt("New .repo filename (e.g. my-corp.repo):");
    if (!raw) return;
    let name = raw.trim().replace(/[^A-Za-z0-9._-]/g, "_");
    if (!name.endsWith(".repo")) name += ".repo";
    const full = `/etc/yum.repos.d/${name}`;
    if (!repoFiles.includes(full)) {
      repoFiles.push(full);
      renderFileSelect(full);
    } else {
      fileSelect.value = full;
    }
    const id = name.replace(/\.repo$/, "");
    fileEditor.value = `[${id}]\nname=${id}\nbaseurl=https://example.com/rocky/$releasever/$basearch/\nenabled=1\ngpgcheck=1\n`;
    fileDelBtn.disabled = false;
    setLog(`Drafting ${full} — click Save to write.`);
  });

  fileSaveBtn.addEventListener("click", () => withBusy(async () => {
    const p = fileSelect.value;
    if (!p) return;
    const out = await runPy(PY_WRITE_FILE, { path: p, content: fileEditor.value });
    setLog(out.trim());
    await refresh();
  }));

  fileDelBtn.addEventListener("click", () => withBusy(async () => {
    const p = fileSelect.value;
    if (!p || p === "/etc/dnf/dnf.conf") return;
    if (!confirm(`Delete ${p}?`)) return;
    const out = await runPy(PY_DELETE_FILE, { path: p });
    setLog(out.trim());
    fileEditor.value = "";
    await refresh();
  }));

  return {
    async open() {
      if (!getVm()) return;
      const cfg = await getWispConfig().catch(() => ({ allowPrivateIps: false }));
      lanCheck.checked = Boolean(cfg.allowPrivateIps);
      switchTab("list");
      setLog("Loading repositories…");
      dialog.showModal();
      await refresh();
      setLog(`Loaded ${repos.length} repositories (${repos.filter((r) => r.enabled).length} enabled).`);
    },
    close() {
      if (dialog.open) dialog.close();
    },
  };
}
