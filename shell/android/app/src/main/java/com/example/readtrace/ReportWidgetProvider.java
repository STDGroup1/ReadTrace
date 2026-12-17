package com.example.readtrace;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.widget.RemoteViews;

/**
 * #214 轮4 桌面小组件：当前在读 + 计数摘要。
 * 数据来自 WidgetSyncPlugin 写的 SharedPreferences（readtrace-widget）；
 * 网页每次落盘都会调 update 即时推送，这里的 onUpdate 只是兜底自愈。
 */
public class ReportWidgetProvider extends AppWidgetProvider {

    static final String PREFS = "readtrace-widget";

    @Override
    public void onUpdate(Context ctx, AppWidgetManager awm, int[] ids) {
        for (int id : ids) {
            awm.updateAppWidget(id, build(ctx));
        }
    }

    /** 组装 RemoteViews —— WidgetSyncPlugin 即时推送也走这一份。 */
    static RemoteViews build(Context ctx) {
        SharedPreferences p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        RemoteViews rv = new RemoteViews(ctx.getPackageName(), R.layout.report_widget_layout);
        String t = p.getString("title", "");
        String a = p.getString("author", "");
        String s = p.getString("status", "");
        rv.setTextViewText(R.id.w_title, t.length() > 0 ? t : "还没有在读的书");
        rv.setTextViewText(R.id.w_author, a);
        rv.setTextViewText(R.id.w_status, s.length() > 0 ? s : "点按打开阅迹");
        Intent open = ctx.getPackageManager().getLaunchIntentForPackage(ctx.getPackageName());
        if (open != null) {
            open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            rv.setOnClickPendingIntent(R.id.w_root, PendingIntent.getActivity(ctx, 7, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
        }
        return rv;
    }
}
