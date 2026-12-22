// Portable AOT builder for javac-wasm.js + javac-wasm.js.wasm using GraalVM 25+ svm-wasm (WASMGC) + Binaryen wasm-as.
// Works completely offline once GraalVM 25+ EA (with svm-wasm), Binaryen (wasm-as), and a C compiler (gcc/clang) are on disk.
//
// Usage:
//   GRAAL_HOME=/path/to/graalvm-25 BINARYEN_BIN=/path/to/binaryen/bin GCC_BIN=/path/to/gcc/bin node build-wasm-javac.mjs
// Optional:
//   OUT_DIR=/path/to/output   (defaults to ./dist)

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";

const HERE = import.meta.dirname;
const IS_WIN = process.platform === "win32";
const EXE = IS_WIN ? ".exe" : "";

const GRAAL_HOME = process.env.GRAAL_HOME || "";
const BINARYEN_BIN = process.env.BINARYEN_BIN || "";
const GCC_BIN = process.env.GCC_BIN || "";
const SRC_DIR = path.join(HERE, "src");
const CLASSES_DIR = path.join(HERE, "classes");
const DIST_DIR = path.resolve(process.env.OUT_DIR || path.join(HERE, "dist"));
const TMP_DIR = path.join(HERE, "tmp");

if (!GRAAL_HOME || !fs.existsSync(GRAAL_HOME)) {
  console.error("Error: Set GRAAL_HOME to an Oracle GraalVM 25+ directory containing lib/svm/tools/svm-wasm.");
  process.exit(1);
}

const WASM_AS = BINARYEN_BIN ? path.join(BINARYEN_BIN, `wasm-as${EXE}`) : `wasm-as${EXE}`;
const GCC_EXE = GCC_BIN ? path.join(GCC_BIN, `gcc${EXE}`) : `gcc${EXE}`;
const JAVAC_EXE = path.join(GRAAL_HOME, "bin", `javac${EXE}`);
const JAVA_EXE = path.join(GRAAL_HOME, "bin", `java${EXE}`);
const JAR_EXE = path.join(GRAAL_HOME, "bin", `jar${EXE}`);

fs.mkdirSync(CLASSES_DIR, { recursive: true });
fs.mkdirSync(DIST_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });

function listJars(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith(".jar"))
    .map((f) => path.join(dir, f));
}

const builderMp = [
  ...listJars(path.join(GRAAL_HOME, "lib", "truffle")),
  ...listJars(path.join(GRAAL_HOME, "lib", "svm", "builder")),
  ...listJars(path.join(GRAAL_HOME, "lib", "svm", "tools", "svm-wasm", "builder")),
];
const builderJarNames = new Set(builderMp.map((p) => path.basename(p)));
const imageMp = listJars(path.join(GRAAL_HOME, "lib", "svm"))
  .filter((p) => !builderJarNames.has(path.basename(p)));

// Step 1: Compile JavacWasmService, PreLoadedJdk, WasmNoCCompilerFeature with GraalVM's javac
console.log("[build-wasm-javac] Step 1/2: Compiling builder Java sources...");
const javaSources = [
  path.join(SRC_DIR, "com", "linuxwasm", "javac", "PreLoadedJdk.java"),
  path.join(SRC_DIR, "com", "linuxwasm", "javac", "JavacWasmService.java"),
  path.join(SRC_DIR, "com", "linuxwasm", "javac", "WasmNoCCompilerFeature.java"),
];
const javacArgs = [
  "--module-path", [...builderMp, ...imageMp].join(path.delimiter),
  "--add-modules", "ALL-MODULE-PATH,jdk.compiler,java.compiler,org.graalvm.webimage.api",
  "--add-exports=org.graalvm.nativeimage.builder/com.oracle.svm.hosted.c.codegen=ALL-UNNAMED",
  "--add-exports=org.graalvm.nativeimage.builder/com.oracle.svm.hosted.jdk=ALL-UNNAMED",
  "-d", CLASSES_DIR,
  ...javaSources,
];
const jc = spawnSync(JAVAC_EXE, javacArgs, { stdio: "inherit" });
if (jc.status !== 0) process.exit(jc.status ?? 1);

// Step 2: Read graal-compiler-flags-25.config from svm-driver.jar (pure cross-platform via jar -xf)
const driverJar = path.join(GRAAL_HOME, "lib", "graalvm", "svm-driver.jar");
const flagsFile = path.join(TMP_DIR, "graal-compiler-flags-25.config");
execFileSync(JAR_EXE, ["-xf", driverJar, "graal-compiler-flags-25.config"], { cwd: TMP_DIR, stdio: "inherit" });
const compilerFlags = fs.readFileSync(flagsFile, "utf8")
  .split(/\r?\n/)
  .map((s) => s.trim())
  .filter(Boolean);

// Detect GraalVM release version from GRAAL_HOME/release if present
let graalVersion = "25.7.0-dev";
const relPath = path.join(GRAAL_HOME, "release");
if (fs.existsSync(relPath)) {
  const m = fs.readFileSync(relPath, "utf8").match(/GRAALVM_VERSION="?([^"\r\n]+)"?/);
  if (m) graalVersion = m[1].trim();
}

