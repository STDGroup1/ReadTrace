package com.example.readtrace;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/**
 * 阅读提醒的闹钟接收器（#212 轮3）：到点发一条温和通知，发完自动排明天同一档。
 * 也接 BOOT_COMPLETED —— 重启后把闹钟重排上（网页下次开机也会 sync，这里是双保险）。
 */
public class RemindReceiver extends BroadcastReceiver {

    static final String CH = "readtrace_reminder";
    static final int NID = 2901;

    @Override
    public void onReceive(Context ctx, Intent intent) {
        boolean isBoot = Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction());
        if (isBoot) {
            /* 重启：只重排，不发通知（大清早弹「还没写日记」谁也受不了） */
            LocalNotifyPlugin.scheduleNext(ctx, false);
            return;
        }
        LocalNotifyPlugin.scheduleNext(ctx, false);   /* 先排明天，再发今天这条 */
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CH, "阅读提醒", NotificationManager.IMPORTANCE_DEFAULT);
            ch.setDescription("每天一个固定钟点，忘了写的温和提醒");
            nm.createNotificationChannel(ch);
        }
        Intent open = ctx.getPackageManager().getLaunchIntentForPackage(ctx.getPackageName());
        PendingIntent pi = null;
        if (open != null) {
            open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            pi = PendingIntent.getActivity(ctx, 1, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        }
        Notification.Builder b = (Build.VERSION.SDK_INT >= 26)
            ? new Notification.Builder(ctx, CH)
            : new Notification.Builder(ctx);
        b.setSmallIcon(android.R.drawable.ic_popup_reminder)
            .setWhen(System.currentTimeMillis())
            .setContentTitle("阅迹")
            .setContentText("今天还没写日记 —— 一句话也算数。")
            .setAutoCancel(true);
        if (pi != null) b.setContentIntent(pi);
        try {
            nm.notify(NID, b.build());
        } catch (SecurityException e) {
            /* 权限被系统撤了：闹钟还在但发不出 —— 用户下次开关一次提醒即恢复 */
        }
    }
}
