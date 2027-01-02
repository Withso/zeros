package build.zeros.core.auth

import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.HttpTransport
import build.zeros.core.MeResponse
import build.zeros.core.WireJson
import build.zeros.core.auth.AuthFailure.Reason
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus
import java.io.IOException
import java.time.Clock
import java.time.Instant
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/** What the app can open. */
public sealed interface SignInState {
    /** Nothing was read yet. */
    public data object Starting : SignInState

    /** With [endedElsewhere], someone was signed in until the server said that the session is over. */
    public data class SignedOut(
        public val endedElsewhere: Boolean = false,
    ) : SignInState

    /** With [checked] false, only the saved copy says who this is, because the server couldn't be reached. */
    public data class SignedIn(
        public val me: MeResponse,
        public val checked: Boolean,
    ) : SignInState

    /** Signed in to an account that waits for its deletion. [AuthSession.restoreAccount] keeps it. */
    public data class DeletionScheduled(
        public val email: String,
        public val at: Instant,
    ) : SignInState

    /** A sign-in is kept but opens nothing now. [AuthSession.restore] tries again. */
    public data class Closed(
        public val failure: AuthFailure,
    ) : SignInState
}

/** How a sign-out ended at the server. This device is signed out in every case. */
public enum class SignOutResult {
    Revoked,

    /** The server couldn't be reached. The app sends it again at each launch until the server answers. */
    Owed,
    Refused,
}

/** What the phone saves for each account. Every step throws [AuthFailure.Reason.Storage] when the phone can't do it. */
public interface AccountData {
    /**
     * The server said that [account] is [me]. Now it can save, which it can't before and after it was erased, and what
     * it saved for an organization that [me] no longer names goes.
     */
    public suspend fun open(
        account: AccountKey,
        me: MeResponse,
    )

    /** Who the saved copy says this account is. */
    public suspend fun me(account: AccountKey): MeResponse?

    /** Erases what every account saved, or every other one than [except]. */
    public suspend fun eraseAll(except: AccountKey? = null)
}

/** A token and the sign-in it was issued in, so an answer to an earlier one never touches a later one. */
internal class Issued(
    val generation: Int,
    val token: Secret,
)

/**
 * The sign-in of this device. Every step runs one at a time and to its end even when its caller goes away, because a
 * renewed credential that isn't saved is lost: the provider accepts each one once.
 *
 * [io] may block, for the vault.
 */
