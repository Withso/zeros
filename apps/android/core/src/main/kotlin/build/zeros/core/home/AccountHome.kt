package build.zeros.core.home

import build.zeros.core.CloudClient
import build.zeros.core.OrderedSaves
import build.zeros.core.Organization
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.StreamTransport
import build.zeros.core.auth.AccountKey
import build.zeros.core.auth.AuthFailure
import build.zeros.core.auth.AuthSession
import build.zeros.core.auth.HttpException
import build.zeros.core.auth.SignInState
import build.zeros.core.chat.KeptChats
import build.zeros.core.chat.SavedChats
import build.zeros.core.live.LiveConnection
import build.zeros.core.rooms.AccountEdits
import build.zeros.core.send.SavedSends
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.IOException
import java.time.Clock

/** Where a signed-in person is in the app. */
public sealed interface AccountPlace {
    public data object Opening : AccountPlace

    public data class Inside(
        val organization: Organization,
        val home: OrganizationHome,
    ) : AccountPlace

    /** A new account. Organizations are made on the Mac. */
    public data object NoOrganization : AccountPlace

    /** The access to the open organization ended. The next one waits until the person picks it. */
    public data class AccessEnded(
        val organizationName: String,
    ) : AccountPlace
}

/** What one signed-in account sees, from its sign-in to its end. Everything it keeps runs on the one thread of [scope]. */
public class AccountHome(
    private val account: AccountKey,
    api: String,
    private val session: AuthSession,
    private val streams: StreamTransport,
    private val accountPictures: AccountPictures,
    private val saved: SavedReads,
    savedChats: SavedChats,
    private val savedSends: SavedSends,
    /** Whether messages leave this phone. */
    private val sends: Boolean,
    isOnline: Flow<Boolean>,
    private val scope: CoroutineScope,
    private val clock: Clock = Clock.systemUTC(),
    targetsStop: Boolean = false,
) {
    /** Whose home it is. */
    public val accountId: String get() = account.accountId

    private val client = CloudClient(api, targetsStop) { session.send(it, account) }
    private val saves = OrderedSaves(account, saved, scope, clock)
    private val keptChats = KeptChats(account, savedChats, scope)
    private val edits = AccountEdits(client, scope)
    private val preferences = HomePreferences(account, saved, saves, scope)
    private val live = LiveConnection(session, account, api, streams)

    private val hasNetwork = isOnline.stateIn(scope, SharingStarted.Eagerly, true)

    private val mutablePlace = MutableStateFlow<AccountPlace>(AccountPlace.Opening)
    public val place: StateFlow<AccountPlace> = mutablePlace.asStateFlow()

    /** As the server last named them. */
    public val organizations: StateFlow<List<Organization>> =
        session.state
            .filterIsInstance<SignInState.SignedIn>()
            .map { it.me.organizations }
            .stateIn(scope, SharingStarted.Eagerly, emptyList())

    @OptIn(ExperimentalCoroutinesApi::class)
    public val connection: StateFlow<Connection> =
        combine(isOnline, live.isAway, live.updating) { online, away, updating -> online to (away || updating) }
            .distinctUntilChanged()
            .transformLatest { (isOnline, isAway) ->
                emit(if (isOnline) Connection.Live else Connection.Offline)
                if (isOnline && isAway) {
                    delay(Connection.PATIENCE)
                    emit(Connection.Reconnecting)
                }
            }.combine(live.updating) { state, updating ->
                if (state == Connection.Reconnecting && updating) Connection.Updating else state
            }.stateIn(scope, SharingStarted.Eagerly, Connection.Live)

    private class Active(
        val home: OrganizationHome,
        val scope: CoroutineScope,
    ) {
        var followed = emptyList<String>()
    }

    private var inside: Active? = null
    private var delivery: Active? = null
    private val deliveries = Mutex()

    private val active get() = listOfNotNull(inside, delivery).distinct()

    private fun follow() = live.follow(active.flatMap { it.followed }.distinct())

    init {
        scope.launch {
            val last = saved.read(account, SavedReadOwner.Account, ORGANIZATION)?.value
            session.state.filterIsInstance<SignInState.SignedIn>().collect { arrive(it.me.organizations, last) }
        }
        scope.launch { live.turns.collect { turns -> active.forEach { it.home.heard(turns) } } }
        // A server that is back may answer what it didn't before.
        scope.launch { connection.collect { if (it == Connection.Live) home?.catchUp() } }
        scope.launch {
            isOnline.distinctUntilChanged().collect { isOnline ->
                if (isOnline) live.retry()
            }
        }
    }

    private val home: OrganizationHome? get() = (place.value as? AccountPlace.Inside)?.home

    private fun arrive(
        organizations: List<Organization>,
        last: String?,
    ) {
        delivery?.let { serving ->
            if (organizations.none { it.id == serving.home.organizationId }) serving.scope.cancel()
        }
        when (val place = place.value) {
            is AccountPlace.Inside -> {
                val organization = organizations.find { it.id == place.organization.id }
                if (organization == null) {
                    leave()
                    mutablePlace.value = AccountPlace.AccessEnded(place.organization.name)
                } else {
                    mutablePlace.value = place.copy(organization = organization)
                }
            }

            is AccountPlace.AccessEnded -> {}

            AccountPlace.Opening, AccountPlace.NoOrganization -> {
                val next = organizations.find { it.id == last } ?: organizations.firstOrNull()
                if (next == null) mutablePlace.value = AccountPlace.NoOrganization else enter(next)
            }
        }
    }

    /** The person picked another organization. */
    public fun enter(organizationId: String) {
        scope.launch {
            val organization = organizations.value.find { it.id == organizationId } ?: return@launch
            if ((place.value as? AccountPlace.Inside)?.organization?.id == organizationId) return@launch
            val previous = home?.organizationId
            enter(organization)
            if (previous != null) scope.launch { savedSends.leaving(account, previous) }
            saves.save(SavedReadOwner.Account, ORGANIZATION, organizationId)
        }
    }

    private fun enter(organization: Organization) {
        leave()
        val next = delivery?.takeIf { it.home.organizationId == organization.id } ?: open(organization)
        inside = next
        mutablePlace.value = AccountPlace.Inside(organization, next.home)
        follow()
    }

    private fun open(organization: Organization): Active {
        val inside = CoroutineScope(scope.coroutineContext + SupervisorJob(scope.coroutineContext.job))
        val home =
            OrganizationHome(
                account = account,
                organizationId = organization.id,
                name = organization.name,
                slug = organization.slug,
                client = client,
                streams = streams,
                accountPictures = accountPictures,
                preferences = preferences,
                saved = saved,
                keptChats = keptChats,
                savedSends = savedSends,
                sends = sends,
                isOnline = hasNetwork,
                isLive =
                    combine(hasNetwork, live.isAway, live.updating) { online, away, updating ->
                        online && !away && !updating
                    }.distinctUntilChanged(),
                isCloudOff =
                    organizations.map { all ->
                        all.find { it.id == organization.id }?.workspaceCapabilities?.cloud == false
                    },
                saves = saves,
                edits = edits,
                scope = inside,
                clock = clock,
            )
        val opened = Active(home, inside)
        inside.launch {
            home.followed.collect {
                opened.followed = it
                follow()
            }
        }
        inside.launch { home.isRefused.collect { if (it) ask() } }
        return opened
    }

    private fun leave() {
        // A delivery can keep the old home alive beyond the switch.
        home?.rooms?.forgetTools()
        if (inside !== delivery) inside?.scope?.cancel()
        inside = null
        follow()
    }

    /** The worker borrows the open home or holds one more. Selecting it hands over the same senders. */
    public suspend fun deliver(
        organizationId: String,
        run: suspend (OrganizationHome) -> Unit,
    ) {
        withContext(scope.coroutineContext.minusKey(Job)) {
            deliveries.withLock {
                val organization = organizations.value.find { it.id == organizationId } ?: return@withLock
                val serving = inside?.takeIf { it.home.organizationId == organizationId } ?: open(organization)
                delivery = serving
                follow()
                val task = serving.scope.async { run(serving.home) }
                try {
                    task.await()
                } finally {
                    task.cancel()
                    delivery = null
                    if (serving !== inside) serving.scope.cancel()
                    follow()
                }
            }
        }
    }

    /** Reads what the person sees again. False when the server didn't answer. */
    public suspend fun refresh(): Boolean {
        val home = home ?: return checkAgain()
        if (isWaiting) scope.launch { ask() }
        return home.refresh()
    }

    /** Only the account can say what changes here next: an invitation, a seat to work with, or cloud workspaces. */
    private val isWaiting: Boolean
        get() =
            when (val place = place.value) {
                AccountPlace.NoOrganization -> true
                is AccountPlace.Inside -> with(place.organization) { isViewOnly || !workspaceCapabilities.cloud }
                is AccountPlace.AccessEnded -> organizations.value.isEmpty()
                AccountPlace.Opening -> false
            }

    /** Asks the server again who this account is and which organizations it has. False without an answer. */
    public suspend fun checkAgain(): Boolean = scope.async { ask() }.await()

    private suspend fun ask(): Boolean =
        try {
            session.refresh()
            true
        } catch (_: AuthFailure) {
            false
        } catch (_: HttpException) {
            false
        } catch (_: IOException) {
            false
        } catch (_: IllegalArgumentException) {
            false
        }

    private val listening = Mutex()

    /** The activity and background delivery take turns listening on the same account. */
    public suspend fun stayLive() {
        withContext(scope.coroutineContext.minusKey(Job)) {
            home?.catchUp()
            if (isWaiting) scope.launch { ask() }
            listening.withLock { live.run { notice -> active.forEach { it.home.notice(notice) } } }
        }
    }

    private companion object {
        const val ORGANIZATION = "organization"
    }
}
