package ai.harness.remote;

import androidx.test.ext.junit.runners.AndroidJUnit4;

import org.junit.Test;
import org.junit.runner.RunWith;

import java.security.GeneralSecurityException;

import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

// Instrumented: SecretVault encodes with android.util.Base64, which the plain-JVM android.jar stubs out.
@RunWith(AndroidJUnit4.class)
public class SecretVaultTest {
    private static SecretVault vault() throws Exception {
        KeyGenerator generator = KeyGenerator.getInstance("AES");
        generator.init(256);
        SecretKey key = generator.generateKey();
        return new SecretVault(key);
    }

    @Test
    public void roundTripsWithoutExposingThePlaintext() throws Exception {
        SecretVault vault = vault();
        String sealed = vault.seal("{\"m1\":\"hunter2-é\"}");
        assertTrue(SecretVault.isSealed(sealed));
        assertFalse(sealed.contains("hunter2"));
        assertEquals("{\"m1\":\"hunter2-é\"}", vault.open(sealed));
    }

    @Test
    public void sealingTheSameValueTwiceNeverRepeatsTheCiphertext() throws Exception {
        SecretVault vault = vault();
        assertNotEquals(vault.seal("same"), vault.seal("same"));
    }

    @Test
    public void rejectsTamperingTruncationAnotherKeyAndPlaintext() throws Exception {
        SecretVault vault = vault();
        String sealed = vault.seal("secret");
        String tampered = sealed.substring(0, sealed.length() - 4) + (sealed.endsWith("AAAA") ? "BBBB" : "AAAA");
        for (String bad : new String[] { tampered, SecretVault.PREFIX + "AAAA", "[]", "" }) {
            try {
                vault.open(bad);
                fail("must not open: " + bad);
            } catch (GeneralSecurityException expected) {
                // expected
            }
        }
        try {
            vault().open(sealed);
            fail("another key must not open it");
        } catch (GeneralSecurityException expected) {
            // expected
        }
    }

    @Test
    public void plaintextIsNotMistakenForASealedValue() {
        assertFalse(SecretVault.isSealed("[]"));
        assertFalse(SecretVault.isSealed(null));
    }
}
