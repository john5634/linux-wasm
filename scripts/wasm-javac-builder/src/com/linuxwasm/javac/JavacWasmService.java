package com.linuxwasm.javac;

import java.io.IOException;
import java.io.StringWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.function.Function;
import java.util.stream.Stream;

import javax.tools.Diagnostic;
import javax.tools.DiagnosticListener;
import javax.tools.JavaFileObject;
import javax.tools.StandardJavaFileManager;

import org.graalvm.webimage.api.JS;
import org.graalvm.webimage.api.JSBoolean;
import org.graalvm.webimage.api.JSNumber;
import org.graalvm.webimage.api.JSObject;
import org.graalvm.webimage.api.JSString;

public final class JavacWasmService {
    private static StandardJavaFileManager cachedFm = null;
    private static final Set<String> loadedJars = new HashSet<>();

    @JS(args = {"fn"}, value = "globalThis.__wasmJavacCompile = fn;")
    private static native void exportCompile(Function<JSObject, JSObject> fn);

    @JS(args = {"fn"}, value = "globalThis.__wasmJavacResetCp = fn;")
    private static native void exportResetCp(Function<JSObject, JSObject> fn);

    @JS.Coerce
    @JS("return Object.keys(obj);")
    private static native JSObject objectKeys(JSObject obj);

    @JS.Coerce
    @JS("return arr.length;")
    private static native int arrayLength(JSObject arr);

    @JS.Coerce
    @JS("return String(arr[idx]);")
    private static native String arrayGetString(JSObject arr, int idx);

    @JS.Coerce
    @JS("return String(obj[key]);")
    private static native String objectGetString(JSObject obj, String key);

    @JS.Coerce
    @JS("return obj[key] != null;")
    private static native boolean objectHas(JSObject obj, String key);

    @JS.Coerce
    @JS("return obj[key];")
    private static native JSObject objectGetObj(JSObject obj, String key);

    @JS.Coerce
    @JS("return [];")
    private static native JSObject newJsArray();

    @JS.Coerce
    @JS("arr.push(val);")
    private static native void arrayPushString(JSObject arr, String val);

    public static void main(String[] args) throws Exception {
        long t0 = System.nanoTime();
        cachedFm = PreLoadedJdk.newFileManager();
        long initMs = (System.nanoTime() - t0) / 1_000_000;
        System.err.println("[JavacWasm] Ready (JIMFS + JDK modules initialized in " + initMs + " ms)");
        exportCompile(JavacWasmService::handleCompile);
        exportResetCp(JavacWasmService::handleResetCp);
    }

    private static void deleteTree(Path dir) throws IOException {
        if (!Files.exists(dir)) return;
        try (Stream<Path> s = Files.list(dir)) {
            for (Path p : s.toList()) {
                if (Files.isDirectory(p)) deleteTree(p);
                Files.deleteIfExists(p);
            }
        }
    }

    private static JSObject handleResetCp(JSObject unused) {
        JSObject res = JSObject.create();
        try {
            deleteTree(Path.of(PreLoadedJdk.CLASS_PATH));
            loadedJars.clear();
            cachedFm = PreLoadedJdk.newFileManager();
            res.set("ok", JSBoolean.of(true));
        } catch (Throwable t) {
            res.set("ok", JSBoolean.of(false));
            res.set("error", JSString.of(t.toString()));
        }
        return res;
    }

