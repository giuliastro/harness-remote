package ai.harness.remote;

import org.json.JSONObject;
import org.junit.Test;

import java.util.Map;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

public class SecureCredentialsTest {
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
        assertNull(SecureCredentials.parse(new JSONObject("{\"m1\":\"" + "x".repeat(SecureCredentials.MAX_PASSWORD + 1) + "\"}")));
        assertNull(SecureCredentials.parse(new JSONObject("{\"" + "i".repeat(SecureCredentials.MAX_ID + 1) + "\":\"x\"}")));
    }

    @Test
    public void refusesMoreEntriesThanItStores() throws Exception {
        JSONObject many = new JSONObject();
        for (int index = 0; index <= SecureCredentials.MAX_ENTRIES; index++) many.put("m" + index, "x");
        assertNull(SecureCredentials.parse(many));
    }
}
