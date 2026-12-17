package com.example.readtrace;

import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * #214 轮4：网页 → 桌面小组件的数据桥。
 * 网页每次落盘调 update({title, author, status})：写 SharedPreferences（readtrace-widget）
 * 并把已挂在桌面上的小组件立刻刷新（不等 30 分钟兜底周期）。
 * 网页版 / 探针桩没有这个插件 —— 调用侧判空跳过。
 */
@CapacitorPlugin(name = "WidgetSync")
public class WidgetSyncPlugin extends Plugin {

    @PluginMethod
    public void update(PluginCall call) {
        Context ctx = getContext();
        SharedPreferences p = ctx.getSharedPreferences(ReportWidgetProvider.PREFS, Context.MODE_PRIVATE);
        p.edit()
            .putString("title", call.getString("title", ""))
            .putString("author", call.getString("author", ""))
            .putString("status", call.getString("status", ""))
            .apply();
        AppWidgetManager awm = AppWidgetManager.getInstance(ctx);
        ComponentName cn = new ComponentName(ctx, ReportWidgetProvider.class);
        for (int id : awm.getAppWidgetIds(cn)) {
            awm.updateAppWidget(id, ReportWidgetProvider.build(ctx));
        }
        call.resolve();
    }
}
