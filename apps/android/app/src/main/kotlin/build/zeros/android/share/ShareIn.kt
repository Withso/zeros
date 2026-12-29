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
import build.zeros.core.home.OrganizationHome
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.withContext
import kotlin.time.Duration.Companion.seconds

/**
 * What another app shares with this one, until it is in the field of a chat. It outlives the screen, which Android
 * builds again when the phone is turned, and it belongs to the main thread, which [scope] runs on.
 */
class ShareIn(
    context: Context,
    scope: CoroutineScope,
    private val io: CoroutineDispatcher = Dispatchers.IO,
) {
    val sharing = Sharing(context, scope)
    private val window = ShareTargets(context)
    private val opened = Channel<WorkspaceAddress>(Channel.CONFLATED)
    private val mutableNamed = MutableStateFlow<ChatAddress?>(null)

    /** The person tapped on this chat already, and it is being looked up. */
    val named: StateFlow<ChatAddress?> = mutableNamed.asStateFlow()

    private var last: Intent? = null

    /**
     * What waits for a chat, for the day after Android ended the app. It would start again with the intent of its first
     * start, and that can be another one. Null when nothing waits, or when it is more than Android keeps for an app.
     */
    val waiting: Intent?
        get() = last?.takeIf { (sharing.look.value != null || named.value != null) && it.size <= MOST_KEPT }

    /** Workspaces to open, because the person picked one of their chats. */
    val visits: Flow<WorkspaceAddress> = opened.receiveAsFlow()

    /**
     * Android gives the same [intent] again when it rebuilds the screen, so this is only for a new one. One from the
     * list of the last apps isn't: the person only wants to see the app again.
     */
    fun take(intent: Intent) {
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) takeAgain(intent)
    }

    /** Android ended the app before the person chose a chat for what this [intent] brought. */
    fun takeAgain(intent: Intent) {
        val shared = shared(intent)
        val chat = if (shared == null) chosenChat(intent) else shared.address
        if (shared == null && chat == null) return
        last = intent
        if (shared != null) sharing.take(shared.received)
        mutableNamed.value = chat
    }

    /** Goes to the chat that is [named] already. If the person can't write in it, they choose another one. */
    suspend fun find(
        chat: ChatAddress,
        home: AccountHome,
        composers: Composers,
    ) {
        val organization = home.homeOf(chat)
        if (organization != null) give(chat, organization, composers)
        mutableNamed.value = null
    }

    /** The field of [chat] has everything from now on, and the chat opens. */
    fun give(
        chat: ChatAddress,
        home: OrganizationHome,
        composers: Composers,
    ) {
        sharing.give(chat, composers)
        home.rooms.open(chat.workspace.workspaceId).arriveAt(chat.chatId) {
            opened.trySend(chat.workspace)
        }
        window.sent(chat.shareTarget("").chat)
    }

    fun close() {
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
        state.map { it.keepsChats }.distinctUntilChanged().collectLatest { keeps ->
            when (keeps) {
                true -> homes.collectLatest { home -> home?.let { keepWindow(it) } }
                false -> withContext(io) { window.show(emptyList()) }
                null -> Unit
            }
        }
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    private suspend fun keepWindow(home: AccountHome) {
        home.place
            .flatMapLatest { place ->
                when (place) {
                    is AccountPlace.Inside -> place.home.lastChats()

                    // The names go with the access.
                    is AccountPlace.AccessEnded, AccountPlace.NoOrganization -> flowOf(emptyList())

                    AccountPlace.Opening -> emptyFlow()
                }
            }
            // Nothing is known at the start, and then the ones of the last time stay.
            .filterNotNull()
            .distinctUntilChanged()
            .conflate()
            .collect { chats ->
                withContext(io) { window.show(chats.map { it.address.shareTarget(it.name) }) }
                delay(PAUSE)
            }
    }

    private companion object {
        /** In bytes. An app that leaves about a megabyte crashes. */
        const val MOST_KEPT = 200_000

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
            is SignInState.SignedOut, is SignInState.DeletionScheduled -> false
            SignInState.Starting, is SignInState.Closed -> null
        }
