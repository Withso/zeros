package build.zeros.core.auth

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.job
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test

private class Device : DeviceKeyStore() {
    fun truncateRetirement() {
        retired = ByteArray(0)
    }

    var saves = 0
    var loads = 0
    var failSave = false
    var failErase = false
    var afterSave: () -> Unit = {}
    private var bytes: ByteArray? = null
    val retained get() = bytes != null

    override fun save(seed: ByteArray) {
        saves++
        bytes = seed.copyOf()
        afterSave()
        check(!failSave)
    }

    override fun load(): ByteArray? {
        loads++
        return bytes?.copyOf()
    }

    override fun erase() {
        check(!failErase)
        bytes = null
    }
}

private class Install(
    private val scope: TestScope,
) : AuthVault {
    val phone = Phone(scope)
    val account = phone.account
    val server = phone.server
    val keys = Device()
    private val config = AuthConfig(Channel.Alpha, "1", FakeServer.CLIENT)
    private val clock = Clock.fixed(Instant.ofEpochSecond(Phone.START), ZoneOffset.UTC)
    private var process: Job? = null
    private var bytes: ByteArray? = null
    var writes = 0
    var failWrites = false
    var failNextRead = false
    var failVerification = false
    var markWrites = 0
    var failMark = false
    var failReset = false
    var dropMark = false

    var afterRead: () -> Unit = {}

    override fun read(): AuthRecord? {
        if (failNextRead) {
            failNextRead = false
            throw AuthFailure(AuthFailure.Reason.Storage)
        }
        val result = bytes?.let { Json.decodeFromString<AuthRecord>(it.decodeToString()) }
        afterRead()
        return result
    }

    override fun write(record: AuthRecord?) {
        writes++
        if (record?.active?.devicePin != null) markWrites++
        if (dropMark && record?.active?.devicePin != null) return
        if (failWrites || (failMark && record?.active?.devicePin != null)) throw AuthFailure(AuthFailure.Reason.Storage)
        bytes = record?.let { Json.encodeToString(it).encodeToByteArray() }
        if (failVerification && record?.active?.devicePin != null) failNextRead = true
    }

    override fun reset() {
        if (failReset) throw AuthFailure(AuthFailure.Reason.Storage)
        bytes = null
    }

    fun launch(enabled: Boolean = true): AuthSession {
        process?.cancel()
        val job = Job(scope.backgroundScope.coroutineContext.job)
        process = job
        return AuthSession(
            config,
            server,
            this,
            phone.accounts,
            scope.backgroundScope + job,
            StandardTestDispatcher(scope.testScheduler),
            clock,
            if (enabled) keys else null,
        )
    }

    // The saved layout before device enrollment. Only the fake provider supplies the variable fields.
    private fun legacyBytes(
        subject: String,
        id: String,
        renewal: Secret,
    ): ByteArray {
        val owner = """{"environment":"alpha","accountId":"${account.accountId}"}"""
        val session = """"subject":"$subject","sessionId":"$id","refresh":"${renewal.value}""""
        val issued = """{$session,"method":"GoogleOAuth","since":1766000000}"""
        return """{"active":{"account":$owner,"session":$issued}}""".encodeToByteArray()
    }

    fun checkLegacyBytes() {
        val session = checkNotNull(read()?.active?.session)
        check(bytes.contentEquals(legacyBytes(session.subject, session.sessionId, session.refresh)))
    }

    suspend fun legacy() {
        val attempt = AuthorizationAttempt.begin(config, clock.instant())
        val response = phone.callback(attempt.start(config, false))
        val code = attempt.code(checkNotNull(attempt.answer(response, config)), clock.instant())
        val wire = AuthWire(config, server, clock)
        val reply = wire.exchange(code, attempt.verifier)
        val claims = reply.claims(config)
        phone.accounts.open(account, wire.me(reply, account))
        bytes = legacyBytes(claims.subject, claims.sessionId, reply.refresh)
        server.requests.clear()
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class DeviceEnrollmentTest {
    @Test
    fun legacyBytesMatchDisabledSignInAndStayUnmarked() =
        runTest {
            val install = Install(this)
            with(install) {
                phone.signIn(launch(false))
                checkLegacyBytes()
                val session = launch(false)
                session.restore()
                check(session.deviceSigner(account) == null)
                checkLegacyBytes()
                check(writes == 4 && keys.saves == 0)
            }
        }

    @Test
    fun checkedLegacyEnrollsOnceAcrossConcurrentNeedsAndRestarts() =
        runTest {
            with(Install(this)) {
                legacy()
                val session = launch()
                check((session.restore() as SignInState.SignedIn).checked)
                session.refresh()
                check(phone.list(session).status == 200)
                check(keys.saves == 0 && keys.loads == 0 && writes == 1)
                checkLegacyBytes()
                val original = checkNotNull(read())
                val calls = List(12) { async { checkNotNull(session.deviceSigner(account)).publicKey() } }
                val results = calls.awaitAll()
                check(results.all { it.contentEquals(results.first()) })
                check(keys.saves == 1 && writes == 2)
                val bound = checkNotNull(read()?.active)
                check(bound.devicePin != null && original == read()?.copy(active = bound.copy(devicePin = null)))
                check(server.requests == listOf(FakeServer.AUTHENTICATE, FakeServer.ME, FakeServer.ME, FakeServer.LIST))
                val again = launch()
                again.restore()
                check(results.first().contentEquals(checkNotNull(again.deviceSigner(account)).publicKey()))
                check(keys.saves == 1)
                again.signOut(SignOutScope.Current)
                check(!keys.retained && read() == null)
                phone.signIn(again)
                check(!results.first().contentEquals(checkNotNull(again.deviceSigner(account)).publicKey()))
            }
        }

    @Test
    fun offlineSavedLaunchNeedsConfirmationThisRun() =
        runTest {
            with(Install(this)) {
                legacy()
                server.online = false
                val session = launch()
                check(!(session.restore() as SignInState.SignedIn).checked)
                server.online = true
                check(session.deviceSigner(account) == null && server.requests.isEmpty() && keys.saves == 0)
                session.verify()
                check(keys.saves == 0)
                check(session.deviceSigner(account) != null)
                check(server.requests == listOf(FakeServer.AUTHENTICATE, FakeServer.ME))
            }
        }

    @Test
    fun optionalStoreAndCleanupCanBothFail() =
        runTest {
            with(Install(this)) {
                keys.failSave = true
                keys.afterSave = { keys.failErase = true }
                val session = launch()
                phone.signIn(session)
                checkLegacyBytes()
                check(phone.list(session).status == 200)
                check(session.deviceSigner(account) == null)
                keys.failErase = false
                keys.failSave = false
                keys.afterSave = {}
                check(checkNotNull(session.deviceSigner(account)).sign(ByteArray(1)).size == 64)
                check(server.requests == listOf(FakeServer.AUTHENTICATE, FakeServer.ME, FakeServer.LIST))
            }
        }

    @Test
    fun markFailureDoesNotCostTheCloudSession() =
        runTest {
            with(Install(this)) {
                failMark = true
                val session = launch()
                phone.signIn(session)
                checkLegacyBytes()
                check(phone.list(session).status == 200)
                check(session.deviceSigner(account) == null)
                checkLegacyBytes()
                check(markWrites == 2)
                failMark = false
                check(session.deviceSigner(account) != null)
                check(session.deviceSigner(account) != null)
                check(markWrites == 3 && keys.saves == 3)
                check(server.requests == listOf(FakeServer.AUTHENTICATE, FakeServer.ME, FakeServer.LIST))
            }
        }

    @Test
    fun failedLazyWriteLeavesAnUnmarkedKeyForReplacement() =
        runTest {
            with(Install(this)) {
                legacy()
                val session = launch()
                session.restore()
                failMark = true
                keys.afterSave = { keys.failErase = true }
                check(session.deviceSigner(account) == null)
                check(keys.saves == 1 && keys.retained)
                checkLegacyBytes()
                check(phone.list(session).status == 200)
                keys.failErase = false
                keys.afterSave = {}
                failMark = false
                val again = launch()
                again.restore()
                check(keys.saves == 1)
                check(checkNotNull(again.deviceSigner(account)).publicKey().size == 32)
                check(keys.saves == 2)
            }
        }

    @Test
    fun noEnrollmentDuringRenewalOrBeforeSavingTheRotatedSession() =
        runTest {
            with(Install(this)) {
                legacy()
                val session = launch()
                session.restore()
                val held = CompletableDeferred<Unit>()
                server.held[FakeServer.AUTHENTICATE] = held
                server.answer(FakeServer.LIST, FakeServer.Answer(401))
                val list = async { phone.list(session) }
                runCurrent()
                check(!list.isCompleted && session.deviceSigner(account) == null && keys.saves == 0)
                failWrites = true
                held.complete(Unit)
                check(list.await().status == 200)
                check(session.deviceSigner(account) == null && keys.saves == 0)
                failWrites = false
                check(phone.list(session).status == 200)
                val latest = checkNotNull(read()?.active?.session)
                check(session.deviceSigner(account) != null && read()?.active?.session == latest)
            }
        }

    @Test
    fun noUseDuringRevocationCheckOrSignOut() =
        runTest {
            with(Install(this)) {
                val session = launch()
                phone.signIn(session)
                val signer = checkNotNull(session.deviceSigner(account))
                val held = CompletableDeferred<Unit>()
                server.held[FakeServer.SNAPSHOT] = held
                val issued = session.issue(account)
                val confirmation = async { session.confirm(issued) }
                runCurrent()
                check(!confirmation.isCompleted && session.deviceSigner(account) == null)
                check(runCatching { signer.publicKey() }.isFailure)
                held.complete(Unit)
                confirmation.await()
                check(signer.publicKey().size == 32)
                val revoke = CompletableDeferred<Unit>()
                server.held[FakeServer.REVOKE] = revoke
                val leaving = async { session.signOut(SignOutScope.Current) }
                runCurrent()
                check(!leaving.isCompleted && session.deviceSigner(account) == null)
                check(runCatching { signer.publicKey() }.isFailure)
                revoke.complete(Unit)
                leaving.await()
                check(!keys.retained)
            }
        }

    @Test
    fun staleDurableIdentityCannotEnrollOrUse() =
        runTest {
            with(Install(this)) {
                val session = launch()
                phone.signIn(session)
                val signer = checkNotNull(session.deviceSigner(account))
                val record = checkNotNull(read())
                val active = checkNotNull(record.active)
                val other = active.session.copy(sessionId = active.session.sessionId.reversed())
                write(record.copy(active = active.copy(session = other)))
                check(session.deviceSigner(account) == null && runCatching { signer.publicKey() }.isFailure)
                write(record.copy(active = active.copy(devicePin = null)))
                check(session.deviceSigner(account) == null && keys.saves == 1)
                write(record)
                keys.create()
                check(session.deviceSigner(account) == null && keys.saves == 2)
                check(runCatching { signer.publicKey() }.isFailure)
            }
        }

    @Test
    fun checkedRenewalDoesNotRequireACachedProfile() =
        runTest {
            with(Install(this)) {
                phone.signIn(launch())
                phone.accounts.saved.clear()
                val session = launch()
                check((session.restore() as SignInState.SignedIn).checked)
                check(phone.list(session).status == 200)
                check(checkNotNull(session.deviceSigner(account)).publicKey().size == 32)
                check(keys.saves == 1)
            }
        }

    @Test
    fun cancelledCallerCannotUseOrCreate() =
        runTest {
            with(Install(this)) {
                legacy()
                val session = launch()
                session.restore()
                val pending = async(start = CoroutineStart.UNDISPATCHED) { session.deviceSigner(account) }
                pending.cancel()
                runCurrent()
                check(keys.saves == 0)
                val signer = checkNotNull(session.deviceSigner(account))
                val reads = keys.loads
                val operation = async(start = CoroutineStart.UNDISPATCHED) { signer.publicKey() }
                operation.cancel()
                runCurrent()
                check(keys.loads == reads)
            }
        }

    @Test
    fun cleanupInFlightCannotRaceEnrollment() =
        runTest {
            with(Install(this)) {
                legacy()
                val old = checkNotNull(read()?.active).session
                legacy()
                val owed = OwedSignOut(old, SignOutScope.Current)
                write(checkNotNull(read()).copy(owed = listOf(owed)))
                val held = CompletableDeferred<Unit>()
                server.held[FakeServer.REVOKE] = held
                val session = launch()
                session.restore()
                runCurrent()
                check(server.count(FakeServer.REVOKE) == 1 && session.deviceSigner(account) == null)
                check(keys.saves == 0)
                server.answer(FakeServer.REVOKE, FakeServer.Answer(503))
                held.complete(Unit)
                session.owedSent()
                val record = checkNotNull(read())
                check(record.owed.size == 1 && record.owed.single() != owed)
                check(session.deviceSigner(account) != null)
                check(read()?.owed == record.owed && server.count(FakeServer.REVOKE) == 1)
            }
        }

    @Test
    fun cancelledWhileSavingReplacesOrphanAfterRestart() =
        runTest {
            with(Install(this)) {
                legacy()
                val session = launch()
                session.restore()
                val request = async { session.deviceSigner(account) }
                keys.afterSave = { request.cancel() }
                runCurrent()
                check(request.isCancelled && keys.saves == 1)
                checkLegacyBytes()
                keys.afterSave = {}
                val again = launch()
                again.restore()
                check(keys.saves == 1)
                check(again.deviceSigner(account) != null && keys.saves == 2)
            }
        }

    @Test
    fun restoreCleanupDoesNotRequireAWorkingEmptyStore() =
        runTest {
            with(Install(this)) {
                keys.failErase = true
                val session = launch()
                check(session.restore() is SignInState.SignedOut)
                phone.signIn(session)
                check(phone.list(session).status == 200 && session.deviceSigner(account) == null)
                keys.failErase = false
                check(session.deviceSigner(account) != null)
            }
        }

    @Test
    fun recordChangedDuringKeySaveIsNeverOverwritten() =
        runTest {
            with(Install(this)) {
                legacy()
                val session = launch()
                session.restore()
                val original = checkNotNull(read())
                val active = checkNotNull(original.active)
                val other = original.copy(active = active.copy(account = AccountKey("other", account.accountId)))
                keys.afterSave = { write(other) }
                check(session.deviceSigner(account) == null && read() == other && keys.saves == 1)
                keys.afterSave = {}
                check(session.deviceSigner(account) == null && keys.saves == 1)
            }
        }

    @Test
    fun cannotForgetAPinThroughRenewal() =
        runTest {
            with(Install(this)) {
                val session = launch()
                phone.signIn(session)
                val saved = checkNotNull(read())
                val active = checkNotNull(saved.active)
                write(saved.copy(active = active.copy(devicePin = keys.create())))
                server.answer(FakeServer.LIST, FakeServer.Answer(401))
                check(phone.list(session).status == 200)
                check(session.deviceSigner(account) == null && keys.saves == 2)
            }
        }

    @Test
    fun aCheckedRetryReopensTheSameKey() =
        runTest {
            with(Install(this)) {
                val session = launch()
                phone.signIn(session)
                val first = checkNotNull(session.deviceSigner(account))
                val before = first.publicKey()
                server.answer(FakeServer.LIST, FakeServer.Answer(401))
                server.answer(FakeServer.AUTHENTICATE, FakeServer.Answer(403))
                check(runCatching { phone.list(session) }.isFailure)
                check(session.deviceSigner(account) == null)
                check(phone.list(session).status == 200)
                check(before.contentEquals(first.publicKey()) && keys.saves == 1)
            }
        }

    @Test
    fun aFailedResetCannotFollowANewSignIn() =
        runTest {
            with(Install(this)) {
                val session = launch()
                phone.signIn(session)
                server.online = false
                failWrites = true
                failReset = true
                keys.failErase = true
                check(runCatching { session.signOut(SignOutScope.Current) }.isFailure)
                server.online = true
                failWrites = false
                failReset = false
                keys.failErase = false
                val again = launch()
                check(again.restore() is SignInState.Closed)
                again.startOver()
                phone.signIn(again)
                val fresh = checkNotNull(again.deviceSigner(account)).publicKey()
                val last = launch()
                check(last.restore() is SignInState.SignedIn)
                check(fresh.contentEquals(checkNotNull(last.deviceSigner(account)).publicKey()))
            }
        }

    @Test
    fun noSignerFromAnUncommittedMark() =
        runTest {
            with(Install(this)) {
                legacy()
                val session = launch()
                session.restore()
                dropMark = true
                check(session.deviceSigner(account) == null)
                checkLegacyBytes()
                dropMark = false
                check(session.deviceSigner(account) != null && keys.saves == 2)
            }
        }

    @Test
    fun ordinaryAuthWriteFailureStillStopsLogin() =
        runTest {
            with(Install(this)) {
                val session = launch()
                val start = session.begin()
                val held = CompletableDeferred<Unit>()
                server.held[FakeServer.ME] = held
                val login = async { runCatching { session.complete(phone.callback(start)) }.exceptionOrNull() }
                runCurrent()
                check(!login.isCompleted && server.count(FakeServer.ME) == 1)
                failWrites = true
                held.complete(Unit)
                val failure = login.await()
                check(failure is AuthFailure && failure.reason == AuthFailure.Reason.Binding)
                check(read() == null && keys.saves == 0 && server.count(FakeServer.REVOKE) == 1)
            }
        }

    @Test
    fun aLegacyRecordOfAnotherEnvironmentCannotEnroll() =
        runTest {
            with(Install(this)) {
                legacy()
                val record = checkNotNull(read())
                val active = checkNotNull(record.active)
                val other = AccountKey("other", account.accountId)
                write(record.copy(active = active.copy(account = other)))
                val session = launch()
                session.restore()
                check(session.deviceSigner(account) == null && session.deviceSigner(other) == null)
                check(keys.saves == 0)
            }
        }

    @Test
    fun retryingRemovalDoesNotRetireAFutureDevice() =
        runTest {
            with(Install(this)) {
                val session = launch()
                phone.signIn(session)
                server.online = false
                failWrites = true
                failReset = true
                check(runCatching { session.signOut(SignOutScope.Current) }.isFailure)
                failWrites = false
                failReset = false
                session.signOut(SignOutScope.Current)
                server.online = true
                phone.signIn(session)
                val again = launch()
                check(again.restore() is SignInState.SignedIn)
                again.owedSent()
                check(again.deviceSigner(account) != null)
            }
        }

    @Test
    fun cancellationDuringTheRecordReadStopsBeforeTheStore() =
        runTest {
            with(Install(this)) {
                legacy()
                val session = launch()
                session.restore()
                val request = async { session.deviceSigner(account) }
                afterRead = { request.cancel() }
                runCurrent()
                check(request.isCancelled && keys.saves == 0)
            }
        }

    @Test
    fun aResetFailureBelongsOnlyToThatSignIn() =
        runTest {
            with(Install(this)) {
                val session = launch()
                phone.signIn(session)
                val old = checkNotNull(session.deviceSigner(account)).publicKey()
                server.online = false
                failWrites = true
                failReset = true
                keys.failErase = true
                check(runCatching { session.signOut(SignOutScope.Current) }.isFailure)
                server.online = true
                failWrites = false
                failReset = false
                val disabled = launch(false)
                disabled.startOver()
                phone.signIn(disabled)
                checkLegacyBytes()
                keys.failErase = false
                val again = launch()
                check(again.restore() is SignInState.SignedIn)
                check(keys.saves == 1)
                check(!old.contentEquals(checkNotNull(again.deviceSigner(account)).publicKey()))
                check(keys.saves == 2)
            }
        }

    @Test
    fun replacementDuringRenewalSurvives() =
        runTest {
            for (replacePin in listOf(false, true)) {
                with(Install(this)) {
                    legacy()
                    val session = launch()
                    session.restore()
                    val held = CompletableDeferred<Unit>()
                    server.held[FakeServer.AUTHENTICATE] = held
                    server.answer(FakeServer.LIST, FakeServer.Answer(401))
                    val request = async { runCatching { phone.list(session) } }
                    runCurrent()
                    check(!request.isCompleted && server.count(FakeServer.AUTHENTICATE) == 2)
                    val record = checkNotNull(read())
                    val bound = checkNotNull(record.active)
                    val other =
                        if (replacePin) {
                            bound.copy(devicePin = checkNotNull(keys.create()))
                        } else {
                            bound.copy(session = bound.session.copy(sessionId = bound.session.sessionId.reversed()))
                        }
                    val replacement = record.copy(active = other)
                    write(replacement)
                    val before = keys.saves
                    held.complete(Unit)
                    request.await()
                    check(read() == replacement)
                    check(session.deviceSigner(account) == null && keys.saves == before)
                }
            }
        }

    @Test
    fun retriedRequestEndsDeviceAccessUntilChecked() =
        runTest {
            with(Install(this)) {
                val session = launch()
                phone.signIn(session)
                val signer = checkNotNull(session.deviceSigner(account))
                val before = signer.publicKey()
                server.answer(FakeServer.LIST, FakeServer.Answer(401), ended())
                check(runCatching { phone.list(session) }.isFailure)
                val count = server.requests.size
                check(session.deviceSigner(account) == null && runCatching { signer.publicKey() }.isFailure)
                check(server.requests.size == count)
                session.refresh()
                check(before.contentEquals(signer.publicKey()) && keys.saves == 1)
            }
        }

    private fun ended() = FakeServer.Answer(401, """{"error":{"code":"session_revoked"}}""")

    @Test
    fun confirmedRevocationOutlivesFailedVaultRead() =
        runTest {
            with(Install(this)) {
                val session = launch()
                phone.signIn(session)
                val signer = checkNotNull(session.deviceSigner(account))
                val issued = session.issue(account)
                server.answer(FakeServer.SNAPSHOT, ended(), ended())
                val held = CompletableDeferred<Unit>()
                server.held[FakeServer.SNAPSHOT] = held
                val checking = async { runCatching { session.confirm(issued) }.exceptionOrNull() }
                runCurrent()
                check(server.count(FakeServer.SNAPSHOT) == 1 && !checking.isCompleted)
                failNextRead = true
                held.complete(Unit)
                check((checking.await() as? AuthFailure)?.reason == AuthFailure.Reason.Storage)
                check(server.count(FakeServer.SNAPSHOT) == 2)
                check(session.deviceSigner(account) == null && runCatching { signer.publicKey() }.isFailure)
                check(keys.saves == 1)
            }
        }

    @Test
    fun earlyRenewalBlocksKeyUseWithoutFetching() =
        runTest {
            val phone = Phone(this)
            val keys = Device()
            val session = phone.launch(keys)
            phone.signIn(session)
            val signer = checkNotNull(session.deviceSigner(phone.account))
            phone.skipped += FakeServer.LIFETIME - 30
            val count = phone.server.requests.size
            check(session.deviceSigner(phone.account) == null && runCatching { signer.publicKey() }.isFailure)
            check(phone.server.requests.size == count)
            check(phone.list(session).status == 200)
            check(signer.publicKey().size == 32 && keys.saves == 1)
        }

    @Test
    fun committedMarkRecoversOnFirstNeed() = runTest { recoverMark(renew = false) }

    @Test
    fun committedMarkRecoversThroughRenewal() = runTest { recoverMark(renew = true) }

    private suspend fun TestScope.recoverMark(renew: Boolean) {
        with(Install(this)) {
            legacy()
            val session = launch()
            session.restore()
            failVerification = true
            check(session.deviceSigner(account) == null)
            val committed = checkNotNull(read()?.active?.devicePin)
            check(keys.saves == 1)
            failVerification = false
            if (renew) {
                server.answer(FakeServer.LIST, FakeServer.Answer(401))
                check(phone.list(session).status == 200)
            }
            val count = writes
            check(checkNotNull(session.deviceSigner(account)).publicKey().contentEquals(keys.use(committed, null)))
            check(keys.saves == 1 && writes == count && read()?.active?.devicePin == committed)
        }
    }

    @Test
    fun startingOverDiscardsTruncatedRetirement() =
        runTest {
            with(Install(this)) {
                phone.signIn(launch())
                keys.truncateRetirement()
                val reset = launch()
                check(reset.restore() is SignInState.Closed)
                reset.startOver()
                phone.signIn(reset)
                val next = launch()
                check(next.restore() is SignInState.SignedIn)
                check(next.deviceSigner(account) != null)
            }
        }

    @Test
    fun oldProfileAnswerCannotClearANewerRefusal() =
        runTest {
            with(Install(this)) {
                val session = launch()
                phone.signIn(session)
                val held = CompletableDeferred<Unit>()
                server.held[FakeServer.ME] = held
                val profile = async { session.refresh() }
                runCurrent()
                check(!profile.isCompleted && server.count(FakeServer.ME) == 2)
                server.answer(FakeServer.LIST, FakeServer.Answer(401), ended())
                check(runCatching { phone.list(session) }.isFailure)
                held.complete(Unit)
                profile.await()
                check(session.deviceSigner(account) == null)
                session.refresh()
                check(session.deviceSigner(account) != null)
            }
        }

    @Test
    fun refusedRenewalLeavesAnotherBindingAlone() =
        runTest {
            with(Install(this)) {
                val session = launch()
                phone.signIn(session)
                val held = CompletableDeferred<Unit>()
                server.held[FakeServer.AUTHENTICATE] = held
                server.answer(FakeServer.LIST, FakeServer.Answer(401))
                val request = async { runCatching { phone.list(session) }.isFailure }
                runCurrent()
                check(!request.isCompleted && server.count(FakeServer.AUTHENTICATE) == 2)
                server.endEverySession()
                val record = checkNotNull(read())
                val replacement = record.copy(active = checkNotNull(record.active).copy(devicePin = keys.create()))
                write(replacement)
                held.complete(Unit)
                check(request.await())
                check(read() == replacement && keys.retained && session.deviceSigner(account) == null)
            }
        }
}
