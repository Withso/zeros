package build.zeros.android.share

import android.content.Context
import android.content.Intent
import android.os.Parcel
import build.zeros.composer.Composers
import build.zeros.composer.intake.ShareTargets
import build.zeros.composer.intake.shared
import build.zeros.composer.share.Sharing
import build.zeros.composer.share.address
import build.zeros.composer.share.chosenChat
import build.zeros.composer.share.shareTarget
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.SignInState
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.homeOf
import build.zeros.core.composer.lastChats
import build.zeros.core.home.AccountHome
import build.zeros.core.home.AccountPlace
import build.zeros.core.home.HomeContent
import build.zeros.core.home.OrganizationHome
import build.zeros.core.rooms.SessionRights
import build.zeros.home.create.NewSessions
import build.zeros.home.create.receiveSession
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.transform
import kotlinx.coroutines.withContext
import java.util.WeakHashMap
import kotlin.time.Duration.Companion.seconds
import build.zeros.core.auth.Channel as AppChannel

/**
 * What another app shares with this one, until it is in the field of a chat. It outlives the screen, which Android
 * builds again when the phone is turned, and it belongs to the main thread, which [scope] runs on.
 */
class ShareIn(
    context: Context,
    scope: CoroutineScope,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val channel: AppChannel,
    private val enabled: Boolean,
    private val account: () -> AccountHome?,
) {
    val sharing = Sharing(context, scope)
    private val window = ShareTargets(context)
    private val opened = Channel<WorkspaceAddress>(Channel.CONFLATED)
    private val mutableNamed = MutableStateFlow<ChatAddress?>(null)

    /** The person tapped on this chat already, and it is being looked up. */
    val named: StateFlow<ChatAddress?> = mutableNamed.asStateFlow()

    private var publishedBy: Pair<String, String>? = null
    private var last: Intent? = null
    private var overflow: SessionArrival? = null
    internal val arrival = MutableStateFlow<SessionArrival?>(null)
    private val queue = mutableListOf<SessionArrival>()
    internal val full = MutableStateFlow(false)
    private var acceptsSessions = true
    private var delivering: SessionArrival? = null
    private val seen = WeakHashMap<Intent, Unit>()

    /**
     * What waits for a chat, for the day after Android ended the app. It would start again with the intent of its first
     * start, and that can be another one. Null when nothing waits, or when it is more than Android keeps for an app.
     */
    val waiting: Intent?
        get() =
            (overflow?.save()?.putExtra(OVERFLOW, true) ?: last)?.takeIf {
                (sharing.look.value != null || named.value != null) && it.size <= MOST_KEPT
            }

    internal fun pending(): ArrayList<Intent> = queue.mapTo(arrayListOf()) { it.save() }

    private fun fits(request: SessionArrival): Boolean =
        request.save().size + queue.sumOf { it.save().size } <= MOST_KEPT

    internal fun restore(items: List<Intent>) {
        if (!enabled) return
        items.mapNotNull { SessionArrival.read(it, channel, restored = true) }.forEach {
            if (!enqueue(it)) it.received?.close()
        }
    }

    private fun enqueue(request: SessionArrival): Boolean {
        if (!acceptsSessions || !request.bind(account()) || queue.any { it.id == request.id } || !fits(request)) {
            return false
        }
        queue.add(request)
        arrival.value = queue.first()
        return true
    }

    private fun finish(request: SessionArrival) {
        queue.remove(request)
        full.value = false
        if (delivering === request) delivering = null
        arrival.value = queue.firstOrNull()
    }

    /** Workspaces to open, because the person picked one of their chats. */
    val visits: Flow<WorkspaceAddress> = opened.receiveAsFlow()

    /**
     * Android gives the same [intent] again when it rebuilds the screen, so this is only for a new one. One from the
     * list of the last apps isn't: the person only wants to see the app again.
     */
    fun take(intent: Intent) {
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0 || seen.put(intent, Unit) != null) return
        accept(intent)
    }

    /** Android ended the app before the person chose a chat for what this [intent] brought. */
    fun takeAgain(intent: Intent) {
        if (intent.action == Intent.ACTION_SEND_MULTIPLE && intent.getBooleanExtra(OVERFLOW, false)) {
            val request = SessionArrival.read(intent, channel, restored = true) ?: return
            if (!request.bind(account())) return
            close()
            last = intent
            overflow = request
            full.value = true
            sharing.take(request.received ?: return)
            return
        }
        accept(intent)
    }

    private fun accept(intent: Intent) {
        val request =
            if (enabled) {
                try {
                    SessionArrival.read(intent, channel, restored = false)
                } catch (_: RuntimeException) {
                    return
                }
            } else {
                null
            }
        if (request != null) {
            enqueue(request)
            return
        }
        val shared = shared(intent)
        val chat = if (shared == null) chosenChat(intent) else shared.address
        if (shared == null && chat == null) return
        close()
        last = intent
        if (shared != null) sharing.take(shared.received)
        mutableNamed.value = chat
    }

    internal fun chooseSession(home: AccountHome) {
        if (home !== account() || sharing.look.value == null || overflow?.bind(home) == false) return
        val intent = last ?: return
        // Never dismiss the chooser for a share that wouldn't survive Android ending this process.
        sharing.release { held ->
            val request = SessionArrival(intent, null, held)
            if (enqueue(request)) {
                last = null
                overflow = null
                full.value = false
                true
            } else {
                overflow = request
                full.value = true
                false
            }
        }
    }

    internal fun deliver(
        request: SessionArrival,
        home: AccountHome,
        sessions: NewSessions,
    ) {
        if (request !== arrival.value || delivering === request || home !== account()) return
        val inside = home.place.value as? AccountPlace.Inside ?: return
        if (!request.bind(home) || !inside.eligible) {
            request.received?.close()
            finish(request)
            return
        }
        delivering = request
        sessions.receiveSession(home, inside.home, request.id, request.link, request.received) {
            finish(request)
        }
    }

    /** Goes to the chat that is [named] already. If the person can't write in it, they choose another one. */
    suspend fun find(
        chat: ChatAddress,
        home: AccountHome,
        composers: Composers,
    ) {
        val organization = home.homeOf(chat)
        if (named.value != chat) return
        if (organization != null) give(chat, organization, composers)
        mutableNamed.value = null
    }

    /** The field of [chat] has everything from now on, and the chat opens. */
    fun give(
        chat: ChatAddress,
        home: OrganizationHome,
        composers: Composers,
    ) {
        val inside = account()?.place?.value as? AccountPlace.Inside ?: return
        if (inside.home !== home || !inside.eligible || chat.workspace.organizationId != home.organizationId) return
        val workspace = home.currentWorkspace(chat.workspace.workspaceId) ?: return
        if (workspace.address != chat.workspace || !SessionRights.of(workspace, home.viewerId).mayWrite) return
        val rooms = home.rooms.open(chat.workspace.workspaceId)
        if (rooms.state.value.open
                ?.none { it.id == chat.chatId && !it.isClosed } != false
        ) {
            return
        }
        sharing.give(chat, composers)
        overflow = null
        last = null
        rooms.arriveAt(chat.chatId) {
            if (account()?.place?.value == inside) opened.trySend(chat.workspace)
        }
        window.sent(chat.shareTarget("").chat)
    }

    fun close() {
        overflow = null
        full.value = false
        last = null
        mutableNamed.value = null
        sharing.close()
    }

    /**
     * Keeps the last chats of the person in Android's share window, until this is cancelled. After the sign-out Android
     * forgets their names.
     */
    suspend fun keepWindow(
        state: Flow<SignInState>,
        homes: Flow<AccountHome?>,
    ) {
        var active = false
        state.map { it.keepsChats }.distinctUntilChanged().collectLatest { keeps ->
            acceptsSessions = keeps != false
            when (keeps) {
                true -> {
                    active = true
                    homes.collectLatest { home -> home?.let { keepWindow(it) } }
                }

                false -> {
                    if (active) close()
                    active = false
                    publishedBy = null
                    queue.toList().forEach {
                        if (it !== delivering) it.received?.close()
                        finish(it)
                    }
                    withContext(io) { window.show(emptyList()) }
                }

                null -> {
                    return@collectLatest
                }
            }
        }
    }

    private suspend fun keepWindow(home: AccountHome) {
        home.place
            .onEach {
                if (overflow?.bind(home) == false) close()
                queue.toList().filter { !it.bind(home) }.forEach { request ->
                    if (request !== delivering) request.received?.close()
                    finish(request)
                }
            }.collectLatest { place ->
                if (place == AccountPlace.Opening) return@collectLatest
                if (place !is AccountPlace.Inside || !place.eligible) {
                    withContext(io) { window.show(emptyList()) }
                    return@collectLatest
                }
                val owner = home.accountId to place.organization.id
                if (publishedBy != null && publishedBy != owner) {
                    withContext(io) { window.show(emptyList()) }
                }
                publishedBy = owner
                val allowed =
                    place.home.state
                        .map { state ->
                            if (state.content == HomeContent.Loading || state.content == HomeContent.Unavailable) {
                                return@map null
                            }
                            state.rows.mapNotNullTo(mutableSetOf()) {
                                val workspace = it.workspace
                                workspace.address?.takeIf { SessionRights.of(workspace, place.home.viewerId).mayWrite }
                            }
                        }.filterNotNull()
                        .distinctUntilChanged()
                // Slow down changes of order, never a loss of access.
                val recent =
                    place.home.lastChats(byWorkspace = enabled).filterNotNull().conflate().transform {
                        emit(it)
                        delay(PAUSE)
                    }
                combine(recent, allowed) { chats, writable ->
                    chats.filter { it.address.workspace in writable } to writable
                }.distinctUntilChanged().conflate().collect { (chats, writable) ->
                    withContext(io) {
                        window.show(chats.map { it.address.shareTarget(it.name) }, enabled, writable)
                    }
                }
            }
    }

    private companion object {
        /** In bytes. An app that leaves about a megabyte crashes. */
        const val MOST_KEPT = 200_000
        const val OVERFLOW = "shareDidNotFit"

        /** An agent at work changes the order all the time. */
        val PAUSE = 5.seconds
    }
}

private val Intent.size: Int
    get() =
        Parcel.obtain().let {
            writeToParcel(it, 0)
            it.dataSize().also { _ -> it.recycle() }
        }

/** Null while nobody knows whether someone is signed in. */
private val SignInState.keepsChats: Boolean?
    get() =
        when (this) {
            is SignInState.SignedIn -> true
            is SignInState.SignedOut, is SignInState.DeletionScheduled, is SignInState.Closed -> false
            SignInState.Starting -> null
        }

internal val AccountPlace.Inside.eligible: Boolean
    get() = !organization.isViewOnly && organization.workspaceCapabilities.cloud
