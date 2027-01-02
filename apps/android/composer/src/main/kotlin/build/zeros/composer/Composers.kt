package build.zeros.composer

import android.content.ContentResolver
import android.content.Context
import androidx.activity.compose.LocalActivity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import build.zeros.composer.above.LocalWorkspaceSleep
import build.zeros.composer.intake.BackgroundUpload
import build.zeros.composer.intake.Intake
import build.zeros.composer.intake.IntakeRules
import build.zeros.composer.intake.Received
import build.zeros.composer.share.followedBy
import build.zeros.composer.voice.DictationState
import build.zeros.composer.voice.Ears
import build.zeros.composer.voice.PhoneEars
import build.zeros.core.SavedReads
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.AgentChoices
import build.zeros.core.composer.AttachmentPolicy
import build.zeros.core.composer.ComposerLink
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Drafts
import build.zeros.core.composer.EditedWords
import build.zeros.core.composer.Pill
import build.zeros.core.composer.PlanHints
import build.zeros.core.composer.SavedDrafts
import build.zeros.core.composer.SuggestionPlace
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.find
import build.zeros.core.composer.replace
import build.zeros.core.composer.updated
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceLink
import build.zeros.design.ZerosMenuAnchor
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.time.Clock
import kotlin.time.Duration.Companion.seconds

/**
 * The message fields of one account, from its sign-in to its end. All of it belongs to the main thread, which [scope]
 * runs on.
 */
