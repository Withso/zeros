package build.zeros.core.auth

import kotlinx.coroutines.Job
import kotlinx.coroutines.job
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertTrue

class DeviceResetTest {
    @Test
    fun noRestoreWhenEvenResetFails() =
        runTest {
            val phone = Phone(this)
            val keys = StoredDevice()
            val vault =
                object : AuthVault by phone.vault {
                    override fun reset(): Nothing = throw AuthFailure(AuthFailure.Reason.Storage)
                }
            var job = Job(backgroundScope.coroutineContext.job)

            fun launch() =
                AuthSession(
                    AuthConfig(Channel.Alpha, "1", FakeServer.CLIENT),
                    phone.server,
                    vault,
                    phone.accounts,
                    backgroundScope + job,
                    StandardTestDispatcher(testScheduler),
                    Clock.fixed(Instant.ofEpochSecond(Phone.START), ZoneOffset.UTC),
                    keys,
                )
            val session = launch()
            phone.signIn(session)
            phone.server.online = false
            phone.vault.failingWrites = true
            keys.locked = true
            assertTrue(runCatching { session.signOut(SignOutScope.Current) }.isFailure)
            assertTrue(keys.retained && phone.vault.record?.active != null && phone.accounts.saved.isEmpty())
            job.cancel()
            job = Job(backgroundScope.coroutineContext.job)
            phone.server.online = true
            val before = phone.server.requests.size
            val again = launch()
            val state = again.restore()
            assertTrue(state is SignInState.Closed && state.failure.reason == AuthFailure.Reason.Storage)
            assertTrue(again.deviceSigner(phone.account) == null && phone.server.requests.size == before)
        }
}
