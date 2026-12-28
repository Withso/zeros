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

    private var inside: CoroutineScope? = null

    init {
        scope.launch {
            val last = saved.read(account, SavedReadOwner.Account, ORGANIZATION)?.value
            session.state.filterIsInstance<SignInState.SignedIn>().collect { arrive(it.me.organizations, last) }
        }
        scope.launch { live.turns.collect { home?.heard(it) } }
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
            enter(organization)
            saves.save(SavedReadOwner.Account, ORGANIZATION, organizationId)
        }
    }

    private fun enter(organization: Organization) {
        leave()
        val inside = CoroutineScope(scope.coroutineContext + SupervisorJob(scope.coroutineContext.job))
        this.inside = inside
        val home =
            OrganizationHome(
                account = account,
                organizationId = organization.id,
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
        inside.launch { home.followed.collect(live::follow) }
        inside.launch { home.isRefused.collect { if (it) ask() } }
        mutablePlace.value = AccountPlace.Inside(organization, home)
    }

    private fun leave() {
        inside?.cancel()
        inside = null
        live.follow(emptyList())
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

    /** Keeps Home up to date until it is cancelled. The app calls it while it is on screen. */
    public suspend fun stayLive() {
        withContext(scope.coroutineContext.minusKey(Job)) {
            home?.catchUp()
            if (isWaiting) scope.launch { ask() }
            live.run { home?.notice(it) }
        }
    }

    private companion object {
        const val ORGANIZATION = "organization"
    }
}