public class AuthSession(
    config: AuthConfig,
    transport: HttpTransport,
    private val vault: AuthVault,
    private val accounts: AccountData,
    scope: CoroutineScope,
    io: CoroutineDispatcher,
    private val clock: Clock = Clock.systemUTC(),
    private val deviceKeys: DeviceKeyStore? = null,
) {
    private class Access(
        val token: Secret,
        val expiresAt: Instant,
        var me: MeResponse,
        var device: BoundSession?,
    )

    /**
     * A sign-in to an account that waits for its deletion. The server lets it do nothing but keep the account. It stays
     * in memory, so the next start of the app asks for a new sign-in.
     */
    private class Waiting(
        val reply: TokenReply,
        val session: SavedSession,
        val deletionId: String,
    )

    private val wire = AuthWire(config, transport, clock)
    private val environment = config.environment
    private val apiPrefix = "${config.api}/v1/"

    // One at a time, but another step can run while one waits. Each step therefore reads the vault and `generation`
    // again after a wait before it changes anything.
    private val lane = scope + SupervisorJob(scope.coroutineContext.job) + io.limitedParallelism(1)

    private val mutableState = MutableStateFlow<SignInState>(SignInState.Starting)
    public val state: StateFlow<SignInState> = mutableState.asStateFlow()

    @Volatile private var current: Access? = null
    private var confirming = 0

    // Only a server check begun after the latest refusal can clear it.
    private var deviceRefusal: Any? = null

    /** Who the saved copy says this is, until the first check. */
    private var saved: MeResponse? = null
    private var generation = 0
    private var transitioning = false
    private var needsRenewal = false
    private var upgrade: AuthFailure? = null
    private var unboundAccess: Secret? = null
    private var waiting: Waiting? = null

    /** The newest credential of the sign-in while the vault can't keep it. The one saved there no longer works. */
    private var unsaved: SavedSession? = null

    /** The session last turned down in this run, in case the vault couldn't keep that. */
    private var refusedSession: String? = null
    private var renewal: Deferred<Access>? = null

    /** The wait between two tries of [renewal]. A sign-out ends it. */
    private var pause: Job? = null
    private var hurrying = false
    private var wake: Job? = null

    /** Owed sign-outs on their way: one try for each person's every session, one for all others. */
    private val sendingEverywhere = mutableMapOf<String, Deferred<Boolean>>()
    private var sendingOthers: Job? = null

    /** The address to open in the browser. With [fresh], the browser asks who signs in even if it knows someone. */
    public suspend fun begin(fresh: Boolean = false): String =
        step {
            recordToBeginOn()
            // What a sign-out couldn't erase goes before someone else can sign in.
            accounts.eraseAll()
            // An owed sign-out of every session would end the new sign-in too, so it goes first.
            val people = recordToBeginOn().owedEverywhere
            if (people.isNotEmpty()) {
                sendEverywhereNow(people)
                recordToBeginOn()
            }
            val attempt = AuthorizationAttempt.begin(wire.config, clock.instant())
            change { it.copy(attempt = attempt) }
            attempt.start(wire.config, fresh)
        }

    private fun recordToBeginOn(): AuthRecord {
        val record = read() ?: AuthRecord()
        val free = !transitioning && current == null && record.active == null && record.unbound == null
        if (!free) throw AuthFailure(Reason.Busy)
        return record
    }

    public suspend fun cancel(): Unit = step { change { it.copy(attempt = null) } }

    /**
     * Finishes the sign-in with the address the browser came back with. Any page or app can open that address, so one
     * that doesn't answer the sign-in under way leaves it as it is.
     */
    public suspend fun complete(callback: String): MeResponse =
        signingIn {
            val attempt = read()?.attempt
            val answer = attempt?.answer(callback, wire.config) ?: throw AuthFailure(Reason.Callback)
            change { it.copy(attempt = null) }
            val code = attempt.code(answer, clock.instant())
            val reply = wire.exchange(code, attempt.verifier)
            bind(reply, reply.method, clock.instant().epochSecond)
        }

    /** [method] and [since] describe the sign-in itself, so finishing it after an update keeps them. */
    private suspend fun bind(
        reply: TokenReply,
        method: String?,
        since: Long?,
    ): MeResponse {
        try {
            val claims = reply.claims(wire.config)
            val session = SavedSession(claims.subject, claims.sessionId, reply.refresh, method, since)
            val me =
                try {
                    wire.me(reply, expected = null)
                } catch (failure: AuthFailure) {
                    if (failure.reason == Reason.UpgradeRequired) {
                        change { it.copy(unbound = session) }
                        unboundAccess = reply.access
                    }
                    throw failure
                }
            val account = AccountKey(environment, me.user.id)
            accounts.open(account, me)
            val bound = BoundSession(account, session)
            change { it.copy(active = bound, unbound = null) }
            wait(null, claims.sessionId)
            publish(reply, claims, me, bound)
            return me
        } catch (error: Exception) {
            if ((error as? HttpException)?.code == "account_deleted" && waitForDeletion(reply, method, since)) {
                throw AuthFailure(Reason.DeletionScheduled)
            }
            val failure = error as? AuthFailure
            if (failure?.reason == Reason.UpgradeRequired) throw stopForUpgrade(failure)
            if (failure?.reason == Reason.ClientDisabled) throw failure
            revoke(reply.access, SignOutScope.Current)
            throw AuthFailure(Reason.Binding)
        }
    }

    /** False when nothing can keep the account any more, or nobody could say. */
    private suspend fun waitForDeletion(
        reply: TokenReply,
        method: String?,
        since: Long?,
    ): Boolean {
        val claims = reply.claims(wire.config)
        val (deletion, at) =
            try {
                wire.scheduledDeletion(reply.access)?.let { it to Instant.parse(it.purgeAfter) }
            } catch (_: Exception) {
                null
            } ?: return false
        val session = SavedSession(claims.subject, claims.sessionId, reply.refresh, method, since)
        wait(Waiting(reply, session, deletion.id), claims.sessionId)
        mutableState.value = SignInState.DeletionScheduled(reply.user.email, at)
        return true
    }

    /** The sign-in [sessionId] takes the place of an earlier one whose account waited for its deletion. */
    private fun wait(
        next: Waiting?,
        sessionId: String,
    ) {
        val earlier = waiting?.session
        waiting = next
        if (earlier == null || earlier.sessionId == sessionId) return
        orNull { change { it.copy(owed = it.owed + OwedSignOut(earlier, SignOutScope.Current)) } }
        sendOwedLater()
    }

    /**
     * Keeps the account that waits for its deletion, and opens it. The server asks for a new sign-in when this one is
     * older than a few minutes, which throws [AuthFailure.Reason.NeedsFreshSignIn].
     */
    public suspend fun restoreAccount(): MeResponse =
        signingIn {
            var kept = waiting ?: throw AuthFailure(Reason.SignedOut)
            try {
                // The screen may have stood there for longer than a token lasts.
                if (kept.reply.claims(wire.config).expiresAt - clock.instant().epochSecond <= EARLY_SECONDS) {
                    val reply = renewUnbound(kept.session)
                    kept = Waiting(reply, kept.session.copy(refresh = reply.refresh), kept.deletionId)
                    waiting = kept
                }
                keep(kept)
                waiting = null
                bind(kept.reply, kept.session.method, kept.session.since)
            } catch (failure: AuthFailure) {
                if (failure.reason == Reason.UpgradeRequired) throw stopForUpgrade(failure)
                // This session is over, so only a new sign-in can go on.
                if (failure.reason in OVER) {
                    waiting = null
                    mutableState.value = SignInState.SignedOut()
                }
                throw failure
            }
        }

    private suspend fun keep(account: Waiting) {
        try {
            wire.restoreAccount(account.reply.access, account.deletionId)
        } catch (error: HttpException) {
            when {
                // Already kept: by a try whose answer was lost, or on another device.
                error.code == "deletion_not_pending" -> Unit

                error.code == "reauthentication_required" -> throw AuthFailure(Reason.NeedsFreshSignIn)

                error.isTransient -> throw AuthFailure(Reason.Unavailable)

                else -> throw AuthFailure(Reason.Refused)
            }
        } catch (_: IOException) {
            throw AuthFailure(Reason.Unavailable)
        }
    }

    /** Opens the saved sign-in at launch, or again after it couldn't be checked. */
    public suspend fun restore(): SignInState =
        step {
            if (transitioning) throw AuthFailure(Reason.Busy)
            if (current == null && waiting == null) {
                try {
                    if (transitioning { restoreChecked() } == null) mutableState.value = SignInState.SignedOut()
                } catch (failure: AuthFailure) {
                    val copy = if (failure.reason == Reason.Unavailable) restoreSaved() else null
                    // A request can have checked the sign-in meanwhile.
                    if (current == null && waiting == null) {
                        mutableState.value = copy?.let { SignInState.SignedIn(it, checked = false) } ?: closed(failure)
                    }
                } finally {
                    // Once the launch is done, so a slow answer never holds it up.
                    sendOwedLater()
                }
            }
            mutableState.value
        }

    private fun closed(failure: AuthFailure): SignInState {
        if (deviceKeys != null && failure.reason == Reason.Storage) return SignInState.Closed(failure)
        val record = orNull { read() ?: AuthRecord() }
        val signedOut = record != null && record.active == null && record.unbound == null
        if (!signedOut) return SignInState.Closed(failure)
        return mutableState.value as? SignInState.SignedOut ?: SignInState.SignedOut()
    }

    private suspend fun restoreChecked(): MeResponse? {
        upgrade?.let { throw it }
        // Whatever ended an earlier sign-in, even a vault that lost it, nothing of it stays here.
        val initial = read()
        val signedIn = initial?.active?.account
        try {
            if (signedIn == null && initial?.unbound == null) deviceKeys?.cleanUp()
        } finally {
            orNull { accounts.eraseAll(except = signedIn) }
        }
        var record = read() ?: return null
        record.active?.let { deviceKeys?.checkActive(it.session) }
        val person = record.active?.session?.subject ?: record.unbound?.subject
        if (person in record.owedEverywhere) {
            sendEverywhereNow(setOfNotNull(person))
            record = read() ?: return null
        }
        record.unbound?.let { return bindAgain(it) }
        if (record.active == null) return null
        return try {
            // One try, so a launch without a connection opens the saved copy at once.
            renew(attempts = 1).me
        } catch (failure: AuthFailure) {
            throw if (failure.reason == Reason.UpgradeRequired) stopForUpgrade(failure) else failure
        }
    }

    /** Finishes a sign-in that an older version of the app couldn't. */
    private suspend fun bindAgain(unbound: SavedSession): MeResponse? {
        val reply =
            try {
                renewUnbound(unbound)
            } catch (failure: AuthFailure) {
                if (failure.reason != Reason.InvalidGrant && failure.reason != Reason.Binding) throw failure
                change { it.copy(unbound = null) }
                if (failure.reason == Reason.Binding) throw failure
                return null
            }
        orNull { change { it.copy(unbound = unbound.copy(refresh = reply.refresh)) } }
        return try {
            bind(reply, unbound.method, unbound.since)
        } catch (failure: AuthFailure) {
            if (failure.reason != Reason.UpgradeRequired) change { it.copy(unbound = null) }
            throw failure
        }
    }

    private suspend fun renewUnbound(unbound: SavedSession): TokenReply {
        val reply = wire.renew(unbound.refresh, attempts = 1)
        if (!reply.isOf(unbound)) throw AuthFailure(Reason.Binding)
        return reply
    }

    /** Without a connection: what is saved, unless the server turned this sign-in down or something still ends it. */
    private suspend fun restoreSaved(): MeResponse? {
        val record = orNull { read() }
        val bound = record?.active ?: return null
        val open =
            upgrade == null && record.unbound == null && !bound.refused && refusedSession != bound.session.sessionId
        if (!open) return null
        val me = orNull { accounts.me(bound.account) }
        if (me?.user?.id != bound.account.accountId || current != null || transitioning) return null
        if (orNull { read() }?.active?.account != bound.account) return null
        saved = me
        return me
    }

    /** Checks a sign-in opened from the saved copy, together with any request already doing so. */
    public suspend fun verify(): MeResponse =
        step {
            upgrade?.let { throw it }
            val known =
                current ?: run {
                    if (saved == null) throw AuthFailure(Reason.SignedOut)
                    savedAccess()
                    current ?: throw AuthFailure(Reason.SignedOut)
                }
            sendOwedLater()
            known.me
        }

    /**
     * One try without waiting, so a request without a connection falls back to the saved copy at once. The owed
     * sign-out that would end this sign-in goes first, as at launch.
     */
    private suspend fun savedAccess(): Issued {
        val person =
            read()?.let { record ->
                record.active
                    ?.session
                    ?.subject
                    ?.takeIf { it in record.owedEverywhere }
            }
        if (person != null && !(sendingEverywhere[person] ?: sendEverywhere(person)).await()) {
            throw AuthFailure(Reason.Storage)
        }
        // A sign-out renews by itself, and a second renewal with the same credential would end both.
        if (transitioning) throw AuthFailure(Reason.SignedOut)
        try {
            return renewed(attempts = 1)
        } catch (failure: AuthFailure) {
            when (failure.reason) {
                Reason.UpgradeRequired -> {
                    throw stopForUpgrade(failure)
                }

                Reason.Refused -> {
                    saved = null
                    mutableState.value = SignInState.Closed(failure)
                    throw failure
                }

                else -> {
                    throw failure
                }
            }
        }
    }

    private suspend fun access(): Issued {
        upgrade?.let { throw it }
        if (transitioning) throw AuthFailure(Reason.SignedOut)
        if (unsaved != null) orNull { change { it } }
        val known = current
        if (known == null) {
            if (saved == null) throw AuthFailure(Reason.SignedOut)
            return savedAccess()
        }
        if (needsRenewal || renewal != null || known.isExpiring()) return renewed()
        return Issued(generation, known.token)
    }

    private fun Access.isExpiring(): Boolean = expiresAt.epochSecond - clock.instant().epochSecond <= EARLY_SECONDS

    private suspend fun afterRefusal(refused: Issued): Issued {
        upgrade?.let { throw it }
        val known = current
        if (transitioning || refused.generation != generation || known == null) throw AuthFailure(Reason.SignedOut)
        return if (known.token != refused.token) access() else renewed()
    }

    private suspend fun renewed(attempts: Int = ATTEMPTS): Issued {
        val started = generation
        val fresh = renew(attempts)
        upgrade?.let { throw it }
        if (started != generation || transitioning || current !== fresh) throw AuthFailure(Reason.SignedOut)
        return Issued(started, fresh.token)
    }

    /** Everyone who needs a new token waits for the same one. */
    private suspend fun renew(attempts: Int = ATTEMPTS): Access {
        renewal?.let { return it.await() }
        val bound = read()?.active ?: throw AuthFailure(Reason.SignedOut)
        val started = generation
        needsRenewal = true
        val next =
            lane.async {
                try {
                    renewAndCheck(bound, started, attempts)
                } catch (failure: AuthFailure) {
                    if (failure.reason == Reason.Refused) {
                        refusedSession = bound.session.sessionId
                        orNull { changeRefused(bound, true) }
                    }
                    throw failure
                } finally {
                    renewal = null
                }
            }
        renewal = next
        return next.await()
    }

    private suspend fun renewAndCheck(
        bound: BoundSession,
        started: Int,
        attempts: Int,
    ): Access {
        val reply =
            try {
                wire.renew(bound.session.refresh, attempts) { wait ->
                    pauseRenewal(wait)
                    requireSame(started)
                }
            } catch (failure: AuthFailure) {
                if (failure.reason != Reason.InvalidGrant) throw failure
                requireSame(started)
                if (deviceKeys != null && read()?.active != bound) throw AuthFailure(Reason.SignedOut)
                forget(bound, elsewhere = true)
                throw failure
            }
        if (started != generation) throw AuthFailure(Reason.SignedOut)
        if (!reply.isOf(bound.session)) {
            endReplaced(bound, reply)
        }
        // The old credential no longer works, so the new one is saved before anything else waits.
        val next = bound.copy(session = bound.session.copy(refresh = reply.refresh))
        try {
            change {
                if (deviceKeys != null &&
                    (it.active != bound || it.unbound != null)
                ) {
                    throw AuthFailure(Reason.SignedOut)
                }
                it.copy(active = next, unbound = null)
            }
        } catch (failure: AuthFailure) {
            if (deviceKeys != null && failure.reason == Reason.SignedOut) throw failure
            unsaved = next.session
        }
        val me = current?.me ?: check(next, reply).also { accounts.open(bound.account, it) }
        requireSame(started)
        if (refusedSession == bound.session.sessionId) refusedSession = null
        if (bound.refused) orNull { changeRefused(bound, false) }
        val checked =
            next.copy(refused = false).takeIf {
                current == null || current?.device == bound.copy(refused = false)
            }
        return publish(reply, reply.claims(wire.config), me, checked)
    }

    /** The first answer in this run about who the sign-in belongs to. */
    private suspend fun check(
        bound: BoundSession,
        reply: TokenReply,
    ): MeResponse =
        try {
            wire.me(reply, bound.account)
        } catch (failure: AuthFailure) {
            when (failure.reason) {
                Reason.ClientDisabled -> forget(bound)
                Reason.Binding -> endReplaced(bound, reply)
                else -> Unit
            }
            throw failure
        } catch (error: HttpException) {
            if (error.status == 401 && isRevoked(reply.access)) {
                forget(bound, elsewhere = true)
                throw AuthFailure(Reason.SignedOut)
            }
            throw AuthFailure(if (error.isTransient) Reason.Unavailable else Reason.Refused)
        } catch (_: IOException) {
            throw AuthFailure(Reason.Unavailable)
        } catch (_: IllegalArgumentException) {
            throw AuthFailure(Reason.Refused)
        }

    /** Waits until a renewal may ask again, or a sign-out needs it to stop. */
    private suspend fun pauseRenewal(wait: Duration) {
        if (!hurrying) {
            val waiting = lane.launch { delay(wait) }
            pause = waiting
            waiting.join()
        }
        if (hurrying) throw AuthFailure(Reason.SignedOut)
    }

    /** Only a revocation the server confirms ends the sign-in here. Not reaching it leaves that open. */
    private suspend fun isRevoked(access: Secret): Boolean {
        val refusal = deviceRefusal
        return try {
            val revoked = wire.confirmsRevocation(access)
            if (!revoked && refusal != null && refusal === deviceRefusal && current?.token == access) {
                deviceRefusal = null
            }
            revoked
        } catch (failure: AuthFailure) {
            if (failure.reason != Reason.Unavailable) throw failure
            false
        } catch (error: HttpException) {
            throw AuthFailure(if (error.isTransient) Reason.Unavailable else Reason.Refused)
        } catch (_: IOException) {
            throw AuthFailure(Reason.Unavailable)
        }
    }

    /** The provider or the server named someone else than the person signed in. */
    private suspend fun endReplaced(
        bound: BoundSession,
        reply: TokenReply,
    ): Nothing {
        revoke(reply.access, SignOutScope.Current)
        forget(bound)
        throw AuthFailure(Reason.Binding)
    }

    private fun requireSame(started: Int) {
        upgrade?.let { throw it }
        if (started != generation) throw AuthFailure(Reason.SignedOut)
    }

    internal suspend fun deviceSigner(account: AccountKey): DeviceSigner? {
        val keys = deviceKeys ?: return null
        val access = current ?: return null
        val caller = currentCoroutineContext().job
        return step {
            caller.ensureActive()
            if (current !== access) return@step null
            val pin = enroll(access, account, keys, caller) ?: return@step null
            val started = generation
            DeviceSigner { message ->
                val owner = currentCoroutineContext().job
                step {
                    owner.ensureActive()
                    if (started != generation || deviceRecord(account)?.active?.devicePin != pin) {
                        throw AuthFailure(Reason.SignedOut)
                    }
                    owner.ensureActive()
                    keys.use(pin, message)
                }
            }
        }
    }

    private fun enroll(
        access: Access,
        account: AccountKey,
        keys: DeviceKeyStore,
        caller: Job,
    ): Secret? =
        orNull {
            val active = deviceRecord(account)?.active ?: return@orNull null
            caller.ensureActive()
            active.devicePin?.let {
                keys.use(it, null)
                return@orNull it
            }
            val pin = keys.create() ?: return@orNull null
            caller.ensureActive()
            val latest = deviceRecord(account) ?: return@orNull null
            val marked = active.copy(devicePin = pin)
            caller.ensureActive()
            vault.write(latest.copy(active = marked))
            // A failed verification read must not lose the pin the vault just committed.
            access.device = marked
            if (vault.read()?.active != marked) {
                access.device = active
                return@orNull null
            }
            pin
        }

    private fun deviceRecord(account: AccountKey): AuthRecord? {
        val access = current ?: return null
        if (transitioning || upgrade != null || needsRenewal || renewal != null || unsaved != null) return null
        if (deviceRefusal != null || confirming != 0 || sendingOthers != null ||
            sendingEverywhere.isNotEmpty()
        ) {
            return null
        }
        if (account != AccountKey(environment, access.me.user.id) || access.isExpiring()) return null
        val record = vault.read() ?: return null
        val active = record.active ?: return null
        if (record.unbound != null || active != access.device || active.account != account) return null
        if (active.refused || refusedSession == active.session.sessionId) return null
        if (record.owed.any {
                it.session.sessionId == active.session.sessionId ||
                    it.endsEverySessionOf(active.session.subject)
            }
        ) {
            return null
        }
        return record
    }

    private fun publish(
        reply: TokenReply,
        claims: TokenReply.Claims,
        me: MeResponse,
        checked: BoundSession?,
    ): Access {
        val device = if (deviceKeys != null) checked else null
        val access = Access(reply.access, Instant.ofEpochSecond(claims.expiresAt.toLong()), me, device)
        current = access
        saved = null
        needsRenewal = false
        mutableState.value = SignInState.SignedIn(me, checked = true)
        wake?.cancel()
        val wait = access.expiresAt.epochSecond - clock.instant().epochSecond - EARLY_SECONDS
        // A date that is already over must not renew in a loop. Every request checks it anyway.
        if (upgrade == null && wait in 1..MAX_WAKE_SECONDS) {
            val issued = Issued(generation, access.token)
            wake =
                lane.launch {
                    delay(wait.seconds)
                    orNull { afterRefusal(issued) }
                }
        }
        return access
    }

    private fun stopForUpgrade(failure: AuthFailure): AuthFailure {
        upgrade = failure
        wake?.cancel()
        mutableState.value = SignInState.Closed(failure)
        return failure
    }

    /**
     * Sends [request] to the server as [account] and returns its successful reply. A 401 is tried once more with a new
     * token. Any other answer is thrown as [HttpException], and [IOException] means none came.
     */
    public suspend fun send(
        request: HttpRequest,
        account: AccountKey,
    ): HttpResponse {
        val first =
            step {
                if (!request.url.startsWith(apiPrefix)) throw AuthFailure(Reason.Binding)
                accessOf(account)
            }
        return try {
            sendOnce(request, first)
        } catch (error: HttpException) {
            if (error.status != 401) throw error
            if (error.code in ENDED) {
                orNull { confirm(first) }
                throw error
            }
            sendOnce(request, step { afterRefusal(first) })
        }
    }

    /** The request itself belongs to its caller and stops with it. Only what its answer changes here doesn't. */
    private suspend fun sendOnce(
        request: HttpRequest,
        issued: Issued,
    ): HttpResponse {
        val response = wire.send(request, issued.token)
        return step {
            if (transitioning || issued.generation != generation) throw AuthFailure(Reason.SignedOut)
            upgrade?.let { throw it }
            if (response.isSuccess) return@step response
            throw refusal(response)
        }
    }

    private suspend fun accessOf(account: AccountKey): Issued {
        val me = current?.me ?: saved ?: throw upgrade ?: AuthFailure(Reason.SignedOut)
        if (account != AccountKey(environment, me.user.id)) throw AuthFailure(Reason.Binding)
        return access()
    }

    /** What to throw for [response]. One that ends every request alike has closed or ended the sign-in by then. */
    private suspend fun refusal(response: HttpResponse): Exception {
        val error = wire.exception(response)
        if (deviceKeys != null && error.status == 401 && error.code in ENDED) deviceRefusal = Any()
        val failure = error.failure() ?: return error
        if (failure.reason == Reason.UpgradeRequired) return stopForUpgrade(failure)
        read()?.active?.let { forget(it) }
        return failure
    }

    /** A token to open a connection with that then stays open. [refused] is one that the server no longer takes. */
    internal suspend fun issue(
        account: AccountKey,
        refused: Issued? = null,
    ): Issued = step { if (refused == null) accessOf(account) else afterRefusal(refused) }

    internal fun authorized(
        request: HttpRequest,
        issued: Issued,
    ): HttpRequest = wire.authorized(request, issued.token)

    /** The server refused a connection opened with [issued]. */
    internal suspend fun refused(
        response: HttpResponse,
        issued: Issued,
    ) {
        step { if (!transitioning && issued.generation == generation && upgrade == null) refusal(response) }
        if (response.status == 401) confirm(issued)
    }

    /** The server said that the sign-in behind [issued] may be over. Only turning down a newer token proves it. */
    internal suspend fun confirm(issued: Issued): Unit =
        step {
            confirming++
            try {
                val fresh = afterRefusal(issued)
                val isOver =
                    try {
                        isRevoked(fresh.token)
                    } catch (failure: AuthFailure) {
                        if (failure.reason == Reason.UpgradeRequired) stopForUpgrade(failure)
                        throw failure
                    }
                if (isOver && !transitioning && fresh.generation == generation) {
                    if (deviceKeys != null) deviceRefusal = Any()
                    read()?.active?.let { forget(it, elsewhere = true) }
                }
            } finally {
                confirming--
            }
        }

    /** Reads again who is signed in and which organizations they can open. Fails like [send]. */
    public suspend fun refresh() {
        var refusal: Any? = null
        val account =
            step {
                refusal = deviceRefusal
                AccountKey(environment, (current?.me ?: saved ?: throw AuthFailure(Reason.SignedOut)).user.id)
            }
        val reply = send(HttpRequest("GET", "${apiPrefix}me", mapOf("Accept" to "application/json")), account)
        val me = WireJson.decodeFromString<MeResponse>(reply.body.decodeToString())
        step {
            val known = current
            if (transitioning || known == null || known.me.user.id != me.user.id) return@step
            known.me = me
            if (refusal === deviceRefusal) deviceRefusal = null
            mutableState.value = SignInState.SignedIn(me, checked = true)
            accounts.open(account, me)
        }
    }

    /** Signs this device out. It waits for the server's answer, but doesn't depend on one. */
    public suspend fun signOut(scope: SignOutScope): SignOutResult =
        transition {
            finishRenewal()
            val record = read()
            val unbound = record?.unbound
            val active = record?.active
            val kept = waiting
            val result =
                when {
                    kept != null -> signOutWaiting(kept, scope)

                    unbound != null -> signOutUnbound(unbound, scope)

                    active != null -> signOutActive(active, scope)

                    // The session had already ended, and with it the means to end any other.
                    else -> if (scope == SignOutScope.Current) SignOutResult.Revoked else SignOutResult.Refused
                }
            mutableState.value = SignInState.SignedOut()
            if (active == null) deviceKeys?.remove()
            result
        }

    /** Signs out on this device alone, for when the vault can never be opened again. */
    public suspend fun startOver(): Unit =
        transition {
            finishRenewal()
            vault.reset()
            leave()
            unboundAccess = null
            waiting = null
            mutableState.value = SignInState.SignedOut()
            try {
                eraseSignedOut()
            } finally {
                deviceKeys?.clearRetirement()
            }
        }

    /** Lets a renewal under way take its answer, because its credential works only once, but not try again. */
    private suspend fun finishRenewal() {
        hurrying = true
        pause?.cancel()
        try {
            renewal?.join()
        } finally {
            hurrying = false
        }
    }

    /** Leaves the account to its deletion. */
    private suspend fun signOutWaiting(
        kept: Waiting,
        scope: SignOutScope,
    ): SignOutResult {
        waiting = null
        val result = revoke(kept.reply.access, scope) ?: SignOutResult.Owed
        if (result == SignOutResult.Owed) change { it.copy(owed = it.owed + OwedSignOut(kept.session, scope)) }
        return result
    }

    private suspend fun signOutUnbound(
        unbound: SavedSession,
        scope: SignOutScope,
    ): SignOutResult {
        var session = unbound
        val result =
            unboundAccess?.let { revoke(it, scope) } ?: try {
                val reply = renewUnbound(unbound)
                session = unbound.copy(refresh = reply.refresh)
                change { it.copy(unbound = session) }
                revoke(reply.access, scope) ?: SignOutResult.Refused
            } catch (failure: AuthFailure) {
                failure.signOutResult(scope)
            }
        change {
            val owed = if (result == SignOutResult.Owed) it.owed + OwedSignOut(session, scope) else it.owed
            it.copy(unbound = null, owed = owed)
        }
        unboundAccess = null
        upgrade = null
        return result
    }

    private suspend fun signOutActive(
        active: BoundSession,
        scope: SignOutScope,
    ): SignOutResult {
        var bound = active
        val known = current?.takeIf { !needsRenewal && !it.isExpiring() }
        val result =
            known?.let { revoke(it.token, scope) } ?: try {
                val reply = wire.renew(active.session.refresh, attempts = 1)
                if (reply.isOf(active.session)) {
                    bound = active.copy(session = active.session.copy(refresh = reply.refresh))
                    orNull { change { it.copy(active = bound) } }
                    revoke(reply.access, scope) ?: SignOutResult.Refused
                } else {
                    revoke(reply.access, SignOutScope.Current)
                    SignOutResult.Refused
                }
            } catch (failure: AuthFailure) {
                failure.signOutResult(scope)
            }
        forget(bound, owed = scope.takeIf { result == SignOutResult.Owed })
        return result
    }

    /** What a renewal that failed means for the sign-out it was for. */
    private fun AuthFailure.signOutResult(scope: SignOutScope): SignOutResult =
        when (reason) {
            Reason.InvalidGrant -> if (scope == SignOutScope.Current) SignOutResult.Revoked else SignOutResult.Refused
            Reason.Refused, Reason.Binding -> SignOutResult.Refused
            else -> SignOutResult.Owed
        }

    /** Null when the server wants a newer token first. */
    private suspend fun revoke(
        access: Secret,
        scope: SignOutScope,
    ): SignOutResult? =
        try {
            wire.revoke(access, scope)
            SignOutResult.Revoked
        } catch (error: HttpException) {
            when {
                error.status == 401 -> null
                error.isTransient -> SignOutResult.Owed
                else -> SignOutResult.Refused
            }
        } catch (_: AuthFailure) {
            SignOutResult.Owed
        } catch (_: IOException) {
            SignOutResult.Owed
        }

    /**
     * Removes the sign-in and everything it saved. What can't be erased now is erased at the next launch, or before
     * the next sign-in.
     */
    private suspend fun forget(
        bound: BoundSession,
        owed: SignOutScope? = null,
        elsewhere: Boolean = false,
    ) {
        val wasTransitioning = transitioning
        transitioning = true
        try {
            try {
                change {
                    it.copy(
                        active = null,
                        attempt = null,
                        owed = if (owed == null) it.owed else it.owed + OwedSignOut(bound.session, owed),
                    )
                }
            } catch (failure: AuthFailure) {
                if (orNull { vault.write(null) } == null && deviceKeys != null) {
                    try {
                        vault.reset()
                    } catch (reset: AuthFailure) {
                        deviceKeys.retire(bound.session)
                        throw reset
                    }
                }
                throw failure
            } finally {
                leave()
                mutableState.value = SignInState.SignedOut(elsewhere)
                eraseSignedOut()
            }
        } finally {
            transitioning = wasTransitioning
        }
    }

    /** From here on, no answer to anything sent before changes this device. */
    private fun leave() {
        wake?.cancel()
        current = null
        deviceRefusal = null
        saved = null
        unsaved = null
        upgrade = null
        generation += 1
    }

    private suspend fun eraseSignedOut() {
        try {
            deviceKeys?.remove()
        } finally {
            accounts.eraseAll()
        }
    }

    private suspend fun sendEverywhereNow(people: Set<String>) {
        val tries =
            people.map { person ->
                while (true) sendingEverywhere[person]?.join() ?: break
                sendEverywhere(person)
            }
        if (tries.map { it.await() }.any { !it }) throw AuthFailure(Reason.Storage)
    }

    /** False when what is owed couldn't be read. */
    private fun sendEverywhere(person: String): Deferred<Boolean> {
        val send =
            lane.async {
                try {
                    sendOwed { it.endsEverySessionOf(person) }
                } finally {
                    sendingEverywhere -= person
                }
            }
        sendingEverywhere[person] = send
        return send
    }

    /** One that would end the sign-in on this device is left out: it only ever goes before that is checked. */
    private fun sendOwedLater() {
        val record = orNull { read() } ?: return
        val signedIn = record.active?.session?.subject ?: record.unbound?.subject
        // Someone still in the browser can be anyone, so those wait too.
        if (record.attempt?.isOver(clock.instant()) != false) {
            (record.owedEverywhere - setOfNotNull(signedIn) - sendingEverywhere.keys).forEach { sendEverywhere(it) }
        }
        if (sendingOthers == null && record.owed.any { it.scope == SignOutScope.Current }) {
            sendingOthers =
                lane.launch {
                    try {
                        sendOwed { it.scope == SignOutScope.Current }
                    } finally {
                        sendingOthers = null
                    }
                }
        }
    }

    internal suspend fun owedSent(): Unit =
        step {
            while (sendingEverywhere.isNotEmpty()) sendingEverywhere.values.toList().joinAll()
            sendingOthers?.join()
        }

    private suspend fun sendOwed(which: (OwedSignOut) -> Boolean): Boolean {
        val record =
            try {
                read()
            } catch (_: AuthFailure) {
                return false
            }
        for (item in record?.owed.orEmpty().filter(which)) sendOwed(item)
        return true
    }

    private suspend fun sendOwed(item: OwedSignOut) {
        var latest = item
        val settled =
            try {
                val reply = wire.renew(item.session.refresh, attempts = 1)
                if (reply.isOf(item.session)) {
                    val next = item.copy(session = item.session.copy(refresh = reply.refresh))
                    orNull {
                        change { it.copy(owed = it.owed.map { old -> if (old == item) next else old }) }
                        latest = next
                    }
                    revoke(reply.access, item.scope) != SignOutResult.Owed
                } else {
                    true
                }
            } catch (failure: AuthFailure) {
                failure.reason != Reason.Unavailable
            }
        if (settled) orNull { change { it.copy(owed = it.owed - latest) } }
    }

    private fun changeRefused(
        bound: BoundSession,
        refused: Boolean,
    ) = change { record ->
        val active = record.active
        if (active?.session?.sessionId ==
            bound.session.sessionId
        ) {
            record.copy(active = active.copy(refused = refused))
        } else {
            record
        }
    }

    /** Changes the record as it is now, without waiting in between, so what another step saved stays. */
    private fun change(edit: (AuthRecord) -> AuthRecord) {
        val next = edit(read() ?: AuthRecord())
        vault.write(next.takeUnless { it.isEmpty })
        unsaved = null
    }

    /** The record as the vault keeps it, except for a credential it couldn't keep. */
    private fun read(): AuthRecord? {
        val record = vault.read()
        val active = record?.active ?: return record
        val newest = unsaved?.takeIf { it.sessionId == active.session.sessionId } ?: return record
        return record.copy(active = active.copy(session = newest))
    }

    /** For a step that goes on when the vault fails, or a renewal nobody waits for. */
    private inline fun <T : Any> orNull(block: () -> T?): T? =
        try {
            block()
        } catch (_: AuthFailure) {
            null
        }

    private fun TokenReply.isOf(session: SavedSession): Boolean =
        try {
            claims(wire.config).let { it.subject == session.subject && it.sessionId == session.sessionId }
        } catch (_: AuthFailure) {
            false
        }

    private suspend fun <T> step(block: suspend () -> T): T = lane.async { block() }.await()

    private suspend fun signingIn(block: suspend () -> MeResponse): MeResponse {
        val keys = deviceKeys ?: return transition(block)
        val caller = currentCoroutineContext().job
        return step {
            val me = transitioning(block)
            val access = current
            if (access != null && caller.isActive) {
                enroll(access, AccountKey(environment, me.user.id), keys, caller)
            }
            me
        }
    }

    private suspend fun <T> transition(block: suspend () -> T): T = step { transitioning(block) }

    private suspend fun <T> transitioning(block: suspend () -> T): T {
        if (transitioning) throw AuthFailure(Reason.Busy)
        transitioning = true
        return try {
            block()
        } finally {
            transitioning = false
        }
    }

    private companion object {
        const val ATTEMPTS = 3

        /** A token is renewed this long before it ends. */
        const val EARLY_SECONDS = 60L
        const val MAX_WAKE_SECONDS = 366L * 24 * 60 * 60

        /** The server says the session or the account is over, so a new token wouldn't help. */
        val ENDED = setOf("session_revoked", "account_deleted")

        /** After these, a sign-in can't be used again. */
        val OVER = setOf(Reason.InvalidGrant, Reason.Binding, Reason.ClientDisabled)
    }
}
