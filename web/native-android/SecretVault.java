package ai.harness.remote;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * AES-GCM sealing with a key that never leaves the Android Keystore. Saved machine passwords are
 * stored only as what {@link #seal} returns, so reading the app's files, a backup or a copied
 * WebView profile yields no password.
 */
final class SecretVault {
    static final String PREFIX = "kv1:";

    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String ALIAS = "harness_remote_secret_vault";
    private static final int IV_BYTES = 12;
    private static final int TAG_BITS = 128;

    private static SecretVault device;

    private final SecretKey key;

    SecretVault(SecretKey key) {
        this.key = key;
    }

    /** The device vault. Throws when the Keystore cannot be used; callers then keep their old storage. */
    static synchronized SecretVault device() throws GeneralSecurityException, IOException {
        if (device != null) return device;
        KeyStore store = KeyStore.getInstance(KEYSTORE);
        store.load(null);
        SecretKey key = (SecretKey) store.getKey(ALIAS, null);
        if (key == null) {
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
            generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
            key = generator.generateKey();
        }
        // Prove the key works now, so a broken Keystore is found at startup and not on the first save.
        SecretVault vault = new SecretVault(key);
        vault.open(vault.seal("probe"));
        device = vault;
        return vault;
    }

    static boolean isSealed(String stored) {
        return stored != null && stored.startsWith(PREFIX);
    }

    String seal(String plaintext) throws GeneralSecurityException {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key);
        byte[] iv = cipher.getIV();
        byte[] encrypted = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
        byte[] blob = Arrays.copyOf(iv, iv.length + encrypted.length);
        System.arraycopy(encrypted, 0, blob, iv.length, encrypted.length);
        return PREFIX + Base64.encodeToString(blob, Base64.NO_WRAP);
    }

    String open(String sealed) throws GeneralSecurityException {
        if (!isSealed(sealed)) throw new GeneralSecurityException("Not a sealed value");
        byte[] blob = Base64.decode(sealed.substring(PREFIX.length()), Base64.NO_WRAP);
        if (blob.length <= IV_BYTES) throw new GeneralSecurityException("Sealed value is truncated");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(TAG_BITS, blob, 0, IV_BYTES));
        return new String(cipher.doFinal(blob, IV_BYTES, blob.length - IV_BYTES), StandardCharsets.UTF_8);
    }
}
