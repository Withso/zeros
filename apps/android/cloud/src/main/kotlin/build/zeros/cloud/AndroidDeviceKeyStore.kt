package build.zeros.cloud

import android.content.Context
import build.zeros.core.auth.AuthFailure
import build.zeros.core.auth.DeviceKeyStore

public class AndroidDeviceKeyStore(
    context: Context,
) : DeviceKeyStore() {
    private val key = KeystoreKey("build.zeros.device")
    private val file = SealedFile(context.noBackupFilesDir.resolve("device"), key)

    override fun load(): ByteArray? = storing { file.read() }

    override fun save(seed: ByteArray): Unit = storing { file.write(seed) }

    override fun erase(): Unit =
        storing {
            try {
                key.delete()
            } finally {
                file.delete()
            }
        }

    private inline fun <T> storing(work: () -> T): T =
        try {
            work()
        } catch (_: Exception) {
            throw AuthFailure(AuthFailure.Reason.Storage)
        }
}