public class Composers(
    context: Context,
    account: AccountKey,
    /** For copies of what is attached. It is this account's own and goes with everything else that is saved of it. */
    folder: File,
    savedDrafts: SavedDrafts,
    savedReads: SavedReads,
    private val scope: CoroutineScope,
    /**
     * The messages of all chats that an earlier launch left in the queue, whose files have to stay. Null if they can't
     * be read now.
     */
    private val waiting: suspend () -> Collection<Draft>? = { emptyList() },
    private val clock: Clock = Clock.systemUTC(),
    private val ears: Ears = PhoneEars(context),
    resolver: ContentResolver = context.contentResolver,
) {
    /** Also for the list of chats, which marks those with a draft. */
    public val drafts: Drafts = Drafts(account, savedDrafts, scope)

    /** The copies of what is attached. */
    public val intake: Intake = Intake(context, folder, MessageRules, resolver)

    public fun localField(
        initial: Draft,
        owner: CoroutineScope,
        /** For a page with [SessionSettings]. Their menu has another place than the one of the model in a field. */
        hasSettings: Boolean = false,
        onChange: (Draft) -> Unit,
    ): LocalField {
        val menu = if (hasSettings) settingsAnchor() else ZerosMenuAnchor((-8).dp, offsetX = (-4).dp)
        return LocalField(initial, menu, intake, owner, ears, onChange)
    }

    public val lastChoice: AgentChoice? get() = choices.last.value

    private val hints = PlanHints(account, savedReads, scope, clock)
    private val choices = AgentChoices(account, savedReads, scope, clock)
    private val bigUploads = BigUploads(BackgroundUpload(context, R.drawable.ic_composer_upload, ::stopUpload), scope)

    private class Open(
        val desk: Desk,
        val scope: CoroutineScope,
    )

    private val open = mutableMapOf<WorkspaceAddress, Open>()
    private val imports = mutableMapOf<Job, ChatAddress>()

    /** Even a direct share received before the field opened belongs to this draft. */
    public suspend fun awaitImports(chat: ChatAddress) {
        while (true) {
            val job = imports.entries.firstOrNull { it.value == chat.lowercase() }?.key ?: return
            job.join()
        }
    }

    private val leftOut = MutableStateFlow<Map<ChatAddress?, Int>>(emptyMap())

    /** The fields on the screen. While a finger swipes back, there can be two. */
    private val shown = mutableListOf<Composer>()

    /** Whether there is a field on the screen, for what belongs to it but is said by others. */
    public val hasField: Boolean get() = shown.isNotEmpty()

    /** Of messages that were being changed when Android built the screen again. The field it opens next goes on. */
    private val rebuilt = mutableMapOf<ChatAddress, OpenDraft>()

    /** Keep only the selection and reference, never a reader tied to the old screen. */
    private class Paused(
        val edited: EditedWords,
        val reference: Pill?,
        val wasWriting: Boolean,
    )

    private val paused = mutableMapOf<ChatAddress, Paused>()

    /** The person picked this chat for a share, so its field opens with the cursor in it. */
    private var picked: ChatAddress? = null

    init {
        scope.coroutineContext.job.invokeOnCompletion { intake.releaseImports() }
        scope.launch {
            drafts.restored()
            val waiting = waiting() ?: return@launch
            intake.forgetAllBut((drafts.all.value.values + waiting).ids)
        }
    }

    /** Waits only for sends already awaiting files in this chat. Returns whether there was one. */
    public suspend fun awaitUploads(chat: ChatAddress): Boolean {
        val address = chat.lowercase()
        val waiting = open[address.workspace]?.desk?.waiting ?: return false
        if (waiting.current.none { it.chat == address }) return false
        waiting.changes.first { messages -> messages.none { it.chat == address } }
        return true
    }

    /** Like a share, this goes to the named draft even if another field is now on screen. */
    public fun attach(
        chat: ChatAddress,
        comment: TileContent.Comment,
    ): Boolean {
        val address = chat.lowercase()
        val field = shown.lastOrNull { it.chat == address && it.draft.changing.value == null }
        return field?.attach(comment, focus = false) ?: attaching(OpenDraft(address, drafts)).attach(comment)
    }

    /**
     * What another app shared goes into the field of [chat], and nothing is sent. It is a draft like any other, so it
     * doesn't matter whether that field is on the screen. The files go up once a field of its workspace is. While an
     * older message is being changed there, it waits behind that, because the change can be thrown away.
     */
    public fun share(
        received: Received,
        chat: ChatAddress,
    ) {
        val address = chat.lowercase()
        if (shown.none { it.chat == address }) picked = address
        scope
            .launch {
                // Behind what an earlier launch kept.
                drafts.restored()
                val field = shown.lastOrNull { it.chat == address && it.draft.changing.value == null }
                if (field != null) {
                    field.add(received)
                } else {
                    val draft = OpenDraft(address, drafts)
                    attaching(draft).take(received) { text ->
                        draft.change { it.copy(words = it.words.followedBy(text)) }
                    }
                }
            }.invokeOnCompletion { ended -> if (ended != null) received.close() }
    }

    /**
     * The workspace has this [message], or nobody will send it any more. The copies of its files can go, except of those
     * that stand in a field again.
     */
    public fun letGo(message: Draft) {
        scope.launch {
            drafts.restored()
            val changed = (shown.map { it.draft } + rebuilt.values).mapNotNull { it.changing.value?.draft }
            for (id in listOf(message).ids - (drafts.all.value.values + changed).ids) intake.forget(id)
        }
    }

    public fun pick(chat: ChatAddress) {
        picked = chat.lowercase()
    }

    /** What a workspace button can start, even with the field off screen. Null until this connection has an answer. */
    public fun agentsFor(
        chat: ChatAddress,
        link: WorkspaceLink,
    ): AgentLook? {
        val desk = open[chat.lowercase().workspace]?.desk?.takeIf { it.link.link === link } ?: return null
        val offered = desk.agents.state.value
        val options = offered.options ?: return null
        val pinned = drafts[chat].choice
        return AgentLook(
            offered,
            options.choice(pinned ?: choices.chats.value[chat.lowercase()] ?: choices.last.value, pinned?.agent),
        )
    }

    /** Opening a chat alone does not change the account's default. */
    public fun inherit(
        chat: ChatAddress,
        choice: AgentChoice,
    ): Unit = choices.keep(chat.lowercase(), choice)

    /** The last spoken words or a file can arrive after the person goes back. */
    private fun discardEmpty(composer: Composer) {
        val chat = composer.chat
        scope.launch {
            composer.dictation.state.first { it is DictationState.Off }
            awaitImports(chat)
            val draft = drafts[chat]
            if (draft.isEmpty && draft.revision == null && shown.none { it.chat == chat }) {
                choices.sent(chat.lowercase())
                drafts.change(chat) { Draft() }
            }
        }
    }

    /** What a new chat runs with, when it was chosen before the chat was there. */
    public fun begin(
        chat: ChatAddress,
        choice: AgentChoice,
    ): Unit = choices.choose(chat.lowercase(), choice)

    /** The field of a chat. It has to be started before it does anything, see [rememberComposer]. */
    internal fun open(
        named: ChatAddress,
        link: ComposerLink,
        place: SuggestionPlace,
        session: ComposerSession,
    ): Composer {
        val chat = named.lowercase()
        val desk = desk(chat.workspace, link, place)
        val draft = rebuilt.remove(chat) ?: OpenDraft(chat, drafts)
        val composer = Composer(draft, attaching(draft), desk, session, bigUploads.running, scope, ears, hints, clock)
        val before = paused.remove(chat)?.takeIf { it.edited.words == draft.now.words }
        if (before != null) composer.state.words.show(before.edited)
        if (before?.reference != null) {
            composer.open(before.reference, before.wasWriting)
        } else if (chat == picked || before?.wasWriting == true) {
            composer.state.write()
        }
        bigUploads.name(chat, session.news)
        return composer
    }

    /** What the app knows by now of the workspace of a chat. */
    internal fun learn(
        chat: ChatAddress,
        place: SuggestionPlace,
    ) {
        open[chat.lowercase().workspace]?.desk?.place?.value = place
    }

    internal fun start(composer: Composer) {
        shown += composer
        composer.start()
        if (composer.chat == picked) picked = null
    }

    internal fun leave(
        composer: Composer,
        /** The screen comes back at once, because the phone was turned or the like. */
        isRebuilt: Boolean,
    ) {
        shown -= composer
        composer.leave(isRebuilt)
        if (!isRebuilt && drafts[composer.chat].newChatFrom != null) discardEmpty(composer)
        if (isRebuilt) {
            val state = composer.state
            val reference = state.over as? Over.Reference
            val before = Paused(state.words.edited, reference?.pill, reference?.wasWriting ?: state.wasWriting)
            val chat = composer.chat
            paused[chat] = before
            scope.launch {
                delay(BUILT_WITHIN)
                paused.remove(chat, before)
            }
        }
        if (composer.draft.moving.value != null) {
            rebuilt[composer.chat] = composer.draft
            scope.launch {
                composer.draft.moving.first { it == null }
                if (composer.draft.changing.value == null) rebuilt.remove(composer.chat, composer.draft)
            }
            return
        }
        if (composer.draft.changing.value == null) return
        rebuilt[composer.chat] = composer.draft
        // It goes by itself. If it can't, the person finds it in the field again.
        if (composer.isSaving) return
        scope.launch {
            delay(BUILT_WITHIN)
            if (rebuilt.remove(composer.chat, composer.draft)) composer.stopChanging()
        }
    }

    private fun attaching(draft: OpenDraft) =
        Attaching(draft, intake, scope, leftOut, imports).also { files ->
            files.onReserve = {
                val edit = draft.changing.value?.asked
                if (edit?.restorable == true) editing(draft.chat, edit.id, edit.isInSession, files) else files::arrive
            }
        }

    /** The copy can outlive the field, even for the time between reading a revision and opening it. */
    private fun editing(
        address: ChatAddress,
        id: String,
        inSession: Boolean,
        original: Attaching,
    ): (Tile) -> Unit =
        { tile ->
            fun OpenDraft.matches(): Boolean {
                val edit = changing.value?.asked
                return chat == address && edit?.id == id && edit.isInSession == inSession && edit.restorable
            }

            val field = shown.lastOrNull { it.draft.matches() }
            val saving = rebuilt[address]?.takeIf { it.matches() }
            when {
                field != null -> {
                    field.attaching.arrive(tile)
                }

                saving != null -> {
                    saving.replace(tile.id, listOf(tile))
                }

                else -> {
                    // A move or a return to the ordinary draft can also own the tile.
                    original.arrive(tile)
                    val revision = drafts[address].revision
                    if (revision?.id == id && revision.isInSession == inSession &&
                        revision.message.find(tile.id) != null
                    ) {
                        drafts.change(address) {
                            val message = revision.message.replace(tile.id, listOf(tile))
                            it.copy(revision = revision.copy(message = message))
                        }
                    }
                }
            }
        }

    /** Queue and field share the same uploader, even if no screen is open. */
    public suspend fun upload(
        address: WorkspaceAddress,
        link: ComposerLink,
        draft: Draft,
    ): Draft? =
        withContext(scope.coroutineContext.minusKey(Job)) {
            drafts.restored()
            val desk = desk(address, link, SuggestionPlace(address.organizationId, address.workspaceId))
            val uploads = desk.uploads
            val ids =
                draft.tiles
                    .filter { it.state !is TileState.Ready }
                    .map { it.id }
                    .toSet()
            val owner = "queued:${ids.first()}"
            val connected = launch { link.stayOpen() }
            try {
                // A previous launch may have completed the last write without saving the reply.
                uploads.resume(owner, draft.tiles)
                ids.forEach(uploads::retry)
                val (state, tiles) =
                    combine(link.link.state, uploads.states, ::Pair).first { (state, tiles) ->
                        state == LinkState.Refused || state == LinkState.Asleep ||
                            ids.all { tiles[it] is TileState.Ready } ||
                            ids.any { tiles[it] == TileState.Failed || tiles[it]?.isFaulty == true }
                    }
                if (state == LinkState.Asleep) null else draft.updated(tiles)
            } finally {
                connected.cancel()
                uploads.keep(owner, emptyList())
            }
        }

    private fun desk(
        address: WorkspaceAddress,
        link: ComposerLink,
        place: SuggestionPlace,
    ): Desk {
        open[address]?.let {
            // Another organization was open in between, so the old connection has ended.
            if (it.desk.link.link === link.link) return it.desk
            it.scope.coroutineContext.job
                .cancel()
        }
        val scope = CoroutineScope(scope.coroutineContext + SupervisorJob(scope.coroutineContext.job))
        val desk = Desk(link, address, place, drafts, choices, intake, MessageRules, scope, clock)
        scope.launch { bigUploads.follow(desk.uploads, link, address, drafts) }
        open[address] = Open(desk, scope)
        return desk
    }

    private fun stopUpload() {
        for (id in bigUploads.running.value) open.values.forEach { it.desk.uploads.stop(id) }
    }

    private companion object {
        val BUILT_WITHIN = 5.seconds
    }
}

