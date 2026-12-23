package ai.harness.remote;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.drawable.Icon;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.service.notification.StatusBarNotification;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Posts permission/question Attention notifications for the background service. It owns a bounded
 * dedupe cache, never answers or resolves a native request, and cancels a notification when the
 * harness reports that the same request was replied to or rejected.
 */
final class AttentionNotificationCenter {
    static final String ATTENTION_CHANNEL_ID = "harness_remote_attention";
    private static final int MAX_ACTIVE = 200;
    private static final int MAX_BODY = 1000;
    private static final String EXTRA_KEY = "ai.harness.remote.attentionKey";
    private static final String EXTRA_DIRECTORY = "ai.harness.remote.attentionDirectory";
    static final String REPORTERS_PREFERENCES = "harness_remote_attention_reporters";

    private final Context context;
    private final NotificationManager manager;
    // Key -> directory of each request this process posted.
    private final LinkedHashMap<String, String> active = new LinkedHashMap<>();
    // Key -> the saved connections that reported it. Two daemons can share a machine ID, so only a
    // connection that has seen a request may conclude from its own list that the request is gone.
    // On disk because a killed process leaves its notifications behind.
    private final SharedPreferences reporters;

    AttentionNotificationCenter(Context context) {
        this.context = context.getApplicationContext();
        this.manager = (NotificationManager) this.context.getSystemService(Context.NOTIFICATION_SERVICE);
        this.reporters = this.context.getSharedPreferences(REPORTERS_PREFERENCES, Context.MODE_PRIVATE);
        ensureChannel();
    }

    synchronized void show(AttentionRequest request, String connectionID) {
        if (manager == null || request == null || request.transition != AttentionRequest.Transition.ASKED) return;
        // Settings → Notifications → Needs attention. The in-app Attention Inbox still lists the request.
        if (!BackgroundAttentionConfig.notificationKindEnabled(context, BackgroundAttentionConfig.KEY_NOTIFY_ATTENTION)) return;
        String key = request.notificationKey();
        // `active` is empty after a restart, so a dismissed request that is still pending is posted
        // again. Deliberate: a reboot also empties the tray, and then the agent would wait unseen.
        if (active.containsKey(key)) {
            addReporter(key, connectionID);
            return;
        }
        int notificationID = notificationID(key);
        Notification notification = buildNotification(request, connectionID, notificationID);
        if (notification == null) return;
        try {
            manager.notify(notificationID, notification);
        } catch (SecurityException ignored) {
            // The user revoked notification permission after the service started. The in-app
            // Attention Inbox remains authoritative.
            return;
        }
        addReporter(key, connectionID);
        active.put(key, request.directory);
        while (active.size() > MAX_ACTIVE) {
            Iterator<String> iterator = active.keySet().iterator();
            if (!iterator.hasNext()) break;
            cancel(iterator.next());
        }
    }

    synchronized void resolve(AttentionRequest request) {
        if (manager == null || request == null || request.transition != AttentionRequest.Transition.RESOLVED) return;
        if (request.requestID != null && !request.requestID.isEmpty()) {
            cancel(request.notificationKey());
            return;
        }
        String prefix = request.resolutionPrefix();
        for (String key : new ArrayList<>(active.keySet())) {
            if (key.startsWith(prefix)) cancel(key);
        }
    }

    /**
     * Post what one connection's daemon lists as pending, and clear this agent's requests of that
     * kind which the connection reported before and no longer names. `directories` limits clearing
     * to what the list covers; null means the list is everything the agent has pending.
     */
    synchronized void syncPending(
        String connectionID,
        String machineID,
        String agentID,
        AttentionRequest.Kind kind,
        List<AttentionRequest> pending,
        Set<String> directories
    ) {
        if (manager == null) return;
        Set<String> keys = new HashSet<>();
        for (AttentionRequest request : pending) keys.add(request.notificationKey());
        String prefix = machineID + "\u0000" + agentID + "\u0000";
        // `active` also holds dismissed requests; the tray also holds those a killed process left.
        Map<String, String> known = new HashMap<>(active);
        for (StatusBarNotification status : manager.getActiveNotifications()) {
            Bundle extras = status.getNotification().extras;
            String key = extras.getString(EXTRA_KEY);
            if (key != null) known.put(key, extras.getString(EXTRA_DIRECTORY));
        }
        for (Map.Entry<String, String> entry : known.entrySet()) {
            String key = entry.getKey();
            if (!key.startsWith(prefix) || keys.contains(key) || !reportersOf(key).contains(connectionID)) continue;
            // Key parts: machine, agent, Session, family, request.
            if (!key.split("\u0000")[3].equalsIgnoreCase(kind.name())) continue;
            if (directories == null || directories.contains(entry.getValue())) cancel(key);
        }
        for (AttentionRequest request : pending) show(request, connectionID);
    }

