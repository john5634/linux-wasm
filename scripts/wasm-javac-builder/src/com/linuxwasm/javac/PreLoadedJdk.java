package com.linuxwasm.javac;

import java.io.IOException;
import java.io.InputStream;
import java.lang.classfile.ClassBuilder;
import java.lang.classfile.ClassElement;
import java.lang.classfile.ClassFile;
import java.lang.classfile.ClassModel;
import java.lang.classfile.CodeBuilder;
import java.lang.classfile.CodeModel;
import java.lang.classfile.MethodBuilder;
import java.lang.classfile.MethodElement;
import java.lang.classfile.MethodModel;
import java.lang.module.ModuleFinder;
import java.lang.module.ModuleReader;
import java.lang.module.ModuleReference;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Stream;

import javax.tools.JavaCompiler;
import javax.tools.StandardJavaFileManager;
import javax.tools.ToolProvider;

public final class PreLoadedJdk {
    public static final String SOURCE_PATH = "/src";
    public static final String OUTPUT_PATH = "/out";
    public static final String CLASS_PATH = "/cp";
    public static final String JAVA_HOME = "/jdk";
    public static final String JDK_MODULES = JAVA_HOME + "/lib/modules";

    public static final JavaCompiler COMPILER = ToolProvider.getSystemJavaCompiler();

    private static final byte[] CLASS_MAGIC = new byte[]{(byte) 0xCA, (byte) 0xFE, (byte) 0xBA, (byte) 0xBE};

    private static final String[] MODULES = {
        "java.base",
        "java.logging",
        "java.xml",
        "java.sql",
        "java.net.http",
        "java.management",
        "java.naming",
        "java.prefs",
        "java.scripting",
        "java.compiler",
        "java.instrument",
        "java.security.jgss",
        "java.security.sasl",
        "java.transaction.xa",
        "jdk.httpserver",
        "jdk.unsupported"
    };

    // Flat map: relative path under JDK_MODULES -> stripped class bytes (compact, fast unpack)
    private static final Map<String, byte[]> PRELOADED_FILES = new HashMap<>(16384);

    static {
        initAtBuildTime();
    }

    private static void initAtBuildTime() {
        long t0 = System.nanoTime();
        ModuleFinder mf = ModuleFinder.ofSystem();
        AtomicInteger totalBytes = new AtomicInteger();
        AtomicInteger totalFiles = new AtomicInteger();
        for (String mod : MODULES) {
            Optional<ModuleReference> ref = mf.find(mod);
            if (ref.isEmpty()) continue;
            try (ModuleReader reader = ref.get().open(); Stream<String> names = reader.list()) {
                names.forEach(res -> {
                    if (!res.endsWith(".class") && !res.equals("module-info.class")) return;
                    // Skip internal sun/jdk implementation noise except jdk.unsupported / java.base essentials
                    if (res.startsWith("com/sun/") && !mod.equals("java.base") && !mod.equals("java.compiler") && !mod.equals("jdk.httpserver")) return;
                    try (InputStream is = reader.open(res).orElse(null)) {
                        if (is == null) return;
                        byte[] bytes = is.readAllBytes();
                        if (bytes.length >= 4 && Arrays.equals(bytes, 0, 4, CLASS_MAGIC, 0, 4)) {
                            bytes = eraseMethodBodies(bytes);
                        }
                        PRELOADED_FILES.put(mod + "/" + res, bytes);
                        totalBytes.addAndGet(bytes.length);
                        totalFiles.incrementAndGet();
                    } catch (IOException e) {
                        throw new RuntimeException(e);
                    }
                });
            } catch (IOException e) {
                throw new RuntimeException(e);
            }
        }
        System.err.printf("[PreLoadedJdk] Preloaded %d classes (%.2f MiB) from %d modules in %d ms%n",
            totalFiles.get(), totalBytes.get() / 1048576.0, MODULES.length, (System.nanoTime() - t0) / 1_000_000);
    }

    public static byte[] eraseMethodBodies(byte[] bytes) {
        ClassModel cm = ClassFile.of().parse(bytes);
        return ClassFile.of().build(cm.thisClass().asSymbol(), (ClassBuilder cb) -> {
            for (ClassElement ce : cm) {
                if (ce instanceof MethodModel mm) {
                    cb.withMethod(mm.methodName(), mm.methodType(), mm.flags().flagsMask(), (MethodBuilder mb) -> {
                        for (MethodElement me : mm) {
                            if (me instanceof CodeModel) {
                                mb.withCode((CodeBuilder code) -> code.aconst_null().athrow());
                            } else {
                                mb.with(me);
                            }
                        }
                    });
                } else {
                    cb.with(ce);
                }
            }
        });
    }

    private static boolean fsInitialized = false;

    public static void ensureRuntimeFs() throws IOException {
        if (fsInitialized) return;
        System.setProperty("java.home", JAVA_HOME);
        Path root = Path.of(JDK_MODULES);
        for (Map.Entry<String, byte[]> e : PRELOADED_FILES.entrySet()) {
            Path p = root.resolve(e.getKey());
            Path parent = p.getParent();
            if (parent != null) Files.createDirectories(parent);
            Files.write(p, e.getValue());
        }
        Files.createDirectories(Path.of(CLASS_PATH));
        Files.createDirectories(Path.of(SOURCE_PATH));
        Files.createDirectories(Path.of(OUTPUT_PATH));
        fsInitialized = true;
    }

    public static StandardJavaFileManager newFileManager() throws IOException {
        ensureRuntimeFs();
        StandardJavaFileManager fm = COMPILER.getStandardFileManager(null, Locale.ROOT, null);
        fm.handleOption("-cp", List.of(CLASS_PATH).iterator());
        fm.handleOption("-d", List.of(OUTPUT_PATH).iterator());
        fm.handleOption("--source-path", List.of(SOURCE_PATH).iterator());
        fm.handleOption("--system", List.of(JAVA_HOME).iterator());
        return fm;
    }
}