/** As on the Mac. */
internal val MessageRules = IntakeRules(AttachmentPolicy.MAX_BYTES, AttachmentPolicy::allows)

/** Of all their tiles. */
private val Collection<Draft>.ids: Set<String>
    get() =
        flatMapTo(
            mutableSetOf(),
        ) { draft ->
            (
                draft.tiles +
                    draft.revision
                        ?.message
                        ?.tiles
                        .orEmpty()
            ).map { it.id }
        }

private fun ChatAddress.lowercase() =
    copy(
        workspace =
            workspace.copy(
                organizationId = workspace.organizationId.lowercase(),
                workspaceId = workspace.workspaceId.lowercase(),
            ),
    )

/** The field of a chat, as long as it is shown. */
@Composable
public fun rememberComposer(
    composers: Composers,
    chat: ChatAddress,
    link: ComposerLink,
    place: SuggestionPlace,
    session: ComposerSession,
): Composer {
    val composer = remember(composers, chat, link.link) { composers.open(chat, link, place, session) }
    val sleep = LocalWorkspaceSleep.current
    DisposableEffect(composer, sleep) {
        composer.sleep = sleep
        onDispose { composer.sleep = null }
    }
    LaunchedEffect(composer, place) { composers.learn(chat, place) }
    val activity = LocalActivity.current
    key(composer) {
        LifecycleEventEffect(Lifecycle.Event.ON_START) { composer.loadAgents() }
        if (composer.state.over == Over.Tools) {
            val lifecycle = LocalLifecycleOwner.current.lifecycle
            LaunchedEffect(lifecycle, composer.toolsAttempt) {
                lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { composer.followTools() }
            }
        }
        LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { composer.state.pause() }
    }
    DisposableEffect(composer) {
        composers.start(composer)
        onDispose { composers.leave(composer, isRebuilt = activity?.isChangingConfigurations == true) }
    }
    return composer
}
