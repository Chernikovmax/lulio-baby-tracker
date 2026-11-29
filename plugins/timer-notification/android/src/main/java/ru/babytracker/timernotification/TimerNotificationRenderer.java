package ru.babytracker.timernotification;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.SystemClock;
import android.view.View;
import android.widget.RemoteViews;
import androidx.core.app.NotificationCompat;
import java.util.Locale;
import org.json.JSONException;
import org.json.JSONObject;

/** Shared quiet timer notification renderer used by foreground and background updates. */
final class TimerNotificationRenderer {
    private static final String CHANNEL = "baby-tracker-live-timers";

    private TimerNotificationRenderer() {}

    static void show(Context context, NotificationManager manager, String tag, int id, JSONObject timer) throws JSONException {
        if (timer == null) {
            manager.cancel(tag, id);
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && manager.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel channel = new NotificationChannel(CHANNEL, "Текущие таймеры", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("Сон, бодрствование и грудное кормление без звука и вибрации");
            channel.setSound(null, null);
            channel.enableVibration(false);
            channel.setShowBadge(false);
            manager.createNotificationChannel(channel);
        }
        Intent intent = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        if (intent == null) throw new IllegalArgumentException("No launcher activity");
        intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent tap = PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        RemoteViews content = new RemoteViews(context.getPackageName(), R.layout.notification_timer);
        content.setTextViewText(R.id.timer_title, timer.getString("title"));
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_tracker_timer)
            .setContentTitle(timer.getString("title"))
            .setContentIntent(tap)
            .setOngoing(true)
            .setAutoCancel(false)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_STOPWATCH)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setStyle(new NotificationCompat.DecoratedCustomViewStyle())
            .setCustomContentView(content)
            .setCustomBigContentView(content);
        if (!timer.isNull("startedAt")) {
            long startedAt = Math.min(timer.getLong("startedAt"), System.currentTimeMillis());
            long base = SystemClock.elapsedRealtime() - (System.currentTimeMillis() - startedAt);
            content.setChronometer(R.id.timer_duration, base, null, true);
            builder.setWhen(startedAt).setShowWhen(true).setUsesChronometer(false);
        } else {
            long seconds = Math.max(0, timer.getLong("elapsedSeconds"));
            String elapsed = String.format(Locale.ROOT, "%02d:%02d:%02d", seconds / 3600, seconds / 60 % 60, seconds % 60);
            content.setViewVisibility(R.id.timer_duration, View.GONE);
            content.setViewVisibility(R.id.timer_paused_duration, View.VISIBLE);
            content.setTextViewText(R.id.timer_paused_duration, elapsed);
            builder.setShowWhen(false).setUsesChronometer(false).setContentText(elapsed);
        }
        manager.notify(tag, id, builder.build());
    }
}
