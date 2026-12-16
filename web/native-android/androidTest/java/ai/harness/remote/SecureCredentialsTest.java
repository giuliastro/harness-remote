package ai.harness.remote;

import androidx.test.ext.junit.runners.AndroidJUnit4;

import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.util.Map;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

// Instrumented: org.json is part of Android, not of the plain-JVM unit test classpath.
@RunWith(AndroidJUnit4.class)
public class SecureCredentialsTest {
    // String.repeat (Java 11) is newer than the app's minimum Android API; this runs everywhere.
    private static String repeat(char character, int count) {
        char[] characters = new char[count];
        java.util.Arrays.fill(characters, character);
        return new String(characters);
    }

    @Test
    public void roundTripsPasswordsById() throws Exception {
        Map<String, String> parsed = SecureCredentials.parse(new JSONObject("{\"m1\":\"a\",\"m2\":\"\"}"));
        assertEquals("a", parsed.get("m1"));
        assertEquals("", parsed.get("m2"));
        assertEquals(parsed, SecureCredentials.parse(new JSONObject(SecureCredentials.serialize(parsed))));
    }

    @Test
    public void aMissingOrMalformedPayloadIsRejectedWholeNotTreatedAsEmpty() throws Exception {
        assertNull(SecureCredentials.parse(null));
        assertNull(SecureCredentials.parse(new JSONObject("{\"m1\":5}")));
        assertNull(SecureCredentials.parse(new JSONObject("{\"\":\"x\"}")));
        assertNull(SecureCredentials.parse(new JSONObject("{\"m1\":\"" + repeat('x', SecureCredentials.MAX_PASSWORD + 1) + "\"}")));
        assertNull(SecureCredentials.parse(new JSONObject("{\"" + repeat('i', SecureCredentials.MAX_ID + 1) + "\":\"x\"}")));
    }

    @Test
    public void refusesMoreEntriesThanItStores() throws Exception {
        JSONObject many = new JSONObject();
        for (int index = 0; index <= SecureCredentials.MAX_ENTRIES; index++) many.put("m" + index, "x");
        assertNull(SecureCredentials.parse(many));
    }
}
