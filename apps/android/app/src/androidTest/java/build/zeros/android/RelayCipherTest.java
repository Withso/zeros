package build.zeros.android;

import static org.junit.Assert.assertTrue;

import build.zeros.core.relay.NoiseNKKt;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.security.MessageDigest;
import java.security.SecureRandom;
import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.junit.Test;

public class RelayCipherTest {
    @Test
    public void platformCipherUsesTheNoiseNonceAndAssociatedData() throws Exception {
        byte[] key = new byte[32];
        new SecureRandom().nextBytes(key);
        byte[] data = new byte[33];
        byte[] binding = new byte[32];
        long counter = 257;
        byte[] nonce = ByteBuffer.allocate(12).order(ByteOrder.LITTLE_ENDIAN).putLong(4, counter).array();
        Cipher cipher = Cipher.getInstance("ChaCha20/Poly1305/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "ChaCha20"), new IvParameterSpec(nonce));
        cipher.updateAAD(binding);
        byte[] packet = NoiseNKKt.transform(true, key, counter, data, binding);
        assertTrue(MessageDigest.isEqual(cipher.doFinal(data), packet));
        assertTrue(MessageDigest.isEqual(data, NoiseNKKt.transform(false, key, counter, packet, binding)));
    }
}
