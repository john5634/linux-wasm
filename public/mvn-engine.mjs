// Native V8 + WasmGC Java Compiler (`javac`) and Maven (`mvn`) Engine for unkernel Linux 7.3.8.
// Runs 100% inside the browser/V8 at near-host speed while reading/writing directly to the
// real Linux 7.3.8 guest filesystem in single-roundtrip tar streams over virtio-vsock.

import { untar, createTar, createJar, unzipEntries, bytesToBase64, base64ToBytes } from './tar-zip.mjs';
import { WasmJvm } from './jvm-wasm-jit.mjs';

const dec = new TextDecoder();
const enc = new TextEncoder();

// --- Shell quoting helper for guest Linux commands ---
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

// --- Stream writers for unkernel HostCommandContext ---
async function writeOut(stream, text) {
  if (!text) return;
  const w = stream.getWriter();
  try {
    await w.write(typeof text === 'string' ? text : text);
  } finally {
    w.releaseLock();
  }
}

// --- Lightweight Zero-Dependency XML DOM Parser for pom.xml ---
function decodeXmlEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

export function parseXml(xmlText) {
  // Strip XML declaration, BOM, comments
  let s = xmlText.replace(/^\uFEFF/, '').replace(/<!--[\s\S]*?-->/g, '').replace(/<\?[\s\S]*?\?>/g, '');
  const root = { tag: '#root', children: [], text: '' };
  const stack = [root];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<\/([A-Za-z0-9_.:-]+)\s*>|<([A-Za-z0-9_.:-]+)(?:\s[^<>]*?)?(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) {
      top.text += m[1];
    } else if (m[2] !== undefined) {
      const closeTag = m[2].includes(':') ? m[2].split(':').pop() : m[2];
      while (stack.length > 1 && stack[stack.length - 1].tag !== closeTag) stack.pop();
      if (stack.length > 1) stack.pop();
    } else if (m[3] !== undefined) {
      const tag = m[3].includes(':') ? m[3].split(':').pop() : m[3];
      const node = { tag, children: [], text: '' };
      top.children.push(node);
      if (!m[4]) stack.push(node);
    } else if (m[5] !== undefined) {
      top.text += decodeXmlEntities(m[5]);
    }
  }
  return root.children[0] || root;
}

function xmlChild(node, tag) {
  if (!node) return null;
  for (const c of node.children) if (c.tag === tag) return c;
  return null;
}

function xmlChildren(node, tag) {
  if (!node) return [];
  return node.children.filter((c) => c.tag === tag);
}

function xmlText(node, tag, def = '') {
  const c = tag ? xmlChild(node, tag) : node;
  return c ? c.text.trim() : def;
}

// --- Guest VFS helpers over vm.exec (batched tar I/O) ---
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

async function readGuestFilesTar(vm, baseDir, relPaths, opts = {}) {
  if (!relPaths.length) return new Map();
  const quoted = relPaths.map(shQuote).join(' ');
  const res = await guestExec(vm, `cd ${shQuote(baseDir)} && tar -cf - ${quoted} 2>/dev/null`, {
    ...opts,
    encoding: 'buffer',
  });
  if (!res.stdout || res.stdout.length === 0) return new Map();
  return untar(res.stdout);
}

async function writeGuestFilesTar(vm, baseDir, entries, opts = {}) {
  const arr = Array.isArray(entries) ? entries : [...entries];
  if (!arr.length) return;
  const tarBytes = createTar(arr);
  const res = await guestExec(vm, `mkdir -p ${shQuote(baseDir)} && tar -xf - -C ${shQuote(baseDir)}`, {
    ...opts,
    input: tarBytes,
    encoding: 'utf8',
  });
  if (res.exitCode !== 0) {
    throw new Error(`Failed writing files to ${baseDir}: ${res.stderr}`);
  }
}

// --- Shared JAR Unpack Cache (keyed by guestPath + stat signature) ---
export class JarCache {
  constructor() {
    this.unpackedByKey = new Map(); // cacheKey -> { relPath: b64 }
    this.loadedInWorker = new Set(); // cacheKeys already written to WasmGC JIMFS /cp
  }

  resetWorkerState() {
    this.loadedInWorker.clear();
  }

  async loadJarsFromGuest(vm, jarPaths, opts = {}) {
    if (!jarPaths.length) return { jarEntries: {}, cacheKeys: [] };
    // Stat all JARs in 1 shell call so cache invalidates automatically if any JAR changes
    const statCmd = `for f in ${jarPaths.map(shQuote).join(' ')}; do if [ -f "$f" ]; then stat -c '%s:%Y' "$f" 2>/dev/null || wc -c < "$f"; else echo MISSING; fi; done`;
    const stRes = await guestExec(vm, statCmd, opts);
    const sigs = stRes.stdout.split(/\r?\n/);

    const toFetch = [];
    const keyForPath = new Map();
    const cacheKeys = [];
    for (let i = 0; i < jarPaths.length; i++) {
      const p = jarPaths[i];
      const sig = (sigs[i] || '').trim();
      if (!sig || sig === 'MISSING') continue;
      const key = `${p}@${sig}`;
      keyForPath.set(p, key);
      cacheKeys.push(key);
      if (!this.unpackedByKey.has(key)) {
        toFetch.push(p);
      }
    }

    if (toFetch.length) {
      // Pull all uncached JARs in ONE single tar stream from Linux!
      const rels = toFetch.map((p) => p.replace(/^\/+/, ''));
      const pulled = await readGuestFilesTar(vm, '/', rels, opts);
      for (const p of toFetch) {
        const rel = p.replace(/^\/+/, '');
        const raw = pulled.get(rel);
        if (!raw) continue;
        const entries = await unzipEntries(raw, (n) => n.endsWith('.class') || n.startsWith('META-INF/services/'));
        const b64Map = {};
        for (const [k, v] of entries) b64Map[k] = bytesToBase64(v);
        this.unpackedByKey.set(keyForPath.get(p), b64Map);
      }
    }

    // Only transmit JARs not yet resident in the WasmGC worker's JIMFS /cp
    const jarEntries = {};
    for (const key of cacheKeys) {
      if (!this.loadedInWorker.has(key) && this.unpackedByKey.has(key)) {
        jarEntries[key] = this.unpackedByKey.get(key);
      }
    }
    return { jarEntries, cacheKeys };
  }

  markLoaded(keys) {
    for (const k of keys) this.loadedInWorker.add(k);
  }
}

// --- Normalize javac options for our WasmGC OpenJDK 25 compiler ---
// Translates `--release N` -> `-source N -target N` because our slim preloaded JDK modules
// omit ct.sym while still producing exact target bytecode (e.g. major version 65 for Java 21).
function normalizeJavacOptions(opts, defaultRelease = '21') {
  const out = [];
  let hasTarget = false;
  let hasSource = false;
  for (let i = 0; i < opts.length; i++) {
    const a = opts[i];
    if (a === '--release' && i + 1 < opts.length) {
      const rel = opts[++i];
      out.push('-source', rel, '-target', rel);
      hasSource = true;
      hasTarget = true;
    } else if (a.startsWith('--release=')) {
      const rel = a.slice('--release='.length);
      out.push('-source', rel, '-target', rel);
      hasSource = true;
      hasTarget = true;
    } else if (a === '-source' || a === '--source') {
      hasSource = true;
      out.push('-source', opts[++i] || defaultRelease);
    } else if (a === '-target' || a === '--target') {
      hasTarget = true;
      out.push('-target', opts[++i] || defaultRelease);
    } else if (a === '-encoding') {
      out.push('-encoding', opts[++i] || 'UTF-8');
    } else if (a.startsWith('-J')) {
      // Ignore JVM launcher flags
    } else {
      out.push(a);
    }
  }
  if (!hasSource && !hasTarget) {
    out.push('-source', defaultRelease, '-target', defaultRelease);
  }
  // Suppress harmless bootstrap classpath warning when cross-targeting 17/21 on JDK 25 javac
  if (!out.some((x) => x.startsWith('-Xlint'))) {
    out.push('-Xlint:-options');
  }
  return out;
}