    /**
     * Drops connections that are no longer saved, with the requests only they had reported (no list
     * could clear those any more), and entries whose notification is gone.
     */
    synchronized void retainConnections(Set<String> saved) {
        if (manager == null) return;
        Set<String> shown = new HashSet<>(active.keySet());
        for (StatusBarNotification status : manager.getActiveNotifications()) {
            String key = status.getNotification().extras.getString(EXTRA_KEY);
            if (key != null) shown.add(key);
        }
        for (String key : reporters.getAll().keySet()) {
            Set<String> known = reportersOf(key);
            Set<String> kept = new HashSet<>(known);
            kept.retainAll(saved);
            if (kept.isEmpty()) cancel(key);
            else if (!shown.contains(key)) reporters.edit().remove(key).apply();
            else if (kept.size() < known.size()) reporters.edit().putStringSet(key, kept).apply();
        }
    }

    synchronized void cancelAll() {
        SharedPreferences.Editor edit = reporters.edit();
        for (String key : active.keySet()) {
            if (manager != null) manager.cancel(notificationID(key));
            edit.remove(key);
        }
        edit.apply();
        active.clear();
    }

    synchronized boolean hasActiveForSession(String machineID, String agentID, String sessionID) {
        if (machineID == null || agentID == null || sessionID == null) return false;
        String prefix = machineID + "\u0000" + agentID + "\u0000" + sessionID + "\u0000";
        for (String key : active.keySet()) {
            if (key.startsWith(prefix)) return true;
        }
        return false;
    }

    // Also cancels what is not in `active`: a killed process may have left it on screen.
    private void cancel(String key) {
        active.remove(key);
        reporters.edit().remove(key).apply();
        if (manager != null) manager.cancel(notificationID(key));
    }

    synchronized void cancelPermission(String machineID, String agentID, String sessionID, String requestID) {
        if (machineID == null || agentID == null || sessionID == null || requestID == null || requestID.isEmpty()) return;
        cancel(permissionKey(machineID, agentID, sessionID, requestID));
    }

    /** Every saved connection that reported this request, including before a restart. */
    synchronized Set<String> permissionReporters(String machineID, String agentID, String sessionID, String requestID) {
        return new HashSet<>(reportersOf(permissionKey(machineID, agentID, sessionID, requestID)));
    }

    private static String permissionKey(String machineID, String agentID, String sessionID, String requestID) {
        return machineID + "\u0000" + agentID + "\u0000" + sessionID + "\u0000permission\u0000" + requestID;
    }

    private Set<String> reportersOf(String key) {
        return reporters.getStringSet(key, Collections.emptySet());
    }

    private void addReporter(String key, String connectionID) {
        Set<String> known = reportersOf(key);
        if (known.contains(connectionID)) return;
        // The set SharedPreferences returns must not be modified in place.
        Set<String> next = new HashSet<>(known);
        next.add(connectionID);
        reporters.edit().putStringSet(key, next).apply();
    }

