package build.zeros.core.auth

import build.zeros.core.HttpRequest
import build.zeros.core.MeResponse
import build.zeros.core.WireJson
import build.zeros.core.auth.AuthFailure.Reason
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.job
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import java.net.URI
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import kotlin.test.assertEquals

/** Keeps the record as text, so everything saved survives being written and read. */
internal class FakeVault : AuthVault {
    private var text: String? = null

    /** The read with this number fails, once. */
    var failingRead: Int? = null
    var failingWrites = false

    /** Nothing works any more, until it is reset. */
    var broken = false

    val record: AuthRecord? get() = text?.let { WireJson.decodeFromString(it) }

    override fun read(): AuthRecord? {
        if (broken) throw AuthFailure(Reason.Storage)
        failingRead = failingRead?.minus(1)
        if (failingRead == -1) {
            failingRead = null
            throw AuthFailure(Reason.Storage)
        }
        return record
    }

    override fun write(record: AuthRecord?) {
        if (failingWrites || broken) throw AuthFailure(Reason.Storage)
        text = record?.let { WireJson.encodeToString(it) }
    }

    override fun reset() {
        broken = false
        text = null
    }
}

internal class FakeAccounts : AccountData {
    val saved = mutableMapOf<AccountKey, MeResponse>()
    val opened = mutableListOf<AccountKey>()
    var failing = false

    override suspend fun open(
        account: AccountKey,
        me: MeResponse,
    ) {
        opened += account
        saved[account] = me
    }

    override suspend fun me(account: AccountKey): MeResponse? {
        if (failing) throw AuthFailure(Reason.Storage)
        return saved[account]
    }

    override suspend fun eraseAll(except: AccountKey?) {
        if (failing) throw AuthFailure(Reason.Storage)
        saved.keys.removeAll { it != except }
    }
}

/** One phone: what it saved, and the app started on it again and again. */
@OptIn(ExperimentalCoroutinesApi::class)
internal class Phone(
    private val test: TestScope,
) {
    /** Moves with the test's virtual time, so waits and expiry agree. */
    private val clock =
        object : Clock() {
            override fun getZone(): ZoneId = ZoneOffset.UTC

            override fun withZone(zone: ZoneId): Clock = this

            override fun instant(): Instant =
                Instant.ofEpochSecond(START + skipped).plusMillis(test.testScheduler.currentTime)
        }

    /** Time that passes while the app is frozen, so no timer runs. */
    var skipped = 0L

    val server = FakeServer { clock.instant().epochSecond }
    val vault = FakeVault()
    val accounts = FakeAccounts()
    val account = AccountKey("alpha", server.account)

    private var running: Job? = null

    /** Starts the app. An app that was still running is gone. */
    fun launch(keys: DeviceKeyStore? = null): AuthSession {
        running?.cancel()
        val process = Job(test.backgroundScope.coroutineContext.job).also { running = it }
        return AuthSession(
            config = AuthConfig(Channel.Alpha, "1.2.3", FakeServer.CLIENT),
            transport = server,
            vault = vault,
            accounts = accounts,
            scope = test.backgroundScope + process,
            io = StandardTestDispatcher(test.testScheduler),
            clock = clock,
            deviceKeys = keys,
        )
    }

    /** The address the browser comes back with after a sign-in begun with [start]. */
    fun callback(
        start: String,
        answer: String = "code=one-time",
    ): String {
        val query = URI(start).query.split("&").associate { it.substringBefore("=") to it.substringAfter("=") }
        server.challenge = query["code_challenge"]
        return "$CALLBACK?$answer&state=${query["state"]}"
    }

    suspend fun signIn(session: AuthSession): MeResponse = session.complete(callback(session.begin()))

    /** Signed in, saved, and started again. */
    suspend fun signedIn(): AuthSession {
        val me = signIn(launch())
        val next = launch()
        assertEquals(SignInState.SignedIn(me, checked = true), next.restore())
        return next
    }

    suspend fun list(session: AuthSession) =
        session.send(HttpRequest("GET", "https://api-alpha.zeros.build/${FakeServer.LIST}"), account)

    companion object {
        const val START = 1_766_000_000L
        const val CALLBACK = "https://app-alpha.zeros.build/auth/android/callback"
    }
}

internal suspend fun assertFails(
    reason: Reason,
    block: suspend () -> Unit,
) {
    val failure = runCatching { block() }.exceptionOrNull()
    assertEquals(reason, (failure as? AuthFailure)?.reason, "$failure")
}
