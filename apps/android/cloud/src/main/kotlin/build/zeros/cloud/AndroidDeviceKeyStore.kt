package build.zeros.cloud

import android.content.Context
import build.zeros.core.auth.AuthFailure
import build.zeros.core.auth.DeviceKeyStore
import java.nio.file.Files
import java.nio.file.NoSuchFileException

public class AndroidDeviceKeyStore(
    context: Context,
) : DeviceKeyStore() {
    private val key = KeystoreKey("build.zeros.device")
    private val file = SealedFile(context.noBackupFilesDir.resolve("device"), key)

    private val retiredFile = context.noBackupFilesDir.resolve("device.retired")

    override var retired: ByteArray?
        get() =
            storing {
                try {
                    Files.readAllBytes(retiredFile.toPath())
                } catch (_: NoSuchFileException) {
                    null
                }
            }
        set(value) {
            storing {
                if (value == null) {
                    Files.deleteIfExists(retiredFile.toPath())
                } else {
                    retiredFile.outputStream().use {
                        it.write(value)
                        it.fd.sync()
                    }
                }
            }
        }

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
