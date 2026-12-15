package ai.harness.remote;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.security.GeneralSecurityException;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Saved machine passwords by machine id. The WebView keeps none of them in localStorage: it loads
 * this map once at startup and replaces it whole whenever the machine list is saved.
 */
final class SecureCredentials {
    static final String PREFS_NAME = "harness_remote_credentials";
    static final String KEY_PASSWORDS = "passwords";
    static final int MAX_ENTRIES = 100;
    static final int MAX_ID = 256;
    static final int MAX_PASSWORD = 4096;

    private SecureCredentials() {}

    /** Null when the payload is missing or any entry is out of bounds: a payload that cannot be stored whole is rejected whole. */
    static Map<String, String> parse(JSONObject object) {
        if (object == null) return null;
        Map<String, String> passwords = new LinkedHashMap<>();
        Iterator<String> keys = object.keys();
        while (keys.hasNext()) {
            String id = keys.next();
            Object value = object.opt(id);
            if (id.isEmpty() || id.length() > MAX_ID || !(value instanceof String)) return null;
            if (((String) value).length() > MAX_PASSWORD || passwords.size() >= MAX_ENTRIES) return null;
            passwords.put(id, (String) value);
        }
        return passwords;
    }

    static String serialize(Map<String, String> passwords) throws JSONException {
        JSONObject object = new JSONObject();
        for (Map.Entry<String, String> entry : passwords.entrySet()) object.put(entry.getKey(), entry.getValue());
        return object.toString();
    }

    /** Throws only when the Keystore itself is unusable; an unreadable stored blob reads as empty. */
    static Map<String, String> load(Context context) throws GeneralSecurityException, IOException {
        SecretVault vault = SecretVault.device();
        String stored = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getString(KEY_PASSWORDS, null);
        if (stored == null) return new LinkedHashMap<>();
        try {
            Map<String, String> passwords = parse(new JSONObject(vault.open(stored)));
            if (passwords != null) return passwords;
        } catch (GeneralSecurityException | JSONException | IllegalArgumentException unreadable) {
            // A restored backup brings this blob but not the Keystore key that sealed it. The key in use
            // works (device() proved it opens what it seals), so reporting the store unusable would push
            // every password the user re-enters back into localStorage; the next save replaces the blob.
        }
        return new LinkedHashMap<>();
    }

    static void save(Context context, Map<String, String> passwords) throws GeneralSecurityException, IOException, JSONException {
        String sealed = SecretVault.device().seal(serialize(passwords));
        SharedPreferences.Editor editor = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit();
        // commit, not apply: the WebView may only drop its copy once this is durable.
        if (!editor.putString(KEY_PASSWORDS, sealed).commit()) throw new IOException("Could not write saved passwords");
    }
}
