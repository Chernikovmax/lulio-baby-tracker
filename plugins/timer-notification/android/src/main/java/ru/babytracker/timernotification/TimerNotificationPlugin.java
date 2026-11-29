package ru.babytracker.timernotification;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.provider.Settings;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import org.json.JSONException;
import org.json.JSONObject;

@CapacitorPlugin(
    name = "TimerNotification",
    permissions = @Permission(alias = "notifications", strings = Manifest.permission.POST_NOTIFICATIONS)
)
public class TimerNotificationPlugin extends Plugin {
    private static final String CHANNEL = "baby-tracker-live-timers";
    private static final String TAG = "baby-tracker-live-timers";
    private static final int SLEEP_WAKE_ID = 1;
    private static final int FEEDING_ID = 2;
    private NotificationManager manager;
    private static volatile boolean activityVisible;

    @PluginMethod
    public void scheduleFamilySync(PluginCall call) {
        try {
            FamilySyncScheduler.schedule(getContext(), Boolean.TRUE.equals(call.getBoolean("enabled", false)));
            call.resolve();
        } catch (Exception error) {
            call.reject("Не удалось настроить семейную синхронизацию.");
        }
    }

    @Override
    protected void handleOnStart() {
        super.handleOnStart();
        activityVisible = true;
        FamilySyncJobService.stopRunning();
    }

    @Override
    protected void handleOnStop() {
        activityVisible = false;
        super.handleOnStop();
    }

    static boolean isActivityVisible() {
        return activityVisible;
    }

    private void show(int id, JSONObject timer) throws JSONException {
        TimerNotificationRenderer.show(getContext(), manager, TAG, id, timer);
    }

    private SharedPreferences preferences;

    @Override
    public void load() {
        manager = (NotificationManager) getContext().getSystemService(Context.NOTIFICATION_SERVICE);
        preferences = getContext().getSharedPreferences(TAG, Context.MODE_PRIVATE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(CHANNEL, "Текущие таймеры", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("Сон, бодрствование и грудное кормление без звука и вибрации");
            channel.setSound(null, null);
            channel.enableVibration(false);
            channel.setShowBadge(false);
            manager.createNotificationChannel(channel);
        }
    }

    @PluginMethod
    public void update(PluginCall call) {
        boolean hasTimers = !call.getData().isNull("sleepWake") || !call.getData().isNull("breastfeeding");
        if (hasTimers && needsPermission() && !preferences.getBoolean("asked", false)) {
            preferences.edit().putBoolean("asked", true).apply();
            requestPermissionForAlias("notifications", call, "updateAfterPermission");
            return;
        }
        updateAfterPermission(call);
    }

    @PermissionCallback
    private void updateAfterPermission(PluginCall call) {
        try {
            if (status().getBoolean("enabled", false)) {
                show(SLEEP_WAKE_ID, call.getData().optJSONObject("sleepWake"));
                show(FEEDING_ID, call.getData().optJSONObject("breastfeeding"));
            } else {
                manager.cancel(TAG, SLEEP_WAKE_ID);
                manager.cancel(TAG, FEEDING_ID);
            }
            call.resolve(status());
        } catch (JSONException | IllegalArgumentException | SecurityException error) {
            call.reject("Не удалось обновить уведомление таймера.", error);
        }
    }

    @PluginMethod
    public void requestAccess(PluginCall call) {
        if (needsPermission() && getPermissionState("notifications") != PermissionState.DENIED) {
            preferences.edit().putBoolean("asked", true).apply();
            requestPermissionForAlias("notifications", call, "accessAfterPermission");
            return;
        }
        Intent intent;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !manager.areNotificationsEnabled()) {
            intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            intent = new Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName())
                .putExtra(Settings.EXTRA_CHANNEL_ID, CHANNEL);
        } else {
            intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                android.net.Uri.parse("package:" + getContext().getPackageName()));
        }
        getActivity().startActivity(intent);
        call.resolve(status());
    }

    @PermissionCallback
    private void accessAfterPermission(PluginCall call) {
        call.resolve(status());
    }

    private boolean needsPermission() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && getPermissionState("notifications") != PermissionState.GRANTED;
    }

    private JSObject status() {
        boolean enabled = manager.areNotificationsEnabled();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = manager.getNotificationChannel(CHANNEL);
            enabled = enabled && channel != null && channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
        }
        JSObject result = new JSObject();
        result.put("enabled", enabled);
        result.put("permission", !needsPermission() ? "granted" : preferences.getBoolean("asked", false) ? "denied" : "prompt");
        return result;
    }

    @PluginMethod
    public void preparationStatus(PluginCall call) {
        try { call.resolve(new PreparationReminder(getContext()).status()); }
        catch (Exception error) { call.reject("Не удалось прочитать состояние напоминаний."); }
    }

    @PluginMethod
    public void preparationInvalidate(PluginCall call) {
        try { call.resolve(new PreparationReminder(getContext()).invalidate()); }
        catch (Exception error) { call.reject("Не удалось отменить прежнее напоминание."); }
    }

    @PluginMethod
    public void preparationConsent(PluginCall call) {
        try {
            boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
            new PreparationReminder(getContext()).consent(enabled);
            if (enabled && needsPermission() && getPermissionState("notifications") != PermissionState.DENIED) {
                requestPermissionForAlias("notifications", call, "preparationAfterPermission");
            } else preparationAfterPermission(call);
        } catch (Exception error) { call.reject("Не удалось изменить получение напоминаний."); }
    }

    @PermissionCallback
    private void preparationAfterPermission(PluginCall call) {
        preparationStatus(call);
    }

    @PluginMethod
    public void preparationReconcile(PluginCall call) {
        try {
            call.resolve(new PreparationReminder(getContext()).reconcile(
                call.getData().getLong("generation"), call.getData().optJSONObject("plan"),
                call.getString("blockedKey")));
        } catch (Exception error) { call.reject("Не удалось запланировать напоминание."); }
    }

    @PluginMethod
    public void preparationSettings(PluginCall call) {
        try {
            Intent intent;
            if (Boolean.TRUE.equals(call.getBoolean("exact", false)) && Build.VERSION.SDK_INT >= 31) {
                intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM,
                    android.net.Uri.parse("package:" + getContext().getPackageName()));
            } else if (Build.VERSION.SDK_INT >= 26 && !manager.areNotificationsEnabled()) {
                intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
            } else if (Build.VERSION.SDK_INT >= 26) {
                intent = new Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName())
                    .putExtra(Settings.EXTRA_CHANNEL_ID, PreparationReminder.CHANNEL);
            } else {
                intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    android.net.Uri.parse("package:" + getContext().getPackageName()));
            }
            getActivity().startActivity(intent);
            preparationStatus(call);
        } catch (Exception error) { call.reject("Настройки Android недоступны."); }
    }

    @PluginMethod
    public void preparationTakeOpen(PluginCall call) {
        Intent intent = getActivity().getIntent();
        JSObject result = new JSObject();
        result.put("open", intent != null && intent.getBooleanExtra(PreparationReminder.OPEN, false));
        if (intent != null) intent.removeExtra(PreparationReminder.OPEN);
        call.resolve(result);
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        if (intent != null && intent.getBooleanExtra(PreparationReminder.OPEN, false)) {
            getActivity().setIntent(intent);
            notifyListeners("preparationOpened", new JSObject());
        }
    }

}