    private Notification buildNotification(AttentionRequest request, String connectionID, int notificationID) {
        String deepLink = AttentionDeepLink.forRequest(request.machineID, request.agentID, request.sessionID, connectionID);
        if (deepLink == null) return null;
        Intent intent = new Intent(context, MainActivity.class)
            // Capacitor App only emits appUrlOpen for ACTION_VIEW. An explicit component still
            // launches MainActivity, so this also works for a cold start. A running app receives
            // the link through onNewIntent and opens the Session without reloading; a killed
            // WebView renderer is rebuilt by MainActivity.
            .setAction(Intent.ACTION_VIEW)
            .setData(Uri.parse(deepLink))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent contentIntent = PendingIntent.getActivity(context, notificationID, intent, pendingFlags);

        String title = context.getString(
            request.kind == AttentionRequest.Kind.PERMISSION
                ? R.string.hr_attention_permission_title
                : R.string.hr_attention_question_title
        );
        String body = body(request);
        Bundle identity = new Bundle();
        identity.putString(EXTRA_KEY, request.notificationKey());
        identity.putString(EXTRA_DIRECTORY, request.directory);

        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? new Notification.Builder(context, ATTENTION_CHANNEL_ID)
            : new Notification.Builder(context);
        builder
            .setSmallIcon(R.drawable.ic_stat_harness)
            .setContentTitle(title)
            .setContentText(body.replace('\n', ' '))
            .setStyle(new Notification.BigTextStyle().bigText(body))
            .setContentIntent(contentIntent)
            .addExtras(identity)
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_MESSAGE)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setWhen(System.currentTimeMillis());
        if (request.kind == AttentionRequest.Kind.PERMISSION
            && request.requestID != null
            && !request.requestID.isEmpty()) {
            // Compact system notifications can hide execution details. Require an explicit
            // Session review before allowing a permission; Deny remains available immediately.
            builder.addAction(new Notification.Action.Builder(
                Icon.createWithResource(context, android.R.drawable.ic_menu_view),
                context.getString(R.string.hr_attention_review),
                contentIntent
            ).build());
            builder.addAction(permissionAction(
                request,
                connectionID,
                notificationID,
                "reject",
                R.string.hr_attention_deny,
                android.R.drawable.ic_menu_close_clear_cancel
            ));
        }
        return builder.build();
    }

    private Notification.Action permissionAction(
        AttentionRequest request,
        String connectionID,
        int notificationID,
        String reply,
        int label,
        int icon
    ) {
        Intent action = new Intent(context, BackgroundAttentionService.class)
            .setAction(BackgroundAttentionService.ACTION_PERMISSION_REPLY)
            .setData(Uri.parse("harnessremote://permission-reply/" + notificationID + "/" + reply))
            .putExtra(BackgroundAttentionService.EXTRA_PERMISSION_CONNECTION, connectionID)
            .putExtra(BackgroundAttentionService.EXTRA_PERMISSION_MACHINE, request.machineID)
            .putExtra(BackgroundAttentionService.EXTRA_PERMISSION_AGENT, request.agentID)
            .putExtra(BackgroundAttentionService.EXTRA_PERMISSION_SESSION, request.sessionID)
            .putExtra(BackgroundAttentionService.EXTRA_PERMISSION_REQUEST, request.requestID)
            .putExtra(BackgroundAttentionService.EXTRA_PERMISSION_REPLY, reply);
        if (request.directory != null) {
            action.putExtra(BackgroundAttentionService.EXTRA_PERMISSION_DIRECTORY, request.directory);
        }
        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pending = PendingIntent.getService(context, notificationID, action, pendingFlags);
        return new Notification.Action.Builder(
            Icon.createWithResource(context, icon),
            context.getString(label),
            pending
        ).build();
    }

    private String body(AttentionRequest request) {
        String identity = request.machineName + " · " + request.agentLabel;
        if (request.kind == AttentionRequest.Kind.PERMISSION) {
            return compactBody(
                identity,
                context.getString(R.string.hr_attention_review_before_allow),
                request.action != null ? request.action : context.getString(R.string.hr_attention_permission_fallback),
                executionDetail(request.command, 300, R.string.hr_attention_command, R.string.hr_attention_command_missing),
                executionDetail(request.executionDirectory, 200, R.string.hr_attention_execution_directory, R.string.hr_attention_directory_missing),
                request.explanation,
                request.boundary != null ? context.getString(R.string.hr_attention_boundary, request.boundary) : null,
                context.getString(R.string.hr_attention_permission_consequence)
            );
        }
        return compactBody(
            request.question != null ? request.question : context.getString(R.string.hr_attention_question_fallback),
            context.getString(R.string.hr_attention_question_consequence),
            identity
        );
    }

    private String executionDetail(String value, int maximum, int label, int missing) {
        if (value == null) return context.getString(missing);
        // Keep the notification bounded without presenting a truncated command as exact.
        if (value.length() > maximum || !value.equals(value.trim())
            || value.chars().anyMatch(c -> c < 0x20 || c == 0x7f)) {
            return context.getString(label, context.getString(R.string.hr_attention_detail_review));
        }
        return context.getString(label, value);
    }

    private static String compactBody(String... parts) {
        StringBuilder body = new StringBuilder();
        for (String part : parts) {
            if (part == null) continue;
            String value = part.trim();
            if (value.isEmpty()) continue;
            int nextLength = body.length() + (body.length() > 0 ? 1 : 0) + value.length();
            if (nextLength > MAX_BODY) continue;
            if (body.length() > 0) body.append('\n');
            body.append(value);
        }
        return body.toString();
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || manager == null) return;
        if (manager.getNotificationChannel(ATTENTION_CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
            ATTENTION_CHANNEL_ID,
            context.getString(R.string.hr_attention_channel_name),
            NotificationManager.IMPORTANCE_DEFAULT
        );
        channel.setDescription(context.getString(R.string.hr_attention_channel_description));
        channel.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        channel.setShowBadge(true);
        manager.createNotificationChannel(channel);
    }

    static int notificationID(String key) {
        int value = key.hashCode() & 0x7fffffff;
        return value == 0 ? 1 : value;
    }
}