const wasmExports = [
  "--add-exports=java.base/jdk.internal.misc=org.graalvm.extraimage.builder",
  "--add-exports=java.base/jdk.internal.reflect=org.graalvm.extraimage.builder",
  "--add-exports=java.base/jdk.internal.util=org.graalvm.extraimage.builder",
  "--add-exports=java.base/sun.nio.ch=org.graalvm.extraimage.builder",
  "--add-exports=java.base/sun.security.provider=org.graalvm.extraimage.builder",
  "--add-exports=java.base/sun.util.calendar=org.graalvm.extraimage.builder",
  "--add-exports=jdk.internal.vm.ci/jdk.vm.ci.code.site=org.graalvm.extraimage.builder",
  "--add-exports=jdk.internal.vm.ci/jdk.vm.ci.code=com.oracle.svm.extraimage_enterprise,org.graalvm.extraimage.builder",
  "--add-exports=jdk.internal.vm.ci/jdk.vm.ci.common=com.oracle.svm.extraimage_enterprise,org.graalvm.extraimage.builder",
  "--add-exports=jdk.internal.vm.ci/jdk.vm.ci.meta.annotation=com.oracle.svm.extraimage_enterprise,org.graalvm.extraimage.builder",
  "--add-exports=jdk.internal.vm.ci/jdk.vm.ci.meta=com.oracle.svm.extraimage_enterprise,org.graalvm.extraimage.builder",
];

const vmArgs = [
  "-Xss10m",
  `-Xmx${process.env.WASM_JAVAC_XMX || "14g"}`,
  "-XX:+UseParallelGC",
  "-XX:GCTimeRatio=9",
  "-XX:+ExitOnOutOfMemoryError",
  "-Djava.awt.headless=true",
  `-Dorg.graalvm.version=${graalVersion}`,
  "-Dcom.oracle.graalvm.isaot=true",
  "-Djava.system.class.loader=com.oracle.svm.hosted.NativeImageSystemClassLoader",
  "-Djava.util.concurrent.ForkJoinPool.common.exceptionHandler=com.oracle.svm.hosted.CommonPoolUncaughtExceptionHandler",
  "-Djava.util.concurrent.ForkJoinPool.common.threadFactory=com.oracle.svm.hosted.NativeImageSystemClassLoader$NativeImageForkJoinWorkerThreadFactory",
  "-Dorg.graalvm.nativeimage.imagecode=buildtime",
  "-Xshare:off",
  "--enable-native-access=org.graalvm.nativeimage.builder",
  `-Dwasm.as.path=${WASM_AS}`,
  `-Dgcc.exe.path=${GCC_EXE}`,
  "--add-exports=org.graalvm.nativeimage.builder/com.oracle.svm.hosted.c.codegen=ALL-UNNAMED",
  "--add-exports=org.graalvm.nativeimage.builder/com.oracle.svm.hosted.jdk=ALL-UNNAMED",
  ...compilerFlags,
  ...wasmExports,
  "--module-path", builderMp.join(path.delimiter),
  "--add-modules=ALL-MODULE-PATH,jdk.compiler,java.compiler,java.logging,java.xml,java.sql,java.net.http,java.management,java.naming,java.prefs,java.scripting,java.instrument,java.security.jgss,java.security.sasl,java.transaction.xa,jdk.httpserver,jdk.unsupported,org.graalvm.webimage.api",
  "-m", "org.graalvm.nativeimage.builder/com.oracle.svm.hosted.NativeImageGeneratorRunner",
];

const builderArgs = [
  "-imagecp", CLASSES_DIR,
  ...(imageMp.length ? ["-imagemp", imageMp.join(path.delimiter)] : []),
  "-H:Name=javac-wasm",
  `-H:Path=${DIST_DIR}`,
  "-H:Class=com.linuxwasm.javac.JavacWasmService",
  "-H:Backend=WASMGC",
  "-H:-AutoRunVM",
  `-H:WasmAsPath=${WASM_AS}`,
  "-H:+UnlockExperimentalVMOptions",
  "-H:-CheckToolchain",
  "-H:-EnableSecurityServicesFeature",
  `-H:CLibraryPath=${path.join(GRAAL_HOME, "lib", "svm", "clibraries")}`,
  "-H:Features=com.linuxwasm.javac.WasmNoCCompilerFeature",
  `-H:ImageBuildID=${crypto.randomUUID()}`,
  "-H:AddExports=java.base/jdk.internal.misc=org.graalvm.nativeimage.guest",
  "-H:ClassInitialization=com.linuxwasm.javac.PreLoadedJdk:build_time,com.sun.tools.javac:build_time,com.sun.tools.javac.file:run_time,org.graalvm.shadowed.com.google.common:build_time,org.graalvm.shadowed.com.google.jimfs:build_time",
  "-H:IncludeResourceBundles=com.sun.tools.javac.resources.compiler,com.sun.tools.javac.resources.javac,com.sun.tools.javac.resources.version",
  "-H:+ReportExceptionStackTraces",
  "-H:-UnlockExperimentalVMOptions",
];

const vmArgFile = path.join(TMP_DIR, "vm.args");
const quotedVmArgs = vmArgs.map((a) =>
  /[\s"'\\]/.test(a) ? `"${a.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : a
);
fs.writeFileSync(vmArgFile, quotedVmArgs.join("\n"), "utf8");

console.log("[build-wasm-javac] Step 2/2: Building AOT WasmGC javac-wasm.js + javac-wasm.js.wasm...");
const t0 = Date.now();
const pathParts = [BINARYEN_BIN, GCC_BIN, process.env.PATH].filter(Boolean);
const env = { ...process.env, PATH: pathParts.join(path.delimiter) };
const res = spawnSync(JAVA_EXE, [`@${vmArgFile}`, ...builderArgs], {
  stdio: "inherit",
  env,
  cwd: DIST_DIR,
});
console.log(`[build-wasm-javac] Finished with exit code ${res.status} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
process.exit(res.status ?? 1);