    private static JSObject handleCompile(JSObject req) {
        long tStart = System.nanoTime();
        JSObject res = JSObject.create();
        try {
            if (cachedFm == null) cachedFm = PreLoadedJdk.newFileManager();
            Path srcRoot = Path.of(PreLoadedJdk.SOURCE_PATH);
            Path outRoot = Path.of(PreLoadedJdk.OUTPUT_PATH);
            Path cpRoot = Path.of(PreLoadedJdk.CLASS_PATH);

            // Clean previous src and out trees (keep cached classpath entries!)
            deleteTree(srcRoot);
            deleteTree(outRoot);

            // Optional: pre-unpacked classpath JAR batches (map: jarKey -> { relPath -> base64 class bytes })
            // Unpacked in JS using native browser DecompressionStream('deflate-raw') / Node zlib to avoid JNI libzip.
            boolean cpChanged = false;
            if (objectHas(req, "jarEntries")) {
                JSObject jarsObj = objectGetObj(req, "jarEntries");
                JSObject jarKeys = objectKeys(jarsObj);
                int nJars = arrayLength(jarKeys);
                Base64.Decoder b64 = Base64.getDecoder();
                for (int i = 0; i < nJars; i++) {
                    String key = arrayGetString(jarKeys, i);
                    if (loadedJars.contains(key)) continue;
                    JSObject entriesObj = objectGetObj(jarsObj, key);
                    JSObject entryKeys = objectKeys(entriesObj);
                    int nEntries = arrayLength(entryKeys);
                    for (int j = 0; j < nEntries; j++) {
                        String name = arrayGetString(entryKeys, j);
                        Path target = cpRoot.resolve(name).normalize();
                        if (!target.startsWith(cpRoot)) continue;
                        Path parent = target.getParent();
                        if (parent != null) Files.createDirectories(parent);
                        Files.write(target, b64.decode(objectGetString(entriesObj, name)));
                    }
                    loadedJars.add(key);
                    cpChanged = true;
                }
            }
            // Optional: raw classpath .class files (map: relPath -> base64)
            if (objectHas(req, "cpFiles")) {
                JSObject cpObj = objectGetObj(req, "cpFiles");
                JSObject cpKeys = objectKeys(cpObj);
                int nCp = arrayLength(cpKeys);
                Base64.Decoder b64 = Base64.getDecoder();
                for (int i = 0; i < nCp; i++) {
                    String rel = arrayGetString(cpKeys, i);
                    Path target = cpRoot.resolve(rel).normalize();
                    if (!target.startsWith(cpRoot)) continue;
                    Path parent = target.getParent();
                    if (parent != null) Files.createDirectories(parent);
                    Files.write(target, b64.decode(objectGetString(cpObj, rel)));
                    cpChanged = true;
                }
            }
            if (cpChanged) {
                cachedFm = PreLoadedJdk.newFileManager();
            }

            // Write Java source files (map: relPath -> UTF-8 source text)
            List<Path> sourcePaths = new ArrayList<>();
            JSObject filesObj = objectGetObj(req, "files");
            JSObject fileKeys = objectKeys(filesObj);
            int nFiles = arrayLength(fileKeys);
            for (int i = 0; i < nFiles; i++) {
                String rel = arrayGetString(fileKeys, i);
                String code = objectGetString(filesObj, rel);
                Path p = srcRoot.resolve(rel).normalize();
                if (!p.startsWith(srcRoot)) continue;
                Path parent = p.getParent();
                if (parent != null) Files.createDirectories(parent);
                Files.writeString(p, code, StandardCharsets.UTF_8);
                sourcePaths.add(p);
            }

            // Collect compiler options
            List<String> options = new ArrayList<>();
            if (objectHas(req, "options")) {
                JSObject optsArr = objectGetObj(req, "options");
                int nOpts = arrayLength(optsArr);
                for (int i = 0; i < nOpts; i++) {
                    options.add(arrayGetString(optsArr, i));
                }
            }

            long tCompStart = System.nanoTime();
            List<String> diags = new ArrayList<>();
            DiagnosticListener<JavaFileObject> listener = d -> {
                String loc = d.getSource() != null ? (d.getSource().getName() + ":" + d.getLineNumber() + ": ") : "";
                diags.add(loc + d.getKind().toString().toLowerCase(Locale.ROOT) + ": " + d.getMessage(Locale.ROOT));
            };

            Iterable<? extends JavaFileObject> units = cachedFm.getJavaFileObjectsFromPaths(sourcePaths);
            StringWriter sw = new StringWriter();
            Boolean ok = PreLoadedJdk.COMPILER.getTask(sw, cachedFm, listener, options, null, units).call();
            long compileMs = (System.nanoTime() - tCompStart) / 1_000_000;

            JSObject diagArr = newJsArray();
            for (String d : diags) arrayPushString(diagArr, d);
            if (!sw.toString().isEmpty()) arrayPushString(diagArr, sw.toString());

            JSObject outClasses = JSObject.create();
            int classCount = 0;
            if (Boolean.TRUE.equals(ok)) {
                Base64.Encoder b64 = Base64.getEncoder();
                try (Stream<Path> walk = Files.walk(outRoot)) {
                    for (Path f : walk.toList()) {
                        if (!Files.isRegularFile(f)) continue;
                        String rel = outRoot.relativize(f).toString().replace('\\', '/');
                        outClasses.set(rel, JSString.of(b64.encodeToString(Files.readAllBytes(f))));
                        classCount++;
                    }
                }
            }

            long totalMs = (System.nanoTime() - tStart) / 1_000_000;
            res.set("ok", JSBoolean.of(Boolean.TRUE.equals(ok)));
            res.set("diagnostics", diagArr);
            res.set("classes", outClasses);
            res.set("classCount", JSNumber.of(classCount));
            res.set("compileMs", JSNumber.of((double) compileMs));
            res.set("totalMs", JSNumber.of((double) totalMs));
            return res;
        } catch (Throwable t) {
            JSObject diagArr = newJsArray();
            arrayPushString(diagArr, "Internal javac-wasm error: " + t);
            for (StackTraceElement ste : t.getStackTrace()) {
                arrayPushString(diagArr, "  at " + ste);
            }
            res.set("ok", JSBoolean.of(false));
            res.set("diagnostics", diagArr);
            res.set("classes", JSObject.create());
            res.set("classCount", JSNumber.of(0));
            return res;
        }
    }
}
