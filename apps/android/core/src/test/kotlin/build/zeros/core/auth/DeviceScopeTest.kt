package build.zeros.core.auth

import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertTrue

internal class StoredDevice : DeviceKeyStore() {
    private var bytes: ByteArray? = null
    var locked = false
    val retained: Boolean get() = bytes != null

    override fun save(seed: ByteArray) {
        bytes = seed.copyOf()
    }

    override fun load(): ByteArray? = bytes?.copyOf()

    override fun erase() {
        if (locked) error("private diagnostic")
        bytes = null
    }
}

class DeviceScopeTest {
    @Test
    fun noSigningWhileExpired() =
        runTest {
            val phone = Phone(this)
            val session = phone.launch(StoredDevice())
            phone.signIn(session)
            val signer = checkNotNull(session.deviceSigner(phone.account))
            val public = signer.publicKey()
            phone.skipped += FakeServer.LIFETIME
            val before = phone.server.requests.size
            phone.server.online = false
            val failure = runCatching { signer.sign(byteArrayOf(1)) }.exceptionOrNull()
            assertTrue(failure is AuthFailure && phone.server.requests.size == before)
            assertTrue(session.deviceSigner(phone.account) == null)
            phone.server.online = true
            phone.list(session)
            assertTrue(public.contentEquals(signer.publicKey()))
        }

    @Test
    fun needsRenewalBeforeExpiry() =
        runTest {
            val phone = Phone(this)
            val session = phone.launch(StoredDevice())
            phone.signIn(session)
            val signer = checkNotNull(session.deviceSigner(phone.account))
            phone.server.answer(FakeServer.LIST, FakeServer.Answer(401))
            phone.server.answer(
                FakeServer.AUTHENTICATE,
                FakeServer.Answer(503, headers = mapOf("retry-after" to "900")),
            )
            assertTrue(runCatching { phone.list(session) }.isFailure)
            assertTrue(runCatching { signer.sign(ByteArray(1)) }.isFailure)
        }

    @Test
    fun refusalIsScopedToPreviousSignIn() =
        runTest {
            val phone = Phone(this)
            val session = phone.launch(StoredDevice())
            phone.signIn(session)
            val previous = checkNotNull(session.deviceSigner(phone.account))
            phone.server.answer(FakeServer.LIST, FakeServer.Answer(401))
            phone.server.answer(FakeServer.AUTHENTICATE, FakeServer.Answer(403))
            assertTrue(runCatching { phone.list(session) }.isFailure)
            assertTrue(runCatching { previous.publicKey() }.isFailure)
            session.signOut(SignOutScope.Current)
            phone.signIn(session)
            assertTrue(session.deviceSigner(phone.account)?.sign(ByteArray(1))?.size == 64)
            assertTrue(runCatching { previous.publicKey() }.isFailure)
        }

    @Test
    fun deletionRetriesWithoutRepeatedRevoke() =
        runTest {
            for (restart in listOf(false, true)) {
                val phone = Phone(this)
                val keys = StoredDevice()
                val session = phone.launch(keys)
                phone.signIn(session)
                val signer = checkNotNull(session.deviceSigner(phone.account))
                keys.locked = true
                val failure = runCatching { session.signOut(SignOutScope.Current) }.exceptionOrNull()
                assertTrue(
                    failure is AuthFailure && failure.reason == AuthFailure.Reason.Storage && failure.cause == null,
                )
                assertTrue(keys.retained && phone.accounts.saved.isEmpty() && phone.vault.record == null)
                assertTrue(session.state.value is SignInState.SignedOut && runCatching { signer.publicKey() }.isFailure)
                if (restart) {
                    val closed = phone.launch(keys).restore()
                    assertTrue(closed is SignInState.Closed && closed.failure.reason == AuthFailure.Reason.Storage)
                    assertTrue(keys.retained)
                }
                keys.locked = false
                if (restart) phone.launch(keys).restore() else session.signOut(SignOutScope.Current)
                assertTrue(!keys.retained && phone.server.count(FakeServer.REVOKE) == 1)
            }
        }

    @Test
    fun offlineSignOutSurvivesFailedWritesAndKeyDeletion() =
        runTest {
            val phone = Phone(this)
            val keys = StoredDevice()
            val session = phone.launch(keys)
            phone.signIn(session)
            val first = checkNotNull(session.deviceSigner(phone.account))
            val original = first.publicKey()
            phone.server.online = false
            phone.vault.failingWrites = true
            keys.locked = true
            val failure = runCatching { session.signOut(SignOutScope.Current) }.exceptionOrNull()
            assertTrue(failure is AuthFailure && failure.reason == AuthFailure.Reason.Storage)
            assertTrue(keys.retained && phone.accounts.saved.isEmpty())
            assertTrue(runCatching { first.publicKey() }.isFailure)

            phone.server.online = true
            phone.vault.failingWrites = false
            keys.locked = false
            val restarted = phone.launch(keys)
            val state = restarted.restore()
            assertTrue(restarted.deviceSigner(phone.account) == null)
            assertTrue(state is SignInState.SignedOut && !keys.retained)
            restarted.signOut(SignOutScope.Current)
            assertTrue(phone.server.count(FakeServer.REVOKE) == 0)

            phone.signIn(restarted)
            val fresh = checkNotNull(restarted.deviceSigner(phone.account)).publicKey()
            assertTrue(!original.contentEquals(fresh))
            val again = phone.launch(keys)
            again.restore()
            assertTrue(fresh.contentEquals(checkNotNull(again.deviceSigner(phone.account)).publicKey()))
            assertTrue(phone.server.count(FakeServer.REVOKE) == 0)
        }
}