// --- Delegate to real Linux guest binary (auto-tuned C1+SerialGC for speed) ---
async function delegateToGuest(vm, ctx, binPath, extraEnv = {}) {
  const user = ctx.uid === 0 ? 'root' : ctx.uid;
  const cmd = `${shQuote(binPath)} ${ctx.args.map(shQuote).join(' ')}`;
  const env = { ...ctx.env, ...extraEnv };
  const res = await guestExec(vm, cmd, { cwd: ctx.cwd, user, env, signal: ctx.signal });
  if (res.stdout) await writeOut(ctx.stdout, res.stdout);
  if (res.stderr) await writeOut(ctx.stderr, res.stderr);
  return res.exitCode ?? 1;
}

// ============================================================================
// 1. NATIVE WASMGC `javac` HOST COMMAND (/run/kw/bin/javac)
// ============================================================================
export function createJavacCommand({ getVm, compiler, jarCache = new JarCache() }) {
  return async function javacCommand(ctx) {
    const vm = getVm();
    const args = [...ctx.args];
    const user = ctx.uid === 0 ? 'root' : ctx.uid;

    // Escape hatch: --jvm or JAVAC_ENGINE=jvm uses guest OpenJDK javac (C1 tuned)
    const jvmIdx = args.indexOf('--jvm');
    if (jvmIdx >= 0 || ctx.env?.JAVAC_ENGINE === 'jvm') {
      if (jvmIdx >= 0) args.splice(jvmIdx, 1);
      const guestJavac = '/usr/bin/javac';
      const cmd = `${guestJavac} -J-XX:+TieredCompilation -J-XX:TieredStopAtLevel=1 -J-XX:+UseSerialGC ${args.map(shQuote).join(' ')}`;
      const res = await guestExec(vm, cmd, { cwd: ctx.cwd, user, env: ctx.env, signal: ctx.signal });
      if (res.stdout) await writeOut(ctx.stdout, res.stdout);
      if (res.stderr) await writeOut(ctx.stderr, res.stderr);
      return res.exitCode ?? 1;
    }

    if (args.length === 0 || args.includes('-help') || args.includes('--help')) {
      await writeOut(ctx.stdout,
        'Usage: javac <options> <source files>\n' +
        '  Powered by Linux-in-Wasm native WasmGC OpenJDK javac (near-host speed).\n' +
        '  Pass --jvm (or JAVAC_ENGINE=jvm) to run guest OpenJDK /usr/bin/javac.\n'
      );
      return args.length === 0 ? 2 : 0;
    }
    if (args.includes('-version') || args.includes('--version')) {
      await writeOut(ctx.stdout, 'javac 21-compat (WasmGC native OpenJDK 25 compiler)\n');
      return 0;
    }

    // Expand @argfiles if any
    const expanded = [];
    for (const a of args) {
      if (a.startsWith('@') && a.length > 1) {
        const argPath = resolveGuestPath(ctx.cwd, a.slice(1));
        const r = await guestExec(vm, `cat ${shQuote(argPath)}`, { cwd: ctx.cwd, user, signal: ctx.signal });
        if (r.exitCode !== 0) {
          await writeOut(ctx.stderr, `javac: file not found: ${a.slice(1)}\n`);
          return 1;
        }
        const toks = r.stdout.match(/"([^"\\]|\\.)*"|'([^'\\]|\\.)*'|\S+/g) || [];
        for (const t of toks) expanded.push(t.replace(/^["']|["']$/g, ''));
      } else {
        expanded.push(a);
      }
    }

    // Parse options vs source files
    let outDir = null;
    const cpEntries = [];
    const javacOpts = [];
    const sourceArgs = [];
    for (let i = 0; i < expanded.length; i++) {
      const a = expanded[i];
      if (a === '-d' && i + 1 < expanded.length) {
        outDir = resolveGuestPath(ctx.cwd, expanded[++i]);
      } else if ((a === '-cp' || a === '-classpath' || a === '--class-path') && i + 1 < expanded.length) {
        cpEntries.push(...expanded[++i].split(':').filter(Boolean));
      } else if ((a === '-sourcepath' || a === '--source-path') && i + 1 < expanded.length) {
        i++; // handled automatically via source layout
      } else if ((a === '-source' || a === '-target' || a === '--release' || a === '-encoding' || a === '-s' || a === '-h') && i + 1 < expanded.length) {
        javacOpts.push(a, expanded[++i]);
      } else if (a.startsWith('-')) {
        javacOpts.push(a);
      } else if (a.endsWith('.java')) {
        sourceArgs.push(a);
      }
    }

    if (!sourceArgs.length) {
      await writeOut(ctx.stderr, 'javac: no source files\n');
      return 2;
    }

    // Read all source files in ONE tar batch from guest Linux
    const absSources = sourceArgs.map((s) => resolveGuestPath(ctx.cwd, s));
    const relFromRoot = absSources.map((p) => p.replace(/^\/+/, ''));
    const pulledSources = await readGuestFilesTar(vm, '/', relFromRoot, { user, signal: ctx.signal });

    const filesMap = {};
    let missing = [];
    for (let i = 0; i < absSources.length; i++) {
      const rel = relFromRoot[i];
      const raw = pulledSources.get(rel);
      if (!raw) { missing.push(sourceArgs[i]); continue; }
      const code = dec.decode(raw);
      // Place file at package-matching relative path in JIMFS /src
      const pkgMatch = code.match(/^\s*package\s+([a-zA-Z0-9_.]+)\s*;/m);
      const baseName = rel.split('/').pop();
      const jimfsRel = pkgMatch ? `${pkgMatch[1].replace(/\./g, '/')}/${baseName}` : baseName;
      filesMap[jimfsRel] = code;
    }
    if (missing.length) {
      await writeOut(ctx.stderr, `javac: file not found: ${missing[0]}\n`);
      return 1;
    }

    // Handle classpath JARs & class directories
    const jarPaths = [];
    const classDirs = [];
    for (const cp of cpEntries) {
      const absCp = resolveGuestPath(ctx.cwd, cp);
      if (absCp.endsWith('.jar') || absCp.endsWith('.zip')) jarPaths.push(absCp);
      else classDirs.push(absCp);
    }
    const { jarEntries, cacheKeys } = await jarCache.loadJarsFromGuest(vm, jarPaths, { user, signal: ctx.signal });

    // Read any raw .class files from classpath directories
    const cpFiles = {};
    for (const dir of classDirs) {
      const tarRes = await guestExec(
        vm,
        `if [ -d ${shQuote(dir)} ]; then cd ${shQuote(dir)} && find . -name '*.class' -print0 | xargs -0 -r tar -cf - 2>/dev/null; fi`,
        { user, encoding: 'buffer', signal: ctx.signal }
      );
      if (tarRes.stdout && tarRes.stdout.length > 0) {
        const clsMap = untar(tarRes.stdout);
        for (const [k, v] of clsMap) cpFiles[k] = bytesToBase64(v);
      }
    }

    const defaultRel = (ctx.env?.JAVA_HOME || '').includes('java-17') ? '17' : '21';
    const res = await compiler.compile({
      files: filesMap,
      jarEntries,
      cpFiles,
      options: normalizeJavacOptions(javacOpts, defaultRel),
    });

    if (res.ok) jarCache.markLoaded(cacheKeys);

    if (res.diagnostics && res.diagnostics.length) {
      await writeOut(ctx.stderr, res.diagnostics.join('\n') + '\n');
    }
    if (!res.ok) return 1;

    // Write compiled .class files back to Linux guest in ONE tar batch!
    const destDir = outDir || ctx.cwd || '/';
    const outEntries = [];
    for (const [rel, b64] of Object.entries(res.classes || {})) {
      outEntries.push([rel, base64ToBytes(b64)]);
    }
    if (outEntries.length) {
      await writeGuestFilesTar(vm, destDir, outEntries, { user, signal: ctx.signal });
    }
    return 0;
  };
}

// ============================================================================
// 2. NATIVE V8 + WASMGC MAVEN ENGINE (/run/kw/bin/mvn)
// ============================================================================

const LIFECYCLE_PHASES = [
  'validate',
  'initialize',
  'generate-sources',
  'process-sources',
  'generate-resources',
  'process-resources',
  'compile',
  'process-classes',
  'generate-test-sources',
  'process-test-sources',
  'generate-test-resources',
  'process-test-resources',
  'test-compile',
  'process-test-classes',
  'test',
  'prepare-package',
  'package',
  'pre-integration-test',
  'integration-test',
  'post-integration-test',
  'verify',
  'install',
];

function interpolate(str, props) {
  if (!str || !str.includes('${')) return str;
  let cur = str;
  for (let pass = 0; pass < 6 && cur.includes('${'); pass++) {
    const next = cur.replace(/\$\{([^}]+)\}/g, (full, key) => {
      return Object.prototype.hasOwnProperty.call(props, key) ? props[key] : full;
    });
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function extractPomModel(xmlStr, baseDir, userProps = {}) {
  const proj = parseXml(xmlStr);
  const parentNode = xmlChild(proj, 'parent');
  const parent = parentNode ? {
    groupId: xmlText(parentNode, 'groupId'),
    artifactId: xmlText(parentNode, 'artifactId'),
    version: xmlText(parentNode, 'version'),
    relativePath: xmlText(parentNode, 'relativePath', '../pom.xml'),
  } : null;

  const groupId = xmlText(proj, 'groupId') || parent?.groupId || '';
  const artifactId = xmlText(proj, 'artifactId') || '';
  const version = xmlText(proj, 'version') || parent?.version || '';
  const packaging = xmlText(proj, 'packaging', 'jar');
  const name = xmlText(proj, 'name') || artifactId;

  const props = {
    'project.groupId': groupId,
    'project.artifactId': artifactId,
    'project.version': version,
    'project.packaging': packaging,
    'project.name': name,
    'project.basedir': baseDir,
    'basedir': baseDir,
    'pom.version': version,
    'pom.groupId': groupId,
    'pom.artifactId': artifactId,
    'project.build.directory': `${baseDir}/target`,
    'project.build.outputDirectory': `${baseDir}/target/classes`,
    'project.build.testOutputDirectory': `${baseDir}/target/test-classes`,
    'project.build.sourceEncoding': 'UTF-8',
  };

  const propsNode = xmlChild(proj, 'properties');
  if (propsNode) {
    for (const c of propsNode.children) {
      props[c.tag] = c.text.trim();
    }
  }
  Object.assign(props, userProps);
  // Resolve cross-referenced properties
  for (const k of Object.keys(props)) {
    props[k] = interpolate(props[k], props);
  }

  const I = (v) => interpolate(v, props);

  // Dependency management
  const depMgmt = new Map();
  const dmNode = xmlChild(xmlChild(proj, 'dependencyManagement'), 'dependencies');
  for (const d of xmlChildren(dmNode, 'dependency')) {
    const g = I(xmlText(d, 'groupId'));
    const a = I(xmlText(d, 'artifactId'));
    const v = I(xmlText(d, 'version'));
    const scope = I(xmlText(d, 'scope'));
    const type = I(xmlText(d, 'type', 'jar'));
    if (g && a) depMgmt.set(`${g}:${a}`, { version: v, scope, type });
  }

  // Dependencies
  const deps = [];
  for (const d of xmlChildren(xmlChild(proj, 'dependencies'), 'dependency')) {
    const g = I(xmlText(d, 'groupId'));
    const a = I(xmlText(d, 'artifactId'));
    const mgmt = depMgmt.get(`${g}:${a}`);
    const v = I(xmlText(d, 'version')) || mgmt?.version || '';
    const scope = I(xmlText(d, 'scope')) || mgmt?.scope || 'compile';
    const type = I(xmlText(d, 'type')) || mgmt?.type || 'jar';
    const classifier = I(xmlText(d, 'classifier'));
    const optional = I(xmlText(d, 'optional')) === 'true';
    const systemPath = I(xmlText(d, 'systemPath'));
    const exclusions = new Set();
    for (const ex of xmlChildren(xmlChild(d, 'exclusions'), 'exclusion')) {
      exclusions.add(`${I(xmlText(ex, 'groupId'))}:${I(xmlText(ex, 'artifactId'))}`);
    }
    if (g && a) deps.push({ groupId: g, artifactId: a, version: v, scope, type, classifier, optional, systemPath, exclusions });
  }

  // Repositories
  const repos = [];
  for (const r of xmlChildren(xmlChild(proj, 'repositories'), 'repository')) {
    const url = I(xmlText(r, 'url'));
    if (url) repos.push(url.replace(/\/+$/, ''));
  }
  if (!repos.includes('https://repo1.maven.org/maven2')) {
    repos.push('https://repo1.maven.org/maven2');
  }

  // Modules (multi-module reactor)
  const modules = xmlChildren(xmlChild(proj, 'modules'), 'module').map((m) => I(m.text.trim())).filter(Boolean);

  // Build configuration
  const buildNode = xmlChild(proj, 'build');
  const buildDir = I(xmlText(buildNode, 'directory')) || 'target';
  const sourceDir = I(xmlText(buildNode, 'sourceDirectory')) || 'src/main/java';
  const testSourceDir = I(xmlText(buildNode, 'testSourceDirectory')) || 'src/test/java';
  const outputDir = I(xmlText(buildNode, 'outputDirectory')) || `${buildDir}/classes`;
  const testOutputDir = I(xmlText(buildNode, 'testOutputDirectory')) || `${buildDir}/test-classes`;
  const finalName = I(xmlText(buildNode, 'finalName')) || `${artifactId}-${version}`;

  const resources = [];
  for (const r of xmlChildren(xmlChild(buildNode, 'resources'), 'resource')) {
    resources.push({
      directory: I(xmlText(r, 'directory')) || 'src/main/resources',
      filtering: I(xmlText(r, 'filtering')) === 'true',
      targetPath: I(xmlText(r, 'targetPath')),
    });
  }
  if (!resources.length) resources.push({ directory: 'src/main/resources', filtering: false, targetPath: '' });

  const testResources = [];
  for (const r of xmlChildren(xmlChild(buildNode, 'testResources'), 'testResource')) {
    testResources.push({
      directory: I(xmlText(r, 'directory')) || 'src/test/resources',
      filtering: I(xmlText(r, 'filtering')) === 'true',
      targetPath: I(xmlText(r, 'targetPath')),
    });
  }
  if (!testResources.length) testResources.push({ directory: 'src/test/resources', filtering: false, targetPath: '' });

  // Compiler & JAR plugin settings
  let compilerRelease = props['maven.compiler.release'] || '';
  let compilerSource = props['maven.compiler.source'] || '';
  let compilerTarget = props['maven.compiler.target'] || '';
  let compilerEncoding = props['project.build.sourceEncoding'] || 'UTF-8';
  let compilerArgs = [];
  let mainClass = '';

  const allPlugins = [
    ...xmlChildren(xmlChild(xmlChild(buildNode, 'pluginManagement'), 'plugins'), 'plugin'),
    ...xmlChildren(xmlChild(buildNode, 'plugins'), 'plugin'),
  ];
  for (const pl of allPlugins) {
    const aid = I(xmlText(pl, 'artifactId'));
    const cfg = xmlChild(pl, 'configuration');
    if (!cfg) continue;
    if (aid === 'maven-compiler-plugin') {
      if (xmlText(cfg, 'release')) compilerRelease = I(xmlText(cfg, 'release'));
      if (xmlText(cfg, 'source')) compilerSource = I(xmlText(cfg, 'source'));
      if (xmlText(cfg, 'target')) compilerTarget = I(xmlText(cfg, 'target'));
      if (xmlText(cfg, 'encoding')) compilerEncoding = I(xmlText(cfg, 'encoding'));
      for (const ca of xmlChildren(xmlChild(cfg, 'compilerArgs'), 'arg')) {
        compilerArgs.push(I(ca.text.trim()));
      }
    } else if (aid === 'maven-jar-plugin') {
      const mc = xmlText(xmlChild(xmlChild(cfg, 'archive'), 'manifest'), 'mainClass');
      if (mc) mainClass = I(mc);
    }
  }

  return {
    parent,
    groupId: I(groupId),
    artifactId: I(artifactId),
    version: I(version),
    packaging: I(packaging),
    name: I(name),
    props,
    depMgmt,
    deps,
    repos,
    modules,
    build: {
      directory: buildDir,
      sourceDirectory: sourceDir,
      testSourceDirectory: testSourceDir,
      outputDirectory: outputDir,
      testOutputDirectory: testOutputDir,
      finalName: I(finalName),
      resources,
      testResources,
      compilerRelease,
      compilerSource,
      compilerTarget,
      compilerEncoding,
      compilerArgs,
      mainClass,
    },
  };
}

function m2ArtifactRelPath(g, a, v, ext, classifier = '') {
  const gp = g.replace(/\./g, '/');
  const suf = classifier ? `-${classifier}` : '';
  return `${gp}/${a}/${v}/${a}-${v}${suf}.${ext}`;
}

async function resolveDependencies({ vm, model, m2Repo, offline, user, signal, log, fetchFn }) {
  // BFS transitive dependency resolution (nearest-wins, Maven 3.9 style)
  const seen = new Map(); // "g:a" -> { dep, jarPath }
  const queue = [];
  for (const d of model.deps) {
    queue.push({ dep: d, depth: 0, exclusions: d.exclusions });
  }

  async function ensureArtifact(g, a, v, ext, classifier = '') {
    const rel = m2ArtifactRelPath(g, a, v, ext, classifier);
    const localPath = posixJoin(m2Repo, rel);
    const chk = await guestExec(vm, `[ -f ${shQuote(localPath)} ] && echo OK || echo MISS`, { user, signal });
    if (chk.stdout.trim() === 'OK') return localPath;
    if (offline) return null;

    // Fetch from Maven repos (via browser fetch if CORS/proxy allows, else guest curl over Wisp!)
    for (const repo of model.repos) {
      const url = `${repo}/${rel}`;
      if (fetchFn) {
        try {
          const resp = await fetchFn(url, { signal });
          if (resp.ok) {
            const bytes = new Uint8Array(await resp.arrayBuffer());
            await writeGuestFilesTar(vm, m2Repo, [[rel, bytes]], { user, signal });
            await log(`[INFO] Downloaded from repo: ${url} (${(bytes.length / 1024).toFixed(1)} kB)\n`);
            return localPath;
          }
        } catch {
          // Fall through to guest curl over Wisp
        }
      }
      const dl = await guestExec(
        vm,
        `mkdir -p ${shQuote(posixJoin(localPath, '..'))} && curl -fsSL --connect-timeout 10 -o ${shQuote(localPath)} ${shQuote(url)}`,
        { user, signal }
      );
      if (dl.exitCode === 0) {
        await log(`[INFO] Downloaded via Linux net: ${url}\n`);
        return localPath;
      }
    }
    return null;
  }

  while (queue.length) {
    const { dep, depth, exclusions } = queue.shift();
    const key = `${dep.groupId}:${dep.artifactId}`;
    if (seen.has(key)) continue;
    if (depth > 0 && (dep.optional || dep.scope === 'provided')) continue;
    if (!dep.version) continue;

    let jarPath = null;
    if (dep.scope === 'system' && dep.systemPath) {
      jarPath = dep.systemPath;
    } else if (dep.type === 'jar' || dep.type === 'bundle') {
      jarPath = await ensureArtifact(dep.groupId, dep.artifactId, dep.version, 'jar', dep.classifier);
    }
    seen.set(key, { dep, jarPath });

    // Read transitive POM if available
    const pomPath = await ensureArtifact(dep.groupId, dep.artifactId, dep.version, 'pom');
    if (pomPath) {
      const pomRes = await guestExec(vm, `cat ${shQuote(pomPath)}`, { user, signal });
      if (pomRes.exitCode === 0 && pomRes.stdout) {
        const sub = extractPomModel(pomRes.stdout, m2Repo);
        for (const td of sub.deps) {
          const tkey = `${td.groupId}:${td.artifactId}`;
          if (exclusions.has(tkey) || exclusions.has(`${td.groupId}:*`) || exclusions.has('*:*')) continue;
          if (seen.has(tkey)) continue;
          if (td.optional || td.scope === 'test' || td.scope === 'provided') continue;
          const effScope = (dep.scope === 'test' || dep.scope === 'runtime') ? dep.scope : td.scope;
          const mergedEx = new Set([...exclusions, ...td.exclusions]);
          queue.push({ dep: { ...td, scope: effScope }, depth: depth + 1, exclusions: mergedEx });
        }
      }
    }
  }

  const compileJars = [];
  const testJars = [];
  for (const { dep, jarPath } of seen.values()) {
    if (!jarPath) continue;
    if (dep.scope === 'compile' || dep.scope === 'provided' || dep.scope === 'system') {
      compileJars.push(jarPath);
    }
    if (dep.scope === 'compile' || dep.scope === 'provided' || dep.scope === 'runtime' || dep.scope === 'test' || dep.scope === 'system') {
      testJars.push(jarPath);
    }
  }
  return { compileJars, testJars, resolved: seen };
}

export function createMvnCommand({ getVm, compiler, jarCache = new JarCache(), fetchFn = null, fastJavaRunner = null }) {
  return async function mvnCommand(ctx) {
    const vm = getVm();
    const args = [...ctx.args];
    const user = ctx.uid === 0 ? 'root' : ctx.uid;
    const tBuild0 = performance.now();

    // Escape hatch: --full-mvn or MVN_ENGINE=jvm delegates to real Linux Apache Maven (C1 tuned)
    const fullIdx = args.indexOf('--full-mvn');
    if (fullIdx >= 0 || ctx.env?.MVN_ENGINE === 'jvm') {
      if (fullIdx >= 0) args.splice(fullIdx, 1);
      return delegateToGuest(vm, { ...ctx, args }, '/usr/bin/mvn', {
        MAVEN_OPTS: ctx.env?.MAVEN_OPTS || '-XX:+TieredCompilation -XX:TieredStopAtLevel=1 -XX:+UseSerialGC -Xmx512m',
      });
    }

    if (args.includes('-v') || args.includes('--version')) {
      await writeOut(ctx.stdout,
        'Apache Maven 3.9.9-compatible (Linux-in-Wasm Native V8 + WasmGC javac Engine)\n' +
        'Compiler: OpenJDK 25 javac AOT WasmGC (Java 21 target default)\n' +
        'Pass --full-mvn (or MVN_ENGINE=jvm) for guest Apache Maven JVM.\n'
      );
      return 0;
    }
    if (args.includes('-h') || args.includes('--help')) {
      await writeOut(ctx.stdout,
        'usage: mvn [options] [<goal(s)>] [<phase(s)>]\n' +
        '  Native V8/WasmGC phases: clean, validate, compile, test-compile, test, package, install\n' +
        '  Options: -o/--offline, -f <pom>, -Dkey=val, -q/--quiet, -B, --full-mvn\n'
      );
      return 0;
    }

    // Parse Maven CLI options & goals
    let offline = false;
    let quiet = false;
    let pomFile = 'pom.xml';
    const userProps = {};
    const goals = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-o' || a === '--offline') offline = true;
      else if (a === '-q' || a === '--quiet') quiet = true;
      else if (a === '-B' || a === '--batch-mode' || a === '-e' || a === '--errors' || a === '-U') { /* accepted */ }
      else if ((a === '-f' || a === '--file') && i + 1 < args.length) pomFile = args[++i];
      else if (a === '-D' && i + 1 < args.length) {
        const kv = args[++i];
        const eq = kv.indexOf('=');
        if (eq >= 0) userProps[kv.slice(0, eq)] = kv.slice(eq + 1);
        else userProps[kv] = 'true';
      } else if (a.startsWith('-D')) {
        const kv = a.slice(2);
        const eq = kv.indexOf('=');
        if (eq >= 0) userProps[kv.slice(0, eq)] = kv.slice(eq + 1);
        else userProps[kv] = 'true';
      } else if (a === '-T' && i + 1 < args.length) { i++; }
      else if (a.startsWith('-T')) { /* threads */ }
      else if (!a.startsWith('-')) {
        goals.push(a);
      }
    }

    if (!goals.length) {
      await writeOut(ctx.stderr, '[ERROR] No goals have been specified for this build.\n');
      return 1;
    }

    // Check if any goal is an unknown plugin goal (e.g. org.foo:bar:baz) -> delegate to guest mvn
    const supportedGoals = new Set(['clean', ...LIFECYCLE_PHASES, 'compiler:compile', 'compiler:testCompile', 'jar:jar', 'exec:java']);
    const hasUnsupportedGoal = goals.some((g) => !supportedGoals.has(g));
    if (hasUnsupportedGoal) {
      await writeOut(ctx.stdout, `[INFO] Delegating custom plugin goal(s) [${goals.join(', ')}] to guest Apache Maven...\n`);
      return delegateToGuest(vm, ctx, '/usr/bin/mvn', {
        MAVEN_OPTS: ctx.env?.MAVEN_OPTS || '-XX:+TieredCompilation -XX:TieredStopAtLevel=1 -XX:+UseSerialGC -Xmx512m',
      });
    }

    const log = async (msg) => {
      if (!quiet) await writeOut(ctx.stdout, msg);
    };

    const absPom = resolveGuestPath(ctx.cwd, pomFile);
    const projectDir = posixJoin(absPom, '..');
    const homeDir = ctx.env?.HOME || (ctx.uid === 0 ? '/root' : '/home/user');
    const m2Repo = userProps['maven.repo.local']
      ? resolveGuestPath(ctx.cwd, userProps['maven.repo.local'])
      : posixJoin(homeDir, '.m2', 'repository');

    // Read pom.xml from Linux guest
    const pomRead = await guestExec(vm, `cat ${shQuote(absPom)}`, { cwd: ctx.cwd, user, signal: ctx.signal });
    if (pomRead.exitCode !== 0) {
      await writeOut(ctx.stderr, `[ERROR] The goal you specified requires a project to execute but there is no POM in ${projectDir}\n`);
      return 1;
    }

    let model = extractPomModel(pomRead.stdout, projectDir, userProps);

    // Handle parent POM inheritance if local relativePath exists
    if (model.parent && model.parent.relativePath) {
      const parentPomPath = resolveGuestPath(projectDir, model.parent.relativePath);
      const pRead = await guestExec(vm, `[ -f ${shQuote(parentPomPath)} ] && cat ${shQuote(parentPomPath)}`, { user, signal: ctx.signal });
      if (pRead.exitCode === 0 && pRead.stdout.trim()) {
        const pModel = extractPomModel(pRead.stdout, posixJoin(parentPomPath, '..'), userProps);
        const mergedProps = { ...pModel.props, ...model.props, ...userProps };
        model = extractPomModel(pomRead.stdout, projectDir, mergedProps);
        for (const [k, v] of pModel.depMgmt) if (!model.depMgmt.has(k)) model.depMgmt.set(k, v);
        model.repos = [...new Set([...model.repos, ...pModel.repos])];
      }
    }

    // Multi-module reactor support: if packaging=pom and modules exist, run each module in order!
    if (model.packaging === 'pom' && model.modules.length > 0) {
      await log(`[INFO] Reactor Build Order (${model.modules.length} modules):\n`);
      for (const mod of model.modules) await log(`[INFO]   ${mod}\n`);
      for (const mod of model.modules) {
        const modDir = resolveGuestPath(projectDir, mod);
        const subRc = await mvnCommand({ ...ctx, cwd: modDir, args: args.filter((x) => x !== '-f' && x !== pomFile) });
        if (subRc !== 0) return subRc;
      }
      return 0;
    }

    const doClean = goals.includes('clean');
    let maxPhaseIdx = -1;
    for (const g of goals) {
      const idx = LIFECYCLE_PHASES.indexOf(g);
      if (idx > maxPhaseIdx) maxPhaseIdx = idx;
      if (g === 'compiler:compile') maxPhaseIdx = Math.max(maxPhaseIdx, LIFECYCLE_PHASES.indexOf('compile'));
      if (g === 'compiler:testCompile') maxPhaseIdx = Math.max(maxPhaseIdx, LIFECYCLE_PHASES.indexOf('test-compile'));
      if (g === 'jar:jar') maxPhaseIdx = Math.max(maxPhaseIdx, LIFECYCLE_PHASES.indexOf('package'));
    }
    const doExecJava = goals.includes('exec:java');
    const skipTests = userProps['skipTests'] === 'true' || userProps['maven.test.skip'] === 'true';

    await log(`[INFO] Scanning for projects...\n`);
    await log(`[INFO] -------------------< ${model.groupId}:${model.artifactId} >-------------------\n`);
    await log(`[INFO] Building ${model.name} ${model.version} [WasmGC native]\n`);

    const targetDir = resolveGuestPath(projectDir, model.build.directory);
    const outDir = resolveGuestPath(projectDir, model.build.outputDirectory);
    const testOutDir = resolveGuestPath(projectDir, model.build.testOutputDirectory);
    const srcDir = resolveGuestPath(projectDir, model.build.sourceDirectory);
    const testSrcDir = resolveGuestPath(projectDir, model.build.testSourceDirectory);

    // Phase: clean
    if (doClean) {
      await log(`[INFO] --- clean:3.4.0:clean ---\n`);
      await guestExec(vm, `rm -rf ${shQuote(targetDir)}`, { user, signal: ctx.signal });
    }

    // Resolve dependencies once if compiling or testing
    let compileJars = [];
    let testJars = [];
    if (maxPhaseIdx >= LIFECYCLE_PHASES.indexOf('compile') || doExecJava) {
      if (model.deps.length > 0) {
        const depRes = await resolveDependencies({
          vm, model, m2Repo, offline, user, signal: ctx.signal, log, fetchFn,
        });
        compileJars = depRes.compileJars;
        testJars = depRes.testJars;
      }
    }

    // Helper: copy resources (with optional ${prop} filtering)
    async function copyResources(resList, destDir) {
      const outEntries = [];
      for (const r of resList) {
        const dir = resolveGuestPath(projectDir, r.directory);
        const tarRes = await guestExec(
          vm,
          `if [ -d ${shQuote(dir)} ]; then cd ${shQuote(dir)} && tar -cf - . 2>/dev/null; fi`,
          { user, encoding: 'buffer', signal: ctx.signal }
        );
        if (!tarRes.stdout || !tarRes.stdout.length) continue;
        const files = untar(tarRes.stdout);
        for (const [rel, raw] of files) {
          const destRel = r.targetPath ? posixJoin(r.targetPath, rel).replace(/^\/+/, '') : rel;
          if (r.filtering) {
            outEntries.push([destRel, enc.encode(interpolate(dec.decode(raw), model.props))]);
          } else {
            outEntries.push([destRel, raw]);
          }
        }
      }
      if (outEntries.length) {
        await writeGuestFilesTar(vm, destDir, outEntries, { user, signal: ctx.signal });
      }
      return outEntries;
    }

    // Helper: compile a source directory via WasmGC javac
    const compiledMainClasses = new Map(); // relPath -> Uint8Array (reused for package/test-compile/test!)
    const compiledTestClasses = new Map(); // relPath -> Uint8Array (reused for Surefire Wasm/V8 JIT!)
    const mainResourceEntries = [];
    const testResourceEntries = [];

    async function compileSourceTree(dir, destDir, jars, extraCpMap, label) {
      const tarRes = await guestExec(
        vm,
        `if [ -d ${shQuote(dir)} ]; then cd ${shQuote(dir)} && find . -name '*.java' -print0 | xargs -0 -r tar -cf - 2>/dev/null; fi`,
        { user, encoding: 'buffer', signal: ctx.signal }
      );
      if (!tarRes.stdout || !tarRes.stdout.length) {
        await log(`[INFO] No sources to compile (${label})\n`);
        return { ok: true, count: 0 };
      }
      const srcFilesMap = untar(tarRes.stdout);
      const filesObj = {};
      let count = 0;
      for (const [rel, raw] of srcFilesMap) {
        if (!rel.endsWith('.java')) continue;
        filesObj[rel] = dec.decode(raw);
        count++;
      }
      if (!count) {
        await log(`[INFO] No sources to compile (${label})\n`);
        return { ok: true, count: 0 };
      }

      const { jarEntries, cacheKeys } = await jarCache.loadJarsFromGuest(vm, jars, { user, signal: ctx.signal });
      const cpFiles = {};
      if (extraCpMap) {
        for (const [k, v] of extraCpMap) cpFiles[k] = bytesToBase64(v);
      }

      const opts = [];
      if (model.build.compilerRelease) opts.push('--release', model.build.compilerRelease);
      else {
        if (model.build.compilerSource) opts.push('-source', model.build.compilerSource);
        if (model.build.compilerTarget) opts.push('-target', model.build.compilerTarget);
      }
      if (model.build.compilerEncoding) opts.push('-encoding', model.build.compilerEncoding);
      opts.push(...model.build.compilerArgs);

      await log(`[INFO] Compiling ${count} source file${count === 1 ? '' : 's'} with WasmGC javac to ${destDir}\n`);
      const res = await compiler.compile({
        files: filesObj,
        jarEntries,
        cpFiles,
        options: normalizeJavacOptions(opts),
      });

      if (res.diagnostics && res.diagnostics.length) {
        await writeOut(ctx.stderr, res.diagnostics.join('\n') + '\n');
      }
      if (!res.ok) return { ok: false, count };
      jarCache.markLoaded(cacheKeys);

      const outEntries = [];
      for (const [rel, b64] of Object.entries(res.classes || {})) {
        const bytes = base64ToBytes(b64);
        outEntries.push([rel, bytes]);
        if (label === 'main') compiledMainClasses.set(rel, bytes);
        if (label === 'test') compiledTestClasses.set(rel, bytes);
      }
      await writeGuestFilesTar(vm, destDir, outEntries, { user, signal: ctx.signal });
      return { ok: true, count, classCount: outEntries.length, compileMs: res.compileMs };
    }

    // Phase: process-resources
    if (maxPhaseIdx >= LIFECYCLE_PHASES.indexOf('process-resources')) {
      await log(`[INFO] --- resources:3.3.1:resources (default-resources) @ ${model.artifactId} ---\n`);
      const copied = await copyResources(model.build.resources, outDir);
      mainResourceEntries.push(...copied);
      if (copied.length) {
        await log(`[INFO] Copying ${copied.length} resource${copied.length === 1 ? '' : 's'} from ${model.build.resources[0]?.directory || 'src/main/resources'} to ${model.build.outputDirectory}\n`);
      }
    }

    // Phase: compile
    if (maxPhaseIdx >= LIFECYCLE_PHASES.indexOf('compile') || doExecJava) {
      await log(`[INFO] --- compiler:3.13.0:compile (default-compile) @ ${model.artifactId} ---\n`);
      const comp = await compileSourceTree(srcDir, outDir, compileJars, null, 'main');
      if (!comp.ok) {
        await writeOut(ctx.stderr, `[ERROR] COMPILATION ERROR\n[INFO] BUILD FAILURE\n`);
        return 1;
      }
    }

    // Phase: process-test-resources & test-compile
    if (!skipTests && maxPhaseIdx >= LIFECYCLE_PHASES.indexOf('test-compile')) {
      await log(`[INFO] --- resources:3.3.1:testResources (default-testResources) @ ${model.artifactId} ---\n`);
      const tCopied = await copyResources(model.build.testResources, testOutDir);
      testResourceEntries.push(...tCopied);
      if (tCopied.length) {
        await log(`[INFO] Copying ${tCopied.length} resource${tCopied.length === 1 ? '' : 's'} from ${model.build.testResources[0]?.directory || 'src/test/resources'} to ${model.build.testOutputDirectory}\n`);
      } else {
        await log(`[INFO] skip non existing resourceDirectory ${resolveGuestPath(projectDir, model.build.testResources[0]?.directory || 'src/test/resources')}\n`);
      }
      await log(`[INFO] --- compiler:3.13.0:testCompile (default-testCompile) @ ${model.artifactId} ---\n`);
      const tComp = await compileSourceTree(testSrcDir, testOutDir, testJars, compiledMainClasses, 'test');
      if (!tComp.ok) {
        await writeOut(ctx.stderr, `[ERROR] TEST COMPILATION ERROR\n[INFO] BUILD FAILURE\n`);
        return 1;
      }
    }

    // Phase: test (Surefire 3.2.5 — Tier-1 Pure-Browser Wasm/V8 JIT JUnit 5/4 Runner + Tier-2 Guest OpenJDK fallback!)
    if (!skipTests && maxPhaseIdx >= LIFECYCLE_PHASES.indexOf('test')) {
      await log(`[INFO] --- surefire:3.2.5:test (default-test) @ ${model.artifactId} ---\n`);
      // Gather main & test classes + resources (reuse in-memory maps when already compiled in this run!)
      let mainClsMap = compiledMainClasses;
      let testClsMap = compiledTestClasses;
      const resMap = new Map();
      for (const [k, v] of mainResourceEntries) resMap.set(k.replace(/^\.\//, ''), v);
      for (const [k, v] of testResourceEntries) resMap.set(k.replace(/^\.\//, ''), v);

      if (testClsMap.size === 0) {
        const tarTest = await guestExec(vm, `if [ -d ${shQuote(testOutDir)} ]; then cd ${shQuote(testOutDir)} && tar -cf - . 2>/dev/null; fi`, { user, encoding: 'buffer', signal: ctx.signal });
        if (tarTest.stdout?.length) {
          testClsMap = new Map();
          for (const [rel, raw] of untar(tarTest.stdout)) {
            const clean = rel.replace(/^\.\//, '');
            if (clean.endsWith('.class')) testClsMap.set(clean, raw);
            else resMap.set(clean, raw);
          }
        }
      }
      if (mainClsMap.size === 0 && testClsMap.size > 0) {
        const tarMain = await guestExec(vm, `if [ -d ${shQuote(outDir)} ]; then cd ${shQuote(outDir)} && tar -cf - . 2>/dev/null; fi`, { user, encoding: 'buffer', signal: ctx.signal });
        if (tarMain.stdout?.length) {
          mainClsMap = new Map();
          for (const [rel, raw] of untar(tarMain.stdout)) {
            const clean = rel.replace(/^\.\//, '');
            if (clean.endsWith('.class')) mainClsMap.set(clean, raw);
            else if (!resMap.has(clean)) resMap.set(clean, raw);
          }
        }
      }

      const clsList = [];
      for (const rel of testClsMap.keys()) {
        const clean = rel.replace(/^\.\//, '');
        if (!clean.endsWith('.class') || clean.includes('$')) continue;
        const base = clean.split('/').pop();
        if (base.endsWith('Test.class') || base.startsWith('Test') || base.endsWith('Tests.class')) {
          clsList.push(clean.slice(0, -6).replace(/\//g, '.'));
        }
      }
      clsList.sort();

      if (!clsList.length) {
        await log(`[INFO] No tests to run.\n`);
      } else {
        // Tier 1: Try Pure-Browser Wasm/V8 JIT JUnit 5/4 Runner first!
        let ranFast = false;
        let fastReason = '';
        let junitRes = null;
        const testOutBuf = [];
        const testErrBuf = [];
        try {
          const jvm = new WasmJvm({
            stdout: (s) => testOutBuf.push(s),
            stderr: (s) => testErrBuf.push(s),
            resources: resMap,
          });
          for (const [, raw] of mainClsMap) jvm.defineClass(raw);
          for (const [, raw] of testClsMap) jvm.defineClass(raw);
          junitRes = jvm.runJUnitTests(clsList);
          if (junitRes.ran) ranFast = true;
          else fastReason = junitRes.reason || 'unsupported class';
        } catch (err) {
          fastReason = String(err?.message || err);
        }

        if (ranFast && junitRes) {
          await log(`[INFO] Using Wasm/V8 JIT JUnitPlatformProvider\n`);
          await log(`[INFO] \n[INFO] -------------------------------------------------------\n[INFO]  T E S T S\n[INFO] -------------------------------------------------------\n`);
          const xmlEntries = [];
          const xmlEsc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
          const failLines = [];
          const errLines = [];

          for (const cr of junitRes.classResults) {
            await log(`[INFO] Running ${cr.className}\n`);
            const secStr = (cr.elapsedMs / 1000).toFixed(3);
            const bad = cr.failures > 0 || cr.errors > 0;
            await log(`${bad ? '[ERROR]' : '[INFO]'} Tests run: ${cr.run}, Failures: ${cr.failures}, Errors: ${cr.errors}, Skipped: ${cr.skipped}, Time elapsed: ${secStr} s${bad ? ' <<< FAILURE!' : ''} -- in ${cr.className}\n`);
            const caseXml = [];
            for (const c of cr.cases) {
              const cSec = (c.elapsedMs / 1000).toFixed(3);
              if (c.status === 'pass') {
                caseXml.push(`  <testcase name="${xmlEsc(c.name)}" classname="${xmlEsc(cr.className)}" time="${cSec}"/>`);
              } else if (c.status === 'skipped') {
                caseXml.push(`  <testcase name="${xmlEsc(c.name)}" classname="${xmlEsc(cr.className)}" time="0"><skipped/></testcase>`);
              } else if (c.status === 'failure') {
                failLines.push(`[ERROR]   ${cr.className.split('.').pop()}.${c.name}: ${c.message}`);
                caseXml.push(`  <testcase name="${xmlEsc(c.name)}" classname="${xmlEsc(cr.className)}" time="${cSec}"><failure type="${xmlEsc(c.type)}" message="${xmlEsc(c.message)}"/></testcase>`);
              } else {
                errLines.push(`[ERROR]   ${cr.className.split('.').pop()}.${c.name}: ${c.message}`);
                caseXml.push(`  <testcase name="${xmlEsc(c.name)}" classname="${xmlEsc(cr.className)}" time="${cSec}"><error type="${xmlEsc(c.type)}" message="${xmlEsc(c.message)}"/></testcase>`);
              }
            }
            const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${xmlEsc(cr.className)}" time="${secStr}" tests="${cr.run}" errors="${cr.errors}" skipped="${cr.skipped}" failures="${cr.failures}">\n${caseXml.join('\n')}\n</testsuite>\n`;
            xmlEntries.push([`TEST-${cr.className}.xml`, enc.encode(xml)]);
          }

          if (xmlEntries.length) {
            await writeGuestFilesTar(vm, posixJoin(targetDir, 'surefire-reports'), xmlEntries, { user, signal: ctx.signal });
          }

          await log(`[INFO] \n[INFO] Results:\n[INFO] \n`);
          if (failLines.length) {
            await writeOut(ctx.stderr, `[ERROR] Failures:\n${failLines.join('\n')}\n[INFO] \n`);
          }
          if (errLines.length) {
            await writeOut(ctx.stderr, `[ERROR] Errors:\n${errLines.join('\n')}\n[INFO] \n`);
          }
          const badTotal = junitRes.failures > 0 || junitRes.errors > 0;
          await log(`${badTotal ? '[ERROR]' : '[INFO]'} Tests run: ${junitRes.testsRun}, Failures: ${junitRes.failures}, Errors: ${junitRes.errors}, Skipped: ${junitRes.skipped}\n[INFO] \n`);
          if (badTotal) {
            await writeOut(ctx.stderr, `[INFO] ------------------------------------------------------------------------\n[INFO] BUILD FAILURE\n[INFO] ------------------------------------------------------------------------\n[ERROR] There are test failures.\n`);
            return 1;
          }
        } else {
          // Tier 2 transparent fallback: delegate real Surefire execution to guest OpenJDK 17!
          await log(`[INFO] Delegating Surefire tests (${fastReason}) to guest OpenJDK 17...\n`);
          const tr = await guestExec(
            vm,
            `/usr/bin/mvn ${offline ? '-o ' : ''}surefire:test`,
            {
              cwd: projectDir,
              user,
              env: { ...ctx.env, MAVEN_OPTS: ctx.env?.MAVEN_OPTS || '-XX:+TieredCompilation -XX:TieredStopAtLevel=1 -XX:+UseSerialGC -Xmx512m' },
              signal: ctx.signal,
            }
          );
          if (tr.stdout) await writeOut(ctx.stdout, tr.stdout);
          if (tr.stderr) await writeOut(ctx.stderr, tr.stderr);
          if (tr.exitCode !== 0) return tr.exitCode ?? 1;
        }
      }
    }

    // Phase: package
    let builtJarBytes = null;
    const jarName = `${model.build.finalName}.jar`;
    const jarPath = posixJoin(targetDir, jarName);
    if (maxPhaseIdx >= LIFECYCLE_PHASES.indexOf('package') && model.packaging !== 'pom') {
      await log(`[INFO] --- jar:3.4.2:jar ---\n`);
      // Pull full outDir in case classes existed before compile
      const jarEntries = [];
      const manifestLines = [
        'Manifest-Version: 1.0',
        'Created-By: Linux-in-Wasm WasmGC Maven Engine',
      ];
      if (model.build.mainClass) manifestLines.push(`Main-Class: ${model.build.mainClass}`);
      jarEntries.push(['META-INF/MANIFEST.MF', manifestLines.join('\r\n') + '\r\n\r\n']);
      jarEntries.push([
        `META-INF/maven/${model.groupId}/${model.artifactId}/pom.properties`,
        `artifactId=${model.artifactId}\ngroupId=${model.groupId}\nversion=${model.version}\n`,
      ]);
      jarEntries.push([`META-INF/maven/${model.groupId}/${model.artifactId}/pom.xml`, pomRead.stdout]);

      if (compiledMainClasses.size > 0) {
        for (const [rel, raw] of compiledMainClasses) jarEntries.push([rel, raw]);
        for (const [rel, raw] of mainResourceEntries) jarEntries.push([rel, raw]);
      } else {
        const tarOut = await guestExec(vm, `if [ -d ${shQuote(outDir)} ]; then cd ${shQuote(outDir)} && tar -cf - . 2>/dev/null; fi`, { user, encoding: 'buffer', signal: ctx.signal });
        if (tarOut.stdout?.length) {
          for (const [rel, raw] of untar(tarOut.stdout)) jarEntries.push([rel, raw]);
        }
      }

      builtJarBytes = createJar(jarEntries);
      await writeGuestFilesTar(vm, targetDir, [[jarName, builtJarBytes]], { user, signal: ctx.signal });
      await log(`[INFO] Building jar: ${jarPath} (${(builtJarBytes.length / 1024).toFixed(1)} kB)\n`);
    }

    // Phase: install
    if (maxPhaseIdx >= LIFECYCLE_PHASES.indexOf('install')) {
      await log(`[INFO] --- install:3.1.3:install ---\n`);
      const pomRel = m2ArtifactRelPath(model.groupId, model.artifactId, model.version, 'pom');
      const installEntries = [[pomRel, pomRead.stdout]];
      if (builtJarBytes) {
        const jarRel = m2ArtifactRelPath(model.groupId, model.artifactId, model.version, 'jar');
        installEntries.push([jarRel, builtJarBytes]);
      }
      await writeGuestFilesTar(vm, m2Repo, installEntries, { user, signal: ctx.signal });
      await log(`[INFO] Installing ${model.groupId}:${model.artifactId}:${model.version} to ${m2Repo}\n`);
    }

    // Optional exec:java
    if (doExecJava) {
      const mainCls = userProps['exec.mainClass'] || model.build.mainClass;
      if (!mainCls) {
        await writeOut(ctx.stderr, '[ERROR] exec:java requires -Dexec.mainClass=<ClassName>\n');
        return 1;
      }
      const cp = [outDir, ...compileJars].join(':');
      const execArgs = userProps['exec.args'] ? userProps['exec.args'].split(/\s+/) : [];
      if (fastJavaRunner) {
        const rc = await fastJavaRunner({ vm, ctx, cp, mainClass: mainCls, appArgs: execArgs });
        if (rc !== null) return rc;
      }
      const cmd = `/usr/bin/java -XX:+TieredCompilation -XX:TieredStopAtLevel=1 -XX:+UseSerialGC -cp ${shQuote(cp)} ${shQuote(mainCls)} ${execArgs.map(shQuote).join(' ')}`;
      const r = await guestExec(vm, cmd, { cwd: projectDir, user, signal: ctx.signal });
      if (r.stdout) await writeOut(ctx.stdout, r.stdout);
      if (r.stderr) await writeOut(ctx.stderr, r.stderr);
      if (r.exitCode !== 0) return r.exitCode ?? 1;
    }

    const sec = ((performance.now() - tBuild0) / 1000).toFixed(3);
    await log(`[INFO] ------------------------------------------------------------------------\n`);
    await log(`[INFO] BUILD SUCCESS\n`);
    await log(`[INFO] ------------------------------------------------------------------------\n`);
    await log(`[INFO] Total time:  ${sec} s [WasmGC native]\n`);
    await log(`[INFO] ------------------------------------------------------------------------\n`);
    return 0;
  };
}

// ============================================================================
// 3. 2-TIER HYBRID `java` HOST COMMAND (/run/kw/bin/java)
// Tier 1: Clean-Room Bytecode -> Native WebAssembly Binary + V8 TurboFan JIT
//         (runs pure Java / OOP / Streams / Records / Lambdas / Math at ~1x host speed!)
// Tier 2: Transparent auto-tuned Linux OpenJDK 21 (/usr/bin/java -XX:TieredStopAtLevel=1
//         -XX:+UseSerialGC) for sockets, files, threads, reflection, Swing, JNI, or --jvm!
// ============================================================================
export function createJavaCommand({ getVm }) {
  const jarClassCache = new Map(); // "path@sig" -> Map<relClassPath, Uint8Array>

  async function runGuestOpenJdk(vm, ctx, rawArgs) {
    const user = ctx.uid === 0 ? 'root' : ctx.uid;
    // Inject fast C1+SerialGC flags unless user already specified custom JIT/GC/version/help flags
    const hasCustomVmFlag = rawArgs.some((a) =>
      a === '-version' || a === '--version' || a === '-help' || a === '--help' || a === '-h' ||
      a === '-Xint' || a === '-Xcomp' || a.startsWith('-XX:') || a.startsWith('-Xshare')
    );
    const tuned = hasCustomVmFlag
      ? rawArgs
      : ['-XX:+TieredCompilation', '-XX:TieredStopAtLevel=1', '-XX:+UseSerialGC', ...rawArgs];
    const cmd = `/usr/bin/java ${tuned.map(shQuote).join(' ')}`;
    const res = await guestExec(vm, cmd, { cwd: ctx.cwd, user, env: ctx.env, signal: ctx.signal });
    if (res.stdout) await writeOut(ctx.stdout, res.stdout);
    if (res.stderr) await writeOut(ctx.stderr, res.stderr);
    return res.exitCode ?? 1;
  }

  return async function javaCommand(ctx) {
    const vm = getVm();
    const args = [...ctx.args];
    const user = ctx.uid === 0 ? 'root' : ctx.uid;

    // Escape hatch: --jvm or JAVA_ENGINE=jvm
    const jvmIdx = args.indexOf('--jvm');
    if (jvmIdx >= 0 || ctx.env?.JAVA_ENGINE === 'jvm') {
      if (jvmIdx >= 0) args.splice(jvmIdx, 1);
      return runGuestOpenJdk(vm, ctx, args);
    }

    if (args.length === 0) return runGuestOpenJdk(vm, ctx, args);

    // Parse java CLI args to see if eligible for Tier-1 Wasm+V8 JIT
    let cpSpec = ctx.env?.CLASSPATH || '.';
    let jarFile = null;
    let mainClass = null;
    let appArgs = [];
    let forceGuest = false;

    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if ((a === '-cp' || a === '-classpath' || a === '--class-path') && i + 1 < args.length) {
        cpSpec = args[++i];
      } else if (a === '-jar' && i + 1 < args.length) {
        jarFile = resolveGuestPath(ctx.cwd, args[++i]);
        appArgs = args.slice(i + 1);
        break;
      } else if (a === '-version' || a === '--version' || a === '-help' || a === '--help' || a === '-h' ||
                 a.startsWith('-D') || a.startsWith('-agentlib') || a.startsWith('-javaagent') ||
                 a.startsWith('--add-') || a === '-m' || a === '--module' || a === '-Xint' || a === '-Xcomp') {
        forceGuest = true;
        break;
      } else if (a.startsWith('-X') || a.startsWith('-ea') || a.startsWith('-da') || a.startsWith('-server') || a.startsWith('-client')) {
        // Standard heap/mode flags like -Xmx512m -XX:... can be ignored by Tier 1 (V8 manages heap!)
        if (a.startsWith('-XX:') && !a.includes('Tiered') && !a.includes('SerialGC') && !a.includes('G1GC')) {
          forceGuest = true;
          break;
        }
      } else if (a.startsWith('-')) {
        forceGuest = true;
        break;
      } else {
        mainClass = a;
        appArgs = args.slice(i + 1);
        break;
      }
    }

    if (forceGuest || (!mainClass && !jarFile) || (mainClass && mainClass.endsWith('.java'))) {
      return runGuestOpenJdk(vm, ctx, args);
    }

    try {
      const cpEntries = jarFile ? [jarFile] : cpSpec.split(':').filter(Boolean).map((p) => resolveGuestPath(ctx.cwd, p));
      const classBytesList = [];
      const resourcesMap = new Map();
      let detectedMain = mainClass;

      // Split into JARs vs directories
      const jarPaths = cpEntries.filter((p) => p.endsWith('.jar') || p.endsWith('.zip'));
      const dirPaths = cpEntries.filter((p) => !p.endsWith('.jar') && !p.endsWith('.zip'));

      // Skip parsing massive third-party library JARs whose APIs are natively bridged in Tier-1
      const isBridgedLibJar = (p) => /(?:commons-lang3|commons-io|gson-|slf4j-|junit-|opentest4j|apiguardian)/.test(p);

      // Pull JARs (cached by stat signature!)
      const activeJars = jarPaths.filter((p) => p === jarFile || !isBridgedLibJar(p));
      if (activeJars.length) {
        const statCmd = `for f in ${activeJars.map(shQuote).join(' ')}; do if [ -f "$f" ]; then stat -c '%s:%Y' "$f" 2>/dev/null || wc -c < "$f"; else echo MISSING; fi; done`;
        const stRes = await guestExec(vm, statCmd, { user, signal: ctx.signal });
        const sigs = stRes.stdout.split(/\r?\n/);
        const uncached = [];
        const keys = [];
        for (let i = 0; i < activeJars.length; i++) {
          const sig = (sigs[i] || '').trim();
          if (!sig || sig === 'MISSING') continue;
          const k = `${activeJars[i]}@${sig}`;
          keys.push([activeJars[i], k]);
          if (!jarClassCache.has(k)) uncached.push(activeJars[i]);
        }
        if (uncached.length) {
          const pulled = await readGuestFilesTar(vm, '/', uncached.map((p) => p.replace(/^\/+/, '')), { user, signal: ctx.signal });
          for (const [p, k] of keys) {
            if (!uncached.includes(p)) continue;
            const raw = pulled.get(p.replace(/^\/+/, ''));
            if (!raw) continue;
            const entries = await unzipEntries(raw, (n) => !n.endsWith('/') && !n.startsWith('META-INF/versions/') && n !== 'module-info.class');
            jarClassCache.set(k, entries);
          }
        }
        for (const [p, k] of keys) {
          const entries = jarClassCache.get(k);
          if (!entries) continue;
          if (jarFile && p === jarFile && !detectedMain && entries.has('META-INF/MANIFEST.MF')) {
            const mf = dec.decode(entries.get('META-INF/MANIFEST.MF'));
            const m = mf.match(/^Main-Class:\s*(\S+)/m);
            if (m) detectedMain = m[1].trim();
          }
          for (const [name, raw] of entries) {
            if (name.endsWith('.class') && !name.endsWith('module-info.class')) classBytesList.push(raw);
            else if (!name.startsWith('META-INF/')) resourcesMap.set(name, raw);
          }
        }
      }

      // Pull .class & resource files from directories in ONE batched tar command per dir!
      for (const dir of dirPaths) {
        const tarRes = await guestExec(
          vm,
          `if [ -d ${shQuote(dir)} ]; then cd ${shQuote(dir)} && tar -cf - . 2>/dev/null; fi`,
          { user, encoding: 'buffer', signal: ctx.signal }
        );
        if (tarRes.stdout && tarRes.stdout.length > 0) {
          for (const [rel, raw] of untar(tarRes.stdout)) {
            const clean = rel.replace(/^\.\//, '');
            if (clean.endsWith('.class') && !clean.endsWith('module-info.class')) classBytesList.push(raw);
            else resourcesMap.set(clean, raw);
          }
        }
      }

      if (!detectedMain || !classBytesList.length) {
        return runGuestOpenJdk(vm, ctx, args);
      }

      // Verify strict Tier-1 eligibility BEFORE printing a single byte!
      const outChunks = [];
      const errChunks = [];
      const jvm = new WasmJvm({
        stdout: (s) => outChunks.push(s),
        stderr: (s) => errChunks.push(s),
        resources: resourcesMap,
      });
      for (const buf of classBytesList) jvm.defineClass(buf);

      const res = jvm.runMain(detectedMain, appArgs);
      if (!res.ran) {
        // Transparent Tier-2 fallback to full real Linux OpenJDK 21!
        return runGuestOpenJdk(vm, ctx, args);
      }

      if (outChunks.length) await writeOut(ctx.stdout, outChunks.join(''));
      if (errChunks.length) await writeOut(ctx.stderr, errChunks.join(''));
      return 0;
    } catch (err) {
      // If Tier-1 hits any unsupported edge case before committing output, cleanly fall back to real Linux OpenJDK 21!
      const msg = String(err?.message || err);
      if (/Unsupported |NoSuchMethodError/.test(msg)) {
        return runGuestOpenJdk(vm, ctx, args);
      }
      await writeOut(ctx.stderr, `Exception in thread "main" ${msg}\n`);
      return 1;
    }
  };
}
