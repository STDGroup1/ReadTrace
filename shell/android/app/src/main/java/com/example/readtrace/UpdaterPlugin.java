package com.example.readtrace;

import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Environment;

import com.getcapacitor.JSObject;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;

import java.io.File;

/**
 * #218：应用内下载器 —— 更新卡「前往下载」不再甩给系统浏览器。
 *
 * 背景：APK 直链所在的静态托管 CDN 节点间行为不一致 —— 2026-11-15 实测，部分节点
 * 对「断点续传 Range」时认时不认（冷节点把 Range 请求回 200 全量，浏览器永远接不上），
 * 整包 31MB 单连接拉到一半被重置就只能从 0 重来，用户侧反复「下载失败」
 * （本机复现：拉到 19.4MB connection reset）。DownloadManager 是系统服务：自带
 * 断点续传 / 失败自动重试 / 进度通知，下载不随 App 退出中断 —— 「节点冷热、
 * Range 认不认、浏览器长连接」三个坑整体绕开。下载完成后它自己的通知栏条目
 * 也能手动点开安装（App 已被杀时的兜底路径）。
 *
 * 三个方法，JS 轮询推进（与现有插件风格一致，不做原生→JS 推送）：
 *   download(url) → SSRF 闸（https + 托管域白名单）→ 入队 → {id}
 *   status(id)    → {state, received, total}，state: running|completed|failed|unknown
 *   install(id)   → 拿 DownloadManager 的 content:// URI 拉起系统安装器
 *
 * 网页版 / 探针桩没有这个插件 —— 调用侧判空走回退（真 <a> 交浏览器，同 #123 行为）。
 */
@CapacitorPlugin(name = "Updater")
public class UpdaterPlugin extends Plugin {

    /** APK 直链只认这个托管域（version.json 里的 apkUrl 全落在这里）。
        https + 域名白名单一把闸：顺带拒绝 http、localhost / 环回 / 私有地址。 */
    private static final String HOST_ROOT = "tcloudbaseapp.com";

    @PluginMethod
    public void download(PluginCall call) {
        String url = call.getString("url", "");
        Uri u = Uri.parse(url);
        String host = u.getHost();
        boolean allowed = "https".equalsIgnoreCase(u.getScheme()) && host != null
                && (host.equalsIgnoreCase(HOST_ROOT) || host.toLowerCase().endsWith("." + HOST_ROOT));
        if (!allowed) {
            call.reject("URL 不在允许的下载域内");
            return;
        }
        String name = url.substring(url.lastIndexOf('/') + 1);
        int q = name.indexOf('?');
        if (q >= 0) {
            name = name.substring(0, q);
        }
        if (name.isEmpty() || !name.toLowerCase().endsWith(".apk")) {
            call.reject("下载地址不是 APK 文件");
            return;
        }
        Context ctx = getContext();
        /* 同名旧文件先删（App 私有目录，免任何存储权限）——
           避免重下时 DownloadManager 另起新名，下载目录越积越多 */
        File dir = ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (dir != null) {
            new File(dir, name).delete();
        }
        DownloadManager dm = (DownloadManager) ctx.getSystemService(Context.DOWNLOAD_SERVICE);
        if (dm == null) {
            call.reject("系统下载服务不可用");
            return;
        }
        DownloadManager.Request req = new DownloadManager.Request(u);
        req.setMimeType("application/vnd.android.package-archive");
        req.setTitle(name);
        req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
        req.setDestinationInExternalFilesDir(ctx, Environment.DIRECTORY_DOWNLOADS, name);
        long id = dm.enqueue(req);
        JSObject ret = new JSObject();
        ret.put("id", id);
        call.resolve(ret);
    }

    @PluginMethod
    public void status(PluginCall call) {
        long id = call.getDouble("id", 0d).longValue();
        Context ctx = getContext();
        DownloadManager dm = (DownloadManager) ctx.getSystemService(Context.DOWNLOAD_SERVICE);
        JSObject ret = new JSObject();
        if (dm == null || id <= 0) {
            ret.put("state", "unknown");
            call.resolve(ret);
            return;
        }
        Cursor c = null;
        try {
            c = dm.query(new DownloadManager.Query().setFilterById(id));
            if (c == null || !c.moveToFirst()) {
                ret.put("state", "unknown");
            } else {
                int st = c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                ret.put("received", c.getLong(c.getColumnIndexOrThrow(
                        DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR)));
                ret.put("total", c.getLong(c.getColumnIndexOrThrow(
                        DownloadManager.COLUMN_TOTAL_SIZE_BYTES)));
                if (st == DownloadManager.STATUS_SUCCESSFUL) {
                    ret.put("state", "completed");
                } else if (st == DownloadManager.STATUS_FAILED) {
                    ret.put("state", "failed");
                    ret.put("reason", c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON)));
                } else {
                    /* RUNNING / PENDING / PAUSED 统称进行中 —— 暂停态是它在自动重试 */
                    ret.put("state", "running");
                }
            }
        } catch (Exception e) {
            ret.put("state", "unknown");
        } finally {
            if (c != null) {
                c.close();
            }
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void install(PluginCall call) {
        long id = call.getDouble("id", 0d).longValue();
        Context ctx = getContext();
        DownloadManager dm = (DownloadManager) ctx.getSystemService(Context.DOWNLOAD_SERVICE);
        if (dm == null || id <= 0) {
            call.reject("没有可安装的下载记录");
            return;
        }
        Uri uri = dm.getUriForDownloadedFile(id);
        if (uri == null) {
            call.reject("下载文件不存在");
            return;
        }
        try {
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(uri, "application/vnd.android.package-archive");
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
            call.resolve();
        } catch (Exception e) {
            call.reject("拉起安装器失败：" + e.getMessage());
        }
    }
}
