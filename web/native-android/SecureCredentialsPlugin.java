package ai.harness.remote;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.Map;

@CapacitorPlugin(name = "SecureCredentials")
public class SecureCredentialsPlugin extends Plugin {
    /** `available` is false when the Keystore is unusable; the WebView then keeps its old storage. */
    @PluginMethod
    public void load(PluginCall call) {
        JSObject result = new JSObject();
        try {
            result.put("passwords", new JSObject(SecureCredentials.serialize(SecureCredentials.load(getContext()))));
            result.put("available", true);
        } catch (Exception unavailable) {
            result.put("passwords", new JSObject());
            result.put("available", false);
        }
        call.resolve(result);
    }

    @PluginMethod
    public void replace(PluginCall call) {
        Map<String, String> passwords = SecureCredentials.parse(call.getObject("passwords"));
        if (passwords == null) {
            call.reject("Saved passwords are invalid");
            return;
        }
        try {
            SecureCredentials.save(getContext(), passwords);
            call.resolve();
        } catch (Exception failure) {
            call.reject("Saved passwords could not be stored securely");
        }
    }
}
