package build.zeros.android

import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.cloud.AndroidDeviceKeyStore
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.KeyStore
import java.security.SecureRandom

class DeviceKeyStoreTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    @Test
    fun sealedOutsideBackup() {
        assertFalse(BuildConfig.REMOTE)
        val store = AndroidDeviceKeyStore(context)
        val type = store.javaClass
        val save = type.getDeclaredMethod("save", ByteArray::class.java).apply { isAccessible = true }
        val loadSeed = type.getDeclaredMethod("load").apply { isAccessible = true }
        val erase = type.getDeclaredMethod("erase").apply { isAccessible = true }
        val file = context.noBackupFilesDir.resolve("device")
        val seed = ByteArray(32).also(SecureRandom()::nextBytes)
        try {
            save.invoke(store, seed)
            assertTrue(seed.contentEquals(loadSeed.invoke(AndroidDeviceKeyStore(context)) as ByteArray))
            val bytes = file.readBytes()
            assertTrue(bytes.size == seed.size + 28)
            assertFalse(bytes.copyOfRange(12, 44).contentEquals(seed))
            bytes[0] = bytes[0].inc()
            file.writeBytes(bytes)
            assertTrue(runCatching { loadSeed.invoke(store) }.getOrNull() == null)
        } finally {
            erase.invoke(store)
        }
        assertFalse(file.exists())
        assertTrue(loadSeed.invoke(store) == null)
        val storeKeys: KeyStore = KeyStore.getInstance("AndroidKeyStore")
        storeKeys.load(null, null)
        assertFalse(storeKeys.containsAlias("build.zeros.device"))
    }
}
