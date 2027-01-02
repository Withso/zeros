package build.zeros.core.auth

import com.google.crypto.tink.subtle.Ed25519Verify
import kotlinx.coroutines.test.runTest
import java.lang.reflect.Modifier
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DeviceKeyStoreTest {
    private class Memory : DeviceKeyStore() {
        var saved: ByteArray? = null
        var broken = false

        override fun load(): ByteArray? = saved?.copyOf()

        override fun save(seed: ByteArray) {
            if (broken) error("private diagnostic")
            saved = seed.copyOf()
        }

        override fun erase() {
            saved = null
        }
    }

    @Test
    fun oneSignIn() =
        runTest {
            val phone = Phone(this)
            val keys = Memory()
            val first = phone.launch(keys)
            phone.signIn(first)
            val signer = checkNotNull(first.deviceSigner(phone.account))
            val message = byteArrayOf(1)
            val signature = signer.sign(message)
            val public = signer.publicKey()
            assertTrue(public.size == 32 && signature.size == 64)
            Ed25519Verify(public).verify(signature, message)
            assertTrue(signer.toString() == "DeviceSigner")
            assertTrue(
                signer.javaClass.declaredFields.all {
                    Modifier.isTransient(it.modifiers) || Modifier.isStatic(it.modifiers)
                },
            )
            phone.skipped += FakeServer.LIFETIME
            phone.list(first)
            assertTrue(signature.contentEquals(signer.sign(message)))
            val again = phone.launch(keys)
            assertTrue(runCatching { signer.sign(message) }.isFailure)
            again.restore()
            assertNull(again.deviceSigner(AccountKey("other", phone.account.accountId)))
            val restored = checkNotNull(again.deviceSigner(phone.account))
            assertTrue(public.contentEquals(restored.publicKey()))
            val old = keys.saved
            val prior = phone.vault.record
            again.signOut(SignOutScope.Current)
            assertTrue(keys.saved == null)
            phone.signIn(again)
            assertTrue(runCatching { restored.sign(message) }.isFailure)
            val next = checkNotNull(again.deviceSigner(phone.account))
            assertFalse(public.contentEquals(next.publicKey()))
            keys.saved = old
            val failure = runCatching { next.sign(message) }.exceptionOrNull()
            assertTrue(failure is AuthFailure && failure.cause == null)
            phone.vault.write(prior)
            assertNull(again.deviceSigner(phone.account))
            again.startOver()
            assertTrue(keys.saved == null)
        }

    @Test
    fun unavailableStorageAndDisabledBuild() =
        runTest {
            val phone = Phone(this)
            val keys = Memory().apply { broken = true }
            val session = phone.launch(keys)
            phone.signIn(session)
            assertNull(session.deviceSigner(phone.account))
            session.signOut(SignOutScope.Current)
            val disabled = phone.launch()
            phone.signIn(disabled)
            assertNull(disabled.deviceSigner(phone.account))
        }

    @Test
    fun serverEndsSignIn() =
        runTest {
            val phone = Phone(this)
            val keys = Memory()
            val session = phone.launch(keys)
            phone.signIn(session)
            val signer = checkNotNull(session.deviceSigner(phone.account))
            phone.server.endEverySession()
            assertTrue(runCatching { phone.list(session) }.isFailure)
            assertTrue(keys.saved == null)
            assertTrue(runCatching { signer.publicKey() }.isFailure)
        }
}
