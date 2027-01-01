package build.zeros.core.rooms

import build.zeros.core.AgentId
import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.OrderedSaves
import build.zeros.core.SavedReadChange
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.ChatList
import build.zeros.core.chat.ChatSummary
import build.zeros.core.chat.Transcript
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.AgentOptions
import build.zeros.core.composer.WorkspaceTools
import build.zeros.core.live.LiveNotice
import build.zeros.core.live.LiveState
import build.zeros.core.send.Cleared
import build.zeros.core.send.PermissionMode
import build.zeros.core.send.PromptSpeed
import build.zeros.core.send.SendOptions
import build.zeros.core.transcripts.isHandoffPreview
import build.zeros.core.transcripts.withoutHandoff
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonPrimitive
import java.time.Clock
import java.time.Instant
import java.util.UUID
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

/**
 * The sessions of one workspace, as far as this phone knows them, and which one is on screen. It keeps one state for
 * whoever shows it, so everything here runs on one thread, the one of [scope]. Each function can be called from any.
 */
public class WorkspaceRooms internal constructor(
    private val account: AccountKey,
    public val address: WorkspaceAddress,
    private val client: CloudClient,
    private val saved: SavedReads,
    private val viewerId: String,
    /** As it is now. Null while it isn't known. */
    private val workspace: Flow<Workspace?>,
    /** What the agents are at, by session. One that is missing is idle, or not heard of. */
    private val agents: Flow<Map<String, LiveState>>,
    private val unread: RoomUnread,
    private val waiting: WaitingMessages,
    private val edits: RoomEdits,
    /** Its own, because [end] ends it. */
    private val scope: CoroutineScope,
    private val clock: Clock = Clock.systemUTC(),
    private val newId: () -> String = { UUID.randomUUID().toString() },
) {
    private val owner = SavedReadOwner.Workspace(address)
    private val saves = OrderedSaves(account, saved, scope, clock)
    private var saving: Job? = null

    /** Null while neither the server nor a copy said anything. */
    private var chats: Map<String, ChatSummary>? = null
    private var readAt: Instant? = null
    private var isFresh = false
    private var failure: CloudFailure? = null

    private val drafts = mutableMapOf<String, RoomDraft>()

    /** New ones that were left without words. Those can still come back, when the phone couldn't send them. */
    private val left = mutableMapOf<String, RoomDraft>()

    /** Where words wait. They are saved apart from the sessions. Null while nobody said it. */
    private var unsent: Set<String>? = null

    /** New ones of an earlier start of the app, until it is known whether their words are still here. */
    private val doubtful = mutableSetOf<String>()

    /** Sessions that were deleted, so words in one of them don't make it a new one. */
    private val vanished = MutableStateFlow(emptySet<String>())
    public val deleted: StateFlow<Set<String>> = vanished.asStateFlow()
    private val mutableDropped = MutableStateFlow(emptySet<String>())

    /** New ones that were closed and can't be brought back any more, so their words can go. */
    public val dropped: StateFlow<Set<String>> = mutableDropped.asStateFlow()

    /** The server took their first message, but no list has them yet. */
    private val sent = mutableMapOf<String, ChatSummary>()

    /** Sessions the server spoke of, although its list doesn't have them. */
    private val unlisted = mutableSetOf<String>()

    /** Closed sessions that are being opened again. On this phone they are open already. */
    private val openings = mutableMapOf<String, Deferred<CloudFailure?>>()
    private val lines =
        RoomLines(client, address, scope, { currentId }, ::lineChanged) { id ->
            if (single(id)?.isClosed == false) unread.finished(address.workspaceId, id)
        }
    private val names = RoomNames(client)

    private val restoring = Job(scope.coroutineContext[Job])
    private val isRestored: Boolean get() = restoring.isCompleted
    private var isOver = false
    private var isShown = false

    /** What [currentId] names was picked before the workspace was on screen. */
    private var isPicked = false
    private var currentId: String? = null
    private var returning: Room? = null
    private var replacedChat: String? = null

    /** The one that was on screen last is at the end. */
    private val seen = linkedSetOf<String>()
    private val live = MutableStateFlow<Map<String, LiveState>>(emptyMap())

    /** Null while nothing is known of the workspace. */
    private var rights: RoomRights? = null

    private var question: String? = null

    /** What [RoomsState.unsent] says. */
    private var atStake = 0
    private var refusal: RoomRefusal? = null
    private var justClosed: Closing? = null

    /** Sessions this phone heard of before a list had them. */
    private val unheard = mutableSetOf<String>()

    /** The one that was on screen when the app was closed. */
    private var lastId: String? = null

    public val tools: WorkspaceTools = WorkspaceTools(client, address, ::toolChats)

    internal fun toolChats(): List<String> {
        val saved =
            chats
                .orEmpty()
                .values
                .filter { it.kind != "terminal" }
                .mapTo(linkedSetOf()) { it.id }
        saved += sent.keys
        saved -= deleted.value
        return (seen.toList().asReversed() + listOfNotNull(lastId) + saved).distinct().filter { it in saved }
    }

    private val reading = RoomReading(scope, { isShown }, ::publish, ::read)

    /** A session that was closed just now, and the one that is shown instead. */
    private class Closing(
        val room: ClosedRoom,
        val wasCurrent: Boolean,
        val nextId: String?,
        val isNextNew: Boolean,
        /** Of one that the server doesn't know. */
        val draft: RoomDraft?,
    ) {
        /** Whether messages waited in one that the server knows, and now need the person. */
        var paused: Deferred<Boolean>? = null
    }

    private val mutableState = MutableStateFlow(RoomsState())
    public val state: StateFlow<RoomsState> = mutableState.asStateFlow()

    init {
        scope.launch { edits.tell(::publish) }
        scope.launch {
            live.value = agents.first()
            rights = rightsIn(workspace.first())
            unread.restored()
            restore()
            restoring.complete()
            matchUnsent()
            publish()
            launch { agents.collect(::hear) }
            launch { unread.rooms.collect { publish() } }
            workspace.collect {
                rights = rightsIn(it)
                publish()
            }
        }
    }

    // What is on screen.

    /** The workspace is on screen, for the first time or again. What changed in between came without a notice. */
    public fun appear() {
        scope.launch {
            isShown = true
            currentId?.let { unread.show(address.workspaceId, it) }
            publish()
            reading.soon(after = Duration.ZERO)
        }
    }

    /**
     * The person comes from elsewhere in the app, and [appear] follows. As at the first time, a session that needs them
     * or that finished comes before the one they saw last, but never before one they picked on their way here.
     */
    public fun arrive() {
        scope.launch {
            tools.arrive()
            val wasPicked = isPicked
            isPicked = false
            if (wasPicked || currentId == null) return@launch
            val state = state.value
            val urgent = urgent(state.open.orEmpty()) ?: return@launch
            if (state.current?.state != urgent.state) present(urgent.id)
        }
    }

    public fun leave() {
        scope.launch {
            isShown = false
            replacedChat = null
            // Nobody sees any more that it can be undone.
            closed(null)
            unread.show(address.workspaceId, null)
            publish()
        }
    }

    /** Puts a session on screen. One that no list has yet is asked for, and one that doesn't exist is left again. */
    public fun show(id: String) {
        scope.launch { pick(id) }
    }

    /** A shortcut counts as an explicit choice even when it opens the workspace already on screen. */
    public fun arriveAt(
        id: String,
        onSelected: () -> Unit,
    ) {
        scope.launch {
            pick(id)
            isPicked = true
            onSelected()
        }
    }

    private fun pick(id: String) {
        isPicked = !isShown
        present(id)
        if (chats != null) askForMissing()
    }

    /** Going back never waits for a list. A known room always wins over the saved one. */
    public fun returnTo(bookmark: String) {
        val previous = WireJson.decodeFromString<ReturnRoom>(bookmark).room()
        scope.launch {
            if (hasEnded || previous.id in vanished.value || previous.id in dropped.value) return@launch
            returning = previous
            pick(previous.id)
        }
    }

    /** A shared read may outlive the tap. Select only if the caller is still waiting. */
    public suspend fun visit(id: String): Boolean {
        val caller = currentCoroutineContext()
        return awaited {
            restoring.join()
            if (state.value.room(id) == null && !state.value.isGone) reading.fromNow()
            if (isOver || state.value.isGone || state.value.room(id) == null) return@awaited false
            caller.ensureActive()
            pick(id)
            true
        }
    }

    private fun askForMissing() {
        val id = currentId?.takeIf { isMissing(it) } ?: return
        unheard += id
        reading.soon()
    }

    private fun isMissing(id: String): Boolean = chats?.containsKey(id) == false && id !in sent && id !in drafts

    /** Puts a new, empty session on screen. The server hears of it with its first message. */
    public fun start(id: String = newId()): String {
        scope.launch { if (canStart || !isRestored) begin(id) }
        return id
    }

    private fun begin(id: String) {
        drafts[id] = RoomDraft(clock.millis(), hasWords = id in unsent.orEmpty(), createdHere = true)
        present(id)
    }

    /** A later selection wins even when the transfer to disk is still in progress. */
    public fun recovered(
        source: String,
        destination: String,
    ) {
        scope.launch {
            restoring.join()
            drafts[destination] = RoomDraft(clock.millis(), hasWords = true)
            if (source == replacedChat && canStart) present(destination) else publish()
            saveSoon()
        }
    }

    private fun present(id: String) {
        replacedChat = null
        val last = currentId
        currentId = id
        seen -= id
        seen += id
        if (last != null && last != id && drafts[last]?.hasWords == false) leaveDraft(last)
        if (isShown) unread.show(address.workspaceId, id)
        publish()
        saveSoon()
    }

    private fun isOnServer(id: String): Boolean = id in sent || chats?.containsKey(id) == true

    private fun newDraft(): String = newId().also { drafts[it] = RoomDraft(clock.millis(), createdHere = true) }

    private fun leaveDraft(id: String) {
        drafts[id]?.let { left[id] = it }
        forgetDraft(id)
    }

    private fun forgetDraft(id: String) {
        drafts -= id
        if (isOnServer(id)) return
        seen -= id
        if (currentId == id) currentId = null
    }

    /**
     * All sessions in whose field words wait, or are on their way to the server. A new one that has none is gone once
     * another one is shown.
     */
    public fun keep(unsent: Set<String>) {
        scope.launch {
            this@WorkspaceRooms.unsent = unsent
            if (!isRestored || !matchUnsent()) return@launch
            publish()
            // The words are saved at once too.
            saving?.cancel()
            save()
        }
    }

    /** False when nothing had to change. */
    private fun matchUnsent(): Boolean {
        val unsent = unsent ?: return false
        val before = drafts.toMap()
        for ((id, draft) in before) {
            val hasWords = id in unsent
            when {
                hasWords == draft.hasWords -> Unit
                hasWords || (id == currentId && id !in doubtful) -> drafts[id] = draft.copy(hasWords = hasWords)
                else -> leaveDraft(id)
            }
        }
        for (id in unsent) left.remove(id)?.let { drafts[id] = it.copy(hasWords = true) }
        doubtful.clear()
        if (isFresh) unsent.filter(::isLost).forEach { drafts[it] = RoomDraft(clock.millis(), hasWords = true) }
        return drafts != before
    }

    /** A new one that has words, although the app ended before it was saved. */
    private fun isLost(id: String): Boolean =
        isMissing(id) && id !in vanished.value && id !in dropped.value && id != justClosed?.room?.id

    // What the server says.

    internal suspend fun stillOpen(id: String): Boolean =
        awaited {
            restoring.join()
            // A new ID belongs only to this phone until its first receipt, even while the list is late.
            if (drafts[id]?.createdHere == true && !isOnServer(id) && id !in vanished.value) return@awaited true
            val read = reading.fromNow()
            failure?.let { throw it }
            read && !needsOpening(id) && id !in vanished.value
        }

    /** Reads the list once more. False when that failed. */
    public suspend fun refresh(): Boolean = awaited { reading.fromNow() }

    /** False also when the access to the workspace ends before there is an answer. */
    private suspend fun awaited(work: suspend () -> Boolean): Boolean =
        try {
            scope.async { work() }.await()
        } catch (_: CancellationException) {
            currentCoroutineContext().ensureActive()
            false
        }

    /** The access to the workspace ended. An answer that is still on its way changes nothing any more. */
    internal fun end() {
        tools.forget()
        isOver = true
        scope.cancel()
        unread.show(address.workspaceId, null)
        mutableState.value = RoomsState(failure = CloudFailure(CloudFailure.Reason.Refused, NOT_FOUND))
    }

    /** What the live connection said. Anything that isn't about this workspace is ignored. */
    public fun heard(notice: LiveNotice) {
        scope.launch {
            when (notice) {
                is LiveNotice.Everything -> reading.soon()
                is LiveNotice.ChatsChanged -> if (notice.workspaceId.isThis) moved(notice.revisions)
                is LiveNotice.WorkspaceChanged, is LiveNotice.WorkspaceRemoved -> Unit
            }
        }
    }

    private val String.isThis: Boolean get() = equals(address.workspaceId, ignoreCase = true)

    private fun moved(revisions: Map<String, Long>?) {
        if (revisions == null) return reading.soon()
        lines.moved(revisions)
        hearOf(revisions.keys)
        // Another device may have named it. Nothing says so.
        if (revisions.keys.any(::isUnnamed)) reading.calmly()
        publish()
    }

    private fun isUnnamed(id: String): Boolean = (sent[id] ?: chats?.get(id))?.let { titleOf(it) == null } == true

    private fun hear(next: Map<String, LiveState>) {
        val ended = live.value.keys - next.keys
        live.value = next
        hearOf(next.keys)
        if (ended.isNotEmpty()) reading.calmly()
        publish()
    }

    private fun hearOf(ids: Set<String>) {
        val known = chats ?: return
        if (ids.any { it !in known && it !in sent && it !in unlisted }) {
            unheard += ids
            reading.soon()
        }
    }

    private suspend fun read(): Boolean {
        val request = edits.nextRequest()
        val asked = unheard.toSet()
        try {
            val list = client.chats(address)
            failure = null
            take(list, request, asked)
        } catch (failed: CloudFailure) {
            val isUnreachable = failed.reason == CloudFailure.Reason.Unreachable
            if (isUnreachable && hasEnded) return false
            failure = failed
            if (hasEnded) forgetAll()
            return !isUnreachable
        }
        return true
    }

    private val hasEnded: Boolean get() = failure?.isEnd == true

    private fun take(
        list: ChatList,
        request: Int,
        asked: Set<String>,
    ) {
        val deleted = list.deleted.toSet()
        val next = list.chats.filter { it.id !in deleted && it.id !in vanished.value }.associateBy { it.id }
        val gone = deleted + chats.orEmpty().keys - next.keys - sent.keys + sent.keys.filter { it in deleted }
        recordDeletions(gone)
        for ((id, chat) in next) {
            if (chat.archived == true && chats?.get(id)?.archived != true) {
                waiting.withdrawSend(ChatAddress(address, id))
            }
        }
        returning = null
        chats = next
        readAt = clock.instant()
        isFresh = true
        sent -= next.keys + deleted
        drafts -= deleted
        left -= next.keys + deleted
        unheard -= asked
        unlisted += asked - next.keys
        unlisted -= next.keys
        edits.listed(request)
        lines.forget(gone)
        lines.announce(list.chats.mapNotNull { chat -> chat.size?.let { chat.id to it } }.toMap())
        for (id in deleted) unread.forget(address.workspaceId, id)
        seen -= gone
        if (justClosed?.room?.id in gone) closed(null)
        if (currentId in gone || currentId?.let { it in asked && isMissing(it) } == true) currentId = null
        val arrived = dropped.value.intersect(next.keys)
        mutableDropped.value -= arrived
        arrived.forEach(::closeThere)
        matchUnsent()
        askForMissing()
        saveSoon()
    }

    private fun recordDeletions(gone: Set<String>) {
        if (gone.isEmpty()) return
        if (isShown && currentId in gone) replacedChat = currentId
        for (id in gone) {
            if (id in vanished.value) continue
            val chat = ChatAddress(address, id)
            waiting.withdrawSend(chat)
            waiting.deleted(chat)
        }
        vanished.value += gone
    }

    /** A prompt can learn of a deletion before the list does. */
    public suspend fun refusedAsDeleted(id: String) {
        awaited {
            restoring.join()
            if (id in vanished.value) return@awaited true
            recordDeletions(setOf(id))
            chats = chats?.minus(id)
            sent -= id
            drafts -= id
            left -= id
            seen -= id
            if (currentId == id) currentId = null
            publish()
            saveSoon()
            true
        }
    }

    /** The access to the workspace ended, so its sessions go from this phone too. */
    private fun forgetAll() {
        tools.forget()
        returning = null
        chats = null
        readAt = null
        isFresh = false
        drafts.clear()
        left.clear()
        sent.clear()
        seen.clear()
        currentId = null
        question = null
        closed(null)
        saving?.cancel()
        saves.save(owner, RoomCopy.NAME, null)
    }

    // The lines.

    /** Keeps the line of a session current until it is cancelled. For a row that is on screen. */
    public suspend fun follow(id: String) {
        val following = scope.launch { lines.follow(id) }
        try {
            following.join()
        } finally {
            following.cancel()
        }
    }

    /** The messages of an opened session are here already, so its line takes no request. */
    public fun know(
        id: String,
        transcript: Transcript,
    ) {
        scope.launch { lines.know(id, transcript) }
    }

    private fun lineChanged() {
        publish()
        saveSoon()
    }

    // What the person does.

    /**
     * The server took a message. The first one of a new session makes it a real one and gives it its name, because no
     * server does that.
     */
    public fun accepted(
        chatId: String,
        messageId: String,
        words: String,
        options: SendOptions? = null,
    ) {
        scope.launch {
            // Else the copy brings the draft back.
            restoring.join()
            if (chatId in vanished.value) return@launch
            val draft = drafts.remove(chatId) ?: left.remove(chatId) ?: hidden?.takeIf { it.room.id == chatId }?.draft
            val wasDropped = chatId in dropped.value
            mutableDropped.value -= chatId
            val known = chats?.get(chatId)
            val isFirst = draft != null || (chatId !in sent && known?.isUntouched != false)
            if (known == null && chatId !in sent) {
                val now = clock.millis()
                sent[chatId] =
                    ChatSummary(
                        chatId,
                        title = "",
                        size = null,
                        createdAt = now,
                        updatedAt = now,
                        agentId = options?.agent?.wireName,
                        model = options?.model,
                        effort = options?.effort,
                        speed = options?.speed?.name?.lowercase(),
                        permissionMode =
                            if (options?.permissionMode ==
                                PermissionMode.Plan
                            ) {
                                AgentChoice.PLAN
                            } else {
                                AgentChoice.FULL
                            },
                    )
            }
            lines.said(chatId, words, clock.instant())
            if (wasDropped) closeThere(chatId)
            publish()
            saveSoon()
            reading.soon()
            if (draft?.title != null) {
                change(RoomEdit.Rename, chatId, edits.rename(chatId, draft.title, isPatient = true))
            } else if (isFirst && canEdit) {
                name(chatId, messageId, words)
            }
        }
    }

    private val ChatSummary.isUntouched: Boolean get() = titleOf(this) == null && (size?.messageCount ?: 0) == 0

    private suspend fun name(
        id: String,
        messageId: String,
        words: String,
    ) {
        val name = names.name(id, messageId, words) ?: return
        // Older servers reject the extra field. Read the list again before using their ordinary edit.
        for (guarded in listOf(true, false)) {
            try {
                patiently { if (!reading.fromNow()) throw CloudFailure(CloudFailure.Reason.Unreachable) }
            } catch (_: CloudFailure) {
                return
            }
            val chat = chats?.get(id) ?: sent[id] ?: return
            if (!canEdit || titleOf(chat) != null) return
            val failure = edits.rename(id, name, isPatient = true, onlyIfUntitled = guarded) ?: return
            if (failure.status != 400 || failure.code != "invalid_request") return
        }
    }

    /** Nothing happens for a name that is empty, too long or the one it has. */
    public fun rename(
        id: String,
        name: String,
    ) {
        val title = name.map { if (it.isISOControl()) ' ' else it }.joinToString("").trim()
        if (title.length !in 1..MAX_TITLE) return
        scope.launch {
            val room = state.value.room(id)
            if (!canEdit || title == room?.title) return@launch
            // The server can have a session before this phone hears that it took the first message.
            val draft = drafts[id]?.takeIf { room?.isNew == true }
            if (draft == null) {
                change(RoomEdit.Rename, id, edits.rename(id, title))
            } else {
                drafts[id] = draft.copy(title = title)
                publish()
                saveSoon()
            }
        }
    }

    /**
     * Closes it at once. Where that would end the work of its agent, or delete messages that only this phone has, the
     * state has a question first.
     */
    public fun close(id: String) {
        val chat = ChatAddress(address, id)
        val uploading = waiting.withdrawSend(chat)
        scope.launch {
            val waits = if (openRoom(id)?.isNew == true) waiting.count(chat) + (if (uploading) 1 else 0) else 0
            // One that waited can have arrived by now.
            val room = openRoom(id) ?: return@launch
            if (room.isNew && waits == 0) {
                drop(room)
            } else if (room.isNew || (canEdit && room.isAtWork)) {
                ask(id, if (room.isNew) waits else 0)
                publish()
            } else if (canEdit) {
                close(room, stopsAgent = false)
            }
        }
    }

    /** The answer to [RoomsState.question]. */
    public fun answer(closes: Boolean) {
        scope.launch {
            val room = state.value.question
            question = null
            publish()
            when {
                !closes || room == null -> Unit
                room.isNew -> drop(room, hasMessages = true)
                canEdit -> close(room, stopsAgent = true)
            }
        }
    }

    private fun openRoom(id: String): Room? = state.value.room(id)?.takeUnless { it.isClosed }

    private fun ask(
        id: String,
        unsent: Int = 0,
    ) {
        question = id
        atStake = unsent
    }

    /** The server never heard of it. Without words in it there is nothing to tell, and nothing to bring back. */
    private suspend fun drop(
        room: Room,
        hasMessages: Boolean = false,
    ) {
        val draft = drafts[room.id]?.let { if (hasMessages) it.copy(hasWords = true) else it }
        if (draft?.hasWords == true && !waiting.hold(ChatAddress(address, room.id), true)) {
            refuse(RoomEdit.Close, room.id, CloudFailure(CloudFailure.Reason.Refused))
            publish()
            return
        }
        val closing = closing(room, draft)
        forgetDraft(room.id)
        if (draft?.hasWords == true) closed(closing)
        showAfter(closing)
    }

    /** Its first message was on its way when it was closed, and arrived. An agent has begun to work on that. */
    private fun closeThere(id: String) {
        if (!canEdit) return
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            change(RoomEdit.Close, id, edits.close(id, stopsAgent = true) { untilIdle(id) })
        }
    }

    /** A new one that can still be brought back. It isn't shown either when its first message arrives meanwhile. */
    private val hidden: Closing? get() = justClosed?.takeIf { it.draft != null }

    private fun close(
        room: Room,
        stopsAgent: Boolean,
    ) {
        val closing = closing(room)
        unread.forget(address.workspaceId, room.id)
        // Else it would open the session again.
        val paused =
            scope.async(start = CoroutineStart.UNDISPATCHED) { waiting.pause(ChatAddress(address, room.id)) }
        // As after a Stop: the person ended the work, so what waits needs them also if the session stays open.
        if (!stopsAgent) closing.paused = paused
        closed(closing)
        scope.launch {
            val failed = edits.close(room.id, stopsAgent) { untilIdle(room.id) }
            if (failed != null) isStillOpen(closing, failed, wasStopped = stopsAgent)
            saveSoon()
        }
        showAfter(closing)
    }

    private fun isStillOpen(
        closing: Closing,
        failed: CloudFailure,
        wasStopped: Boolean,
    ) {
        val id = closing.room.id
        if (justClosed === closing) justClosed = null
        goOn(closing)
        // Who writes in the new one already stays there.
        val isWaiting = !closing.isNextNew || drafts[closing.nextId]?.hasWords == false
        if (closing.wasCurrent && currentId == closing.nextId && isWaiting) present(id)
        // The server knows of a turn that this phone hasn't heard of.
        if (failed.code == RoomEdits.BUSY && !wasStopped) ask(id) else refuse(RoomEdit.Close, id, failed)
        publish()
    }

    private fun goOn(closing: Closing) {
        val paused = closing.paused ?: return
        closing.paused = null
        scope.launch { if (paused.await()) waiting.resume(ChatAddress(address, closing.room.id)) }
    }

    private fun closing(
        room: Room,
        draft: RoomDraft? = null,
    ): Closing {
        val wasCurrent = room.id == currentId
        val next = if (wasCurrent) nextTo(room.id) else null
        val new = if (wasCurrent && next == null && canStart) newDraft() else null
        val closed = ClosedRoom(room.id, room.title.takeUnless { wasCurrent })
        return Closing(closed, wasCurrent, next ?: new, isNextNew = new != null, draft)
    }

    private fun showAfter(closing: Closing) {
        if (closing.nextId != null) {
            present(closing.nextId)
        } else {
            // A closed one can still be read.
            publish()
        }
        saveSoon()
    }

    /** Only the last one can be brought back. */
    private fun closed(closing: Closing?) {
        val last = hidden
        justClosed = closing
        if (last == null) return
        val id = last.room.id
        // One of its messages can be on its way. Then it is closed there as soon as it arrives.
        if (isOnServer(id)) closeThere(id) else mutableDropped.value += id
        scope.launch {
            if (waiting.clear(ChatAddress(address, id)) == Cleared.NotSaved) isStillHere(last)
        }
    }

    /** The phone is full, so what waits in the new one can't be deleted. It comes back with it. */
    private suspend fun isStillHere(closing: Closing) {
        val id = closing.room.id
        waiting.hold(ChatAddress(address, id), false)
        if (id !in dropped.value) return
        mutableDropped.value -= id
        closing.draft?.let { drafts[id] = it }
        refuse(RoomEdit.Close, id, CloudFailure(CloudFailure.Reason.Refused))
        publish()
    }

    /** The server ends a turn soon after it was told to. What the phone hears of it can be late, or missing. */
    private suspend fun untilIdle(id: String) {
        withTimeoutOrNull(LOOK_AGAIN) {
            delay(STOP_TAKES)
            live.first { id !in it }
        }
    }

    /** The one that was on screen before, else the one below it in the list, else the one above. */
    private fun nextTo(id: String): String? {
        val open = state.value.open.orEmpty()
        val others = open.filter { it.id != id }.map { it.id }
        val place = open.indexOfFirst { it.id == id }
        return seen.lastOrNull { it != id && it in others } ?: open.getOrNull(place + 1)?.id ?: others.lastOrNull()
    }

    /** Brings back what was closed just now, on screen too if it was there. */
    public fun undo() {
        scope.launch {
            val closing = justClosed ?: return@launch
            val id = closing.room.id
            if (closing.draft != null && !waiting.hold(ChatAddress(address, id), false)) {
                refuse(RoomEdit.Reopen, id, CloudFailure(CloudFailure.Reason.Refused))
                publish()
                return@launch
            }
            if (justClosed !== closing) return@launch
            justClosed = null
            if (closing.draft != null && !isOnServer(id)) drafts[id] = closing.draft
            if (closing.wasCurrent) present(id) else publish()
            goOn(closing)
            if (closing.draft == null) change(RoomEdit.Reopen, id, edits.reopen(id))
        }
    }

    /** Opens a closed session again, as writing in it does. False when the server didn't, which the state says too. */
    public suspend fun reopen(id: String): Boolean =
        awaited {
            if (!needsOpening(id)) return@awaited true
            canEdit && opening(id) == null
        }

    /**
     * A message is about to go. True if its session was closed and the server has just opened it for that, false if it
     * was open. It throws [CloudFailure] if the session stays closed.
     */
    internal suspend fun openFor(id: String): Boolean {
        var failed: CloudFailure? = null
        val wasClosed =
            awaited {
                restoring.join()
                // The copy of the last start can be wrong: another device may have closed it since.
                val room = state.value.room(id)
                if (!isFresh && room?.isNew == false && !reading.fromNow()) failed = failure
                // Without the right to open it, the server still takes the message.
                if (id in vanished.value) {
                    waiting.deleted(ChatAddress(address, id))
                    return@awaited true
                }
                val isMeant = failed == null && needsOpening(id) && canEdit
                if (isMeant) failed = opening(id)
                isMeant
            }
        failed?.let { throw it }
        return wasClosed
    }

    private fun needsOpening(id: String) = id in openings || state.value.room(id)?.isClosed == true

    private suspend fun opening(id: String): CloudFailure? {
        val opening =
            openings.getOrPut(id) {
                if (justClosed?.room?.id == id) justClosed = null
                scope.async(start = CoroutineStart.LAZY) {
                    edits.reopen(id).also {
                        openings -= id
                        // The message waits for the connection, says so itself, and opens the session when it goes.
                        val isLater = it?.reason == CloudFailure.Reason.Unreachable
                        change(RoomEdit.Reopen, id, it.takeUnless { isLater })
                    }
                }
            }
        return opening.await()
    }

    /** It stays unread until it leaves the screen and is shown again. */
    public fun markUnread(id: String) {
        scope.launch {
            val room = state.value.room(id) ?: return@launch
            if (canEdit && !room.isClosed && !room.isNew) unread.mark(address.workspaceId, id)
        }
    }

    /** The person saw what [RoomsState.refusal] says. */
    public fun forgetRefusal() {
        scope.launch {
            refusal = null
            publish()
        }
    }

    private fun change(
        edit: RoomEdit,
        id: String,
        failed: CloudFailure?,
    ): Boolean {
        if (failed != null) {
            refuse(edit, id, failed)
            publish()
        }
        saveSoon()
        return failed == null
    }

    /** The app shows by itself that the sign-in ended. */
    private fun refuse(
        edit: RoomEdit,
        id: String,
        failed: CloudFailure,
    ) {
        if (failed.reason != CloudFailure.Reason.SignIn) refusal = RoomRefusal(edit, id, failed)
    }

    /** The time for [undo] is over. A session that was closed since stays. */
    public fun forgetClosed(closed: ClosedRoom) {
        scope.launch {
            if (justClosed?.room != closed) return@launch
            closed(null)
            publish()
        }
    }

    // The state.

    private fun rightsIn(workspace: Workspace?): RoomRights? =
        workspace
            ?.let { SessionRights.of(it, viewerId) }
            ?.let { RoomRights(canStart = it.mayWrite, canEdit = it.mayEditChats) }

    private val canStart: Boolean get() = rights?.canStart == true
    private val canEdit: Boolean get() = rights?.canEdit == true

    private fun publish() {
        if (!isRestored || isOver) return
        if (currentId == null) choose()
        val rooms = rooms()
        // With none on screen it is still open which one comes, except where nobody may begin one.
        val isOpenKnown = currentId != null || rights?.canStart == false
        // Once a message of a new one arrived, there is nothing to delete any more.
        val asked = rooms?.firstOrNull { it.id == question && !it.isClosed && it.isNew == (atStake > 0) }
        mutableState.value =
            RoomsState(
                open = rooms?.filter { !it.isClosed }?.takeIf { isOpenKnown },
                closed = rooms.orEmpty().filter { it.isClosed },
                current = currentId?.let { id -> rooms?.firstOrNull { it.id == id } ?: single(id) },
                rights = rights ?: RoomRights(),
                readAt = readAt,
                isLoading = reading.isLoading,
                failure = failure,
                question = asked,
                unsent = if (asked == null) 0 else atStake,
                justClosed = justClosed?.room,
                refusal = refusal,
            )
        lines.fill(if (isShown) toFill(rooms.orEmpty()) else emptyList())
    }

    /** The Mac also saves empty side tabs, before there is a conversation to open. */
    private val ChatSummary.isConversation: Boolean
        get() =
            when (kind) {
                "terminal" -> false
                "side" -> (size?.messageCount ?: 0) > 0
                else -> true
            }

    private fun rooms(): List<Room>? {
        val listed = chats ?: return null
        val written =
            (listed + sent).values.filter { it.isConversation && it.id != hidden?.room?.id }.map(::room)
        val new = drafts.filter { (id, draft) -> id !in listed && id !in sent && (draft.hasWords || id == currentId) }
        return (written + new.map { (id, draft) -> room(id, draft) }).sortedWith(ORDER)
    }

    /** One that is on screen although no list has it, such as a new one before the first list is here. */
    private fun single(id: String): Room? =
        (sent[id] ?: chats?.get(id))?.let(::room)
            ?: drafts[id]?.let { room(id, it) }
            ?: returning?.takeIf { it.id == id && chats == null }

    private fun room(
        id: String,
        draft: RoomDraft,
    ) = Room(id, draft.title, at = Instant.ofEpochMilli(draft.startedAt), isNew = true)

    private fun room(chat: ChatSummary): Room {
        val isClosed = edits.isClosed(chat.id) ?: (chat.archived == true)
        val isUnread = !isClosed && chat.id in unread.rooms.value[address.workspaceId.lowercase()].orEmpty()
        val state = RoomState.of(live.value[chat.id], isUnread)
        val line = lines[chat.id]
        return Room(
            id = chat.id,
            title = titleOf(chat),
            line =
                when (state) {
                    RoomState.NeedsYou -> line?.takeUnless { it.isPrompt }?.live
                    RoomState.Working -> line?.live
                    else -> line?.settled
                },
            // The server's own time stays the same when messages come.
            at = listOfNotNull(chat.updatedAt ?: chat.createdAt, line?.at).maxOrNull()?.let(Instant::ofEpochMilli),
            state = state,
            isClosed = isClosed,
            closedAt = if (isClosed) edits.closedAt(chat.id, chat.closedAt)?.let(Instant::ofEpochMilli) else null,
            agent = chat.agentId?.let { WireJson.decodeFromJsonElement(AGENT, JsonPrimitive(it)) },
            last = chat.last,
            recordedAt = chat.updatedAt,
            recordedSpeed = chat.recordedSpeed,
        )
    }

    private val ChatSummary.recordedSpeed: PromptSpeed?
        get() = PromptSpeed.recorded(speed) ?: fast?.let { if (it) PromptSpeed.Fast else PromptSpeed.Off }

    /** What the session ran with last, in the words of [AgentOptions]: a workspace has another name for full access. */
    private val ChatSummary.last: AgentChoice?
        get() =
            AgentChoice(
                agent = agentId ?: return null,
                model = model?.takeIf { it.isNotEmpty() } ?: return null,
                effort = effort?.takeIf { it.isNotEmpty() },
                speed = recordedSpeed,
                permissionMode = if (permissionMode == AgentChoice.PLAN) AgentChoice.PLAN else AgentChoice.FULL,
            )

    private fun titleOf(chat: ChatSummary): String? =
        (edits.title(chat.id) ?: chat.title)?.trim()?.withoutHandoff()?.takeUnless {
            it in UNNAMED ||
                it.isHandoffPreview
        }

    /**
     * The first one to show: one that needs the person, one that finished, the one from last time, or the first one.
     * Where all are closed there is a new one, as after closing the last.
     */
    private fun choose() {
        val rooms = rooms() ?: return
        val open = rooms.filter { !it.isClosed }
        val room = urgent(open) ?: open.firstOrNull { it.id == lastId } ?: open.firstOrNull()
        val id =
            when {
                room != null -> room.id

                rights == null -> return

                // The copy may be from before there were any.
                canStart -> if (isFresh) newDraft() else return

                else -> rooms.firstOrNull()?.id ?: return
            }
        currentId = id
        seen += id
        if (isShown) unread.show(address.workspaceId, id)
    }

    private fun urgent(open: List<Room>): Room? =
        open.firstOrNull { it.state == RoomState.NeedsYou } ?: open.firstOrNull { it.state == RoomState.Done }

    /** An agent at work is active now, and its line would change all the time. One that waits stands still. */
    private fun toFill(rooms: List<Room>): List<String> {
        val still = rooms.filter { it.state != RoomState.Working && !it.isNew }
        val (closed, open) = still.partition { it.isClosed }
        return (open + closed).take(MOST_FILLED).map { it.id }
    }

    // The copy for the next start.

    private suspend fun restore() {
        val read = saved.read(account, owner, RoomCopy.NAME) ?: return
        val copy = decoded(read.value) ?: return
        if (chats == null && copy.chats != null) {
            chats = copy.chats.associateBy { it.id }
            readAt = read.savedAt
        }
        lines.restore(copy.lines)
        lines.announce(
            copy.chats
                .orEmpty()
                .mapNotNull { chat -> chat.size?.let { chat.id to it } }
                .toMap(),
        )
        drafts += copy.drafts
        doubtful += copy.drafts.keys
        lastId = copy.currentId
    }

    private fun saveSoon() {
        if (saving?.isActive == true) return
        saving =
            scope.launch {
                delay(SAVE_AFTER)
                saving = null
                save()
            }
    }

    private fun save() {
        val written = drafts.filterValues { it.hasWords }
        // Words that were written before the first list came must not get lost.
        if (chats == null && (written.isEmpty() || hasEnded)) return
        val newest = rooms().orEmpty().mapNotNull { chats?.get(it.id) ?: sent[it.id] }.take(MAX_SAVED)
        val shown =
            newest.map {
                it.copy(
                    title = titleOf(it).orEmpty(),
                    archived = edits.isClosed(it.id) ?: it.archived,
                    closedAt = edits.closedAt(it.id, it.closedAt),
                )
            }
        val copy =
            RoomCopy(
                chats = shown.takeIf { chats != null },
                lines = lines.saved(shown.map { it.id }),
                drafts = written,
                currentId = currentId?.takeIf { id -> id in written || shown.any { it.id == id } },
            )
        val change = SavedReadChange(owner, RoomCopy.NAME, WireJson.encodeToString(copy))
        // One line that was read alone doesn't make the list newer.
        saves.save(listOf(change), readAt ?: clock.instant())
    }

    private fun decoded(value: String): RoomCopy? =
        try {
            WireJson.decodeFromString<RoomCopy>(value)
        } catch (_: SerializationException) {
            null
        }

    public companion object {
        /** Of a name, in UTF-16 units. */
        public const val MAX_TITLE: Int = 120

        private const val NOT_FOUND = 404
        private const val MAX_SAVED = 200
        private const val MOST_FILLED = 40
        private val UNNAMED = setOf("", "Untitled", "New chat")
        private val AGENT = ServerValue.serializer(AgentId.serializer())

        private val STOP_TAKES = 500.milliseconds
        private val LOOK_AGAIN = 1_500.milliseconds
        private val SAVE_AFTER = 1.seconds

        /** The ones at work stay where they are among each other, although each of their messages is newer. */
        private val ORDER =
            compareByDescending<Room> { it.state == RoomState.Working }
                .thenByDescending { it.at.takeIf { _ -> it.state != RoomState.Working } ?: Instant.MIN }
                .thenBy { it.id }
    }
}
