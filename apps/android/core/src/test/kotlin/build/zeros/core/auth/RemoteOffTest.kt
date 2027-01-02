package build.zeros.core.auth

import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertTrue

class RemoteOffTest {
    @Test
    fun unchangedVaultAndRequests() =
        runTest {
            val phone = Phone(this)
            val writes = mutableListOf<AuthRecord?>()
            val vault =
                object : AuthVault by phone.vault {
                    override fun write(record: AuthRecord?) {
                        writes.add(record)
                        phone.vault.write(record)
                    }
                }
            val session =
                AuthSession(
                    AuthConfig(Channel.Alpha, "1", FakeServer.CLIENT),
                    phone.server,
                    vault,
                    phone.accounts,
                    backgroundScope,
                    StandardTestDispatcher(testScheduler),
                    Clock.fixed(Instant.ofEpochSecond(Phone.START), ZoneOffset.UTC),
                )
            phone.signIn(session)
            phone.list(session)
            session.signOut(SignOutScope.Current)
            assertTrue(
                writes.size == 4 && writes.first()?.attempt != null && writes[1] == null && writes.last() == null,
            )
            val saved = checkNotNull(writes[2])
            val active = checkNotNull(saved.active)
            val account = Json.encodeToString(phone.account)
            val bound = Json.encodeToString(active.session)
            val original = """{"active":{"account":$account,"session":$bound}}"""
            assertTrue(Json.encodeToString(saved) == original)
            assertTrue(Json.decodeFromString<AuthRecord>(original) == saved)
            assertTrue(
                phone.server.requests ==
                    listOf(FakeServer.AUTHENTICATE, FakeServer.ME, FakeServer.LIST, FakeServer.REVOKE),
            )
        }
}
