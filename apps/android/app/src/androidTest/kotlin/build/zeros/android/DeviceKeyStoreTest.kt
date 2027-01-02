package build.zeros.android

import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.cloud.AndroidDeviceKeyStore
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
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
        val load = type.getDeclaredMethod("load").apply { isAccessible = true }
        val erase = type.getDeclaredMethod("erase").apply { isAccessible = true }
        val file = context.noBackupFilesDir.resolve("device")
        val seed = ByteArray(32).also(SecureRandom()::nextBytes)
        try {
            save.invoke(store, seed)
            assertTrue(seed.contentEquals(load.invoke(AndroidDeviceKeyStore(context)) as ByteArray))
            val bytes = file.readBytes()
            assertTrue(bytes.size == seed.size + 28)
            assertFalse(bytes.copyOfRange(12, 44).contentEquals(seed))
            bytes[0] = bytes[0].inc()
            file.writeBytes(bytes)
            assertTrue(runCatching { load.invoke(store) }.getOrNull() == null)
        } finally {
            erase.invoke(store)
        }
        assertFalse(file.exists())
        assertNull(load.invoke(store))
        assertFalse(KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.containsAlias("build.zeros.device"))
    }
}
