package com.elysium.player;

import android.content.Context;
import android.util.Log;

import java.io.File;
import java.io.FileWriter;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * 崩溃 / 桥调用面包屑（beta10）。
 *
 * 背景：beta9 真机「唱完闪退」无法定位 —— 用户侧没有 adb，原生 tombstone 拿不到。
 * 这层把三类证据落到 getExternalFilesDir/crash-log.txt（应用外部目录）：
 *   1. 每个桥方法的进出 —— 哪个 JNI 调用前后断的；
 *   2. 未捕获 Java 异常（完整栈，链回系统默认 handler，崩溃对话框照常出现）；
 *   3. 原生侧 SIGSEGV/SIGABRT 等由 C++ 面包屑兜底（见 oboe_karaoke.cpp blogLine）。
 * 自检面板经 crashLog() 桥直接读尾部；整份文件经 shareCrashLog() 分享桥交出
 * （Android 11+ 分区存储下普通文件管理器进不去 Android/data）。超 1MB 滚到
 * crash-log.1.txt。任何写失败都静默 —— 诊断层绝不能反过来把应用搞崩。
 */
public final class CrashLog {

    private static volatile File file;
    private static final SimpleDateFormat FMT =
            new SimpleDateFormat("MM-dd HH:mm:ss.SSS", Locale.US);
    /** 当前文件超过 1MB 就滚成 .1：日志只增不删会无界膨胀，但整份证据仍要可分享。 */
    private static final long MAX_BYTES = 1024 * 1024;
    /** 旧代 .1 按 14 天自动过期：证据价值随 beta 反馈周期衰减，生命周期不依赖人。 */
    private static final long MAX_AGE_MS = 14 * 86400L * 1000L;
    /** log() 是高频路径，别每次都 stat：按写行数攒够 512 次才查一次长度。 */
    private static int writes;

    private CrashLog() {}

    public static void init(Context ctx) {
        try {
            File dir = ctx.getExternalFilesDir(null);
            if (dir != null) {
                file = new File(dir, "crash-log.txt");
                expireOld();
                rotateIfNeeded();
            }
        } catch (Throwable ignored) {
        }
    }

    /** 旧代 .1 超过 MAX_AGE_MS 自动删；当前文件由轮转兜底，不需要按龄清。 */
    private static void expireOld() {
        try {
            if (file == null) {
                return;
            }
            File prev = new File(file.getParentFile(), "crash-log.1.txt");
            if (prev.exists() && System.currentTimeMillis() - prev.lastModified() > MAX_AGE_MS) {
                prev.delete();
            }
        } catch (Throwable ignored) {
        }
    }

    /** 当前文件超 MAX_BYTES 滚成 crash-log.1.txt（旧代直接顶掉）：最多两代 ~2MB。 */
    private static void rotateIfNeeded() {
        try {
            if (file == null || !file.exists() || file.length() <= MAX_BYTES) {
                return;
            }
            File prev = new File(file.getParentFile(), "crash-log.1.txt");
            if (prev.exists()) {
                prev.delete();
            }
            file.renameTo(prev);
        } catch (Throwable ignored) {
        }
    }

    /** 分享整份日志用（分区存储下文件管理器进不去 Android/data，用户拿不到原文）。 */
    public static File file() {
        return file;
    }

    /** 自检面板「清空日志」：删掉两代文件，下一行日志会自然重建。 */
    public static synchronized void clear() {
        try {
            if (file != null && file.exists()) {
                file.delete();
            }
            if (file != null) {
                File prev = new File(file.getParentFile(), "crash-log.1.txt");
                if (prev.exists()) {
                    prev.delete();
                }
            }
        } catch (Throwable ignored) {
        }
    }

    public static synchronized void log(String line) {
        if (file == null) {
            return;
        }
        if (++writes % 512 == 0) {
            rotateIfNeeded();
        }
        try (FileWriter w = new FileWriter(file, true)) {
            w.write(FMT.format(new Date()));
            w.write(' ');
            w.write(line);
            w.write('\n');
        } catch (Exception ignored) {
        }
    }

    /** 读文件末尾 maxBytes，给自检面板展示；读不到给一句可读的说明。 */
    public static synchronized String tail(int maxBytes) {
        if (file == null || !file.exists() || file.length() == 0) {
            return "暂无记录";
        }
        try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
            long len = raf.length();
            int n = (int) Math.min(maxBytes, len);
            raf.seek(len - n);
            byte[] b = new byte[n];
            raf.readFully(b);
            return new String(b, StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "read failed: " + e;
        }
    }

    /** 链回系统默认 handler：崩溃对话框照常出现，只是我们先留了一份栈。 */
    public static void install() {
        final Thread.UncaughtExceptionHandler prev =
                Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((t, e) -> {
            log("UNCAUGHT thread=" + t.getName() + "\n" + Log.getStackTraceString(e));
            if (prev != null) {
                prev.uncaughtException(t, e);
            }
        });
    }
}
