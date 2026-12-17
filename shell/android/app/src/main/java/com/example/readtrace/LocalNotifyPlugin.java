package com.example.readtrace;

import android.app.AlarmManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.Manifest;
import android.app.PendingIntent;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.PermissionState;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * 阅读提醒（#212 轮3）：每天一个固定钟点的温和提醒 —— 今天写过就免扰。
 *
 * 原生侧职责（网页侧只管开关与「今天写过没有」）：
 *   · enable({h, m, skipToday})：请求 POST_NOTIFICATIONS（Android 13+ 运行时权限），
 *     落 SharedPreferences（on/h/m），排下一次闹钟；
 *   · sync({skipToday})：每次落盘 / 每次开机由网页调 —— 今天写过就免扰到明天，
 *     没写过就确保今天的档还挂着（只重排，不要权限）；
 *   · disable()：撤闹钟。
 * 闹钟用 setAndAllowWhileIdle（Doze 下也能发，分钟级误差 —— 提醒不需要精确）。
 */
@CapacitorPlugin(name = "LocalNotify", permissions = {
    @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notify")
})
public class LocalNotifyPlugin extends Plugin {

    static final String PREFS = "readtrace-remind";
    static final String KEY_ON = "on", KEY_H = "h", KEY_M = "m";
    static final int REQ_CODE = 2901;

    private PluginCall pendingCall = null;

    @PluginMethod
    public void enable(PluginCall call) {
        if (getPermissionState("notify") != PermissionState.GRANTED) {
            pendingCall = call;      /* 权限弹窗回来时参数还在 call 里 */
            requestPermissionForAlias("notify", call, "notifyPerm");
            return;
        }
        doEnable(call);
    }

    @PermissionCallback
    private void notifyPerm(PluginCall call) {
        PluginCall c = (pendingCall != null) ? pendingCall : call;
        pendingCall = null;
        if (getPermissionState("notify") == PermissionState.GRANTED) {
            doEnable(c);
        } else {
            c.resolve();
        }
    }

    private void doEnable(PluginCall call) {
        int h = call.getInt("h", 21);
        int m = call.getInt("m", 30);
        prefs(getContext()).edit()
            .putBoolean(KEY_ON, true).putInt(KEY_H, h).putInt(KEY_M, m).apply();
        scheduleNext(getContext(), call.getBoolean("skipToday", false));
        call.resolve();
    }

    @PluginMethod
    public void disable(PluginCall call) {
        prefs(getContext()).edit().putBoolean(KEY_ON, false).apply();
        cancel(getContext());
        pendingCall = null;
        call.resolve();
    }

    @PluginMethod
    public void sync(PluginCall call) {
        if (!prefs(getContext()).getBoolean(KEY_ON, false)) {
            call.resolve();
            return;
        }
        scheduleNext(getContext(), call.getBoolean("skipToday", false));
        call.resolve();
    }

    static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static PendingIntent operation(Context ctx) {
        Intent i = new Intent(ctx, RemindReceiver.class);
        int f = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getBroadcast(ctx, REQ_CODE, i, f);
    }

    static void cancel(Context ctx) {
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (am != null) am.cancel(operation(ctx));
    }

    /** 排下一次：今天的档已过、或 skipToday（今天已写过）→ 明天；否则今天。 */
    static void scheduleNext(Context ctx, boolean skipToday) {
        SharedPreferences p = prefs(ctx);
        if (!p.getBoolean(KEY_ON, false)) return;
        cancel(ctx);
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        java.util.Calendar c = java.util.Calendar.getInstance();
        c.set(java.util.Calendar.HOUR_OF_DAY, p.getInt(KEY_H, 21));
        c.set(java.util.Calendar.MINUTE, p.getInt(KEY_M, 30));
        c.set(java.util.Calendar.SECOND, 0);
        c.set(java.util.Calendar.MILLISECOND, 0);
        if (c.getTimeInMillis() <= System.currentTimeMillis() || skipToday) {
            c.add(java.util.Calendar.DAY_OF_YEAR, 1);
        }
        am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, c.getTimeInMillis(), operation(ctx));
    }
}
