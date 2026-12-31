package build.zeros.composer

import android.net.Uri
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.unit.dp
import build.zeros.composer.intake.DropArea
import build.zeros.composer.intake.Intake
import build.zeros.composer.intake.Received
import build.zeros.composer.intake.Source
import build.zeros.composer.voice.Dictation
import build.zeros.composer.voice.DictationState
import build.zeros.composer.voice.Ears
import build.zeros.composer.voice.spokenBetween
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.ConnectedTool
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Pill
import build.zeros.core.composer.Suggestion
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.send.PromptSpeed
import build.zeros.design.ZerosMenuAnchor
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/** A field before a workspace exists. Copies and voice belong to the account, even after the page closes. */
public class LocalField internal constructor(
    initial: Draft,
    private val intake: Intake,
    scope: CoroutineScope,
    ears: Ears,
    private val onChange: (Draft) -> Unit,
) : ComposerActions {
    public val state: ComposerState = ComposerState(initial.words, ZerosMenuAnchor((-8).dp, offsetX = (-4).dp))
    public val modelAnchor: ZerosMenuAnchor get() = state.agentMenu
    private var saved by mutableStateOf(initial)
    public val current: Draft get() = saved.copy(words = state.words.words)
    public var locked: Boolean by mutableStateOf(false)
    private var verifying by mutableStateOf(initial.tiles.isNotEmpty())
    public var onSend: () -> Unit = {}
    public var onReload: () -> Unit = {}

    private val target =
        object : TileDraft {
            override val now get() = current

            override fun change(change: (Draft) -> Draft) = update(change(current))
        }
    private val attachments = Attaching(target, intake, scope)

    public val dictation: Dictation =
        Dictation(ears, scope) { said ->
            val edited = state.words.edited
            val text = edited.words.text
            insert(spokenBetween(text.take(edited.start), said, text.drop(edited.end)))
            state.write()
        }

    init {
        if (verifying) {
            scope.launch {
                for (tile in initial.tiles) {
                    val file = tile.content as? TileContent.File ?: continue
                    if (tile.state != TileState.Waiting) continue
                    val available =
                        try {
                            file.place.isNotEmpty() && intake.read(file.place, file.size.coerceAtLeast(0), 0) != null
                        } catch (_: java.io.IOException) {
                            false
                        }
                    if (!available) target.replace(tile.id, listOf(tile.copy(state = TileState.NotFound)))
                }
                verifying = false
            }
        }
        scope.launch {
            snapshotFlow { state.words.words }.collect {
                if (!state.words.words.isBlank) dictation.dismiss()
                flush()
            }
        }
    }

    public fun flush(): Unit = update(current)

    private fun update(next: Draft) {
        if (saved == next) return
        saved = next
        onChange(next)
    }

    public fun restore(draft: Draft) {
        if (draft.words != state.words.words) state.words.show(draft.words)
        saved = draft
    }

    public fun models() {
        state.over = Over.Agent()
    }

    @Composable
    public fun DropTarget(content: @Composable () -> Unit) {
        DropArea(state.drop, MessageRules, ::take) { content() }
    }

    @Composable
    public fun look(
        agent: AgentLook,
        enabled: Boolean,
    ): ComposerLook {
        val voice by dictation.state.collectAsState()
        val notice by attachments.notice.collectAsState()
        val photos by attachments.photos.collectAsState()
        val missed by attachments.missed.collectAsState(attachments.leftOut)
        val draft = current
        val problem = (voice as? DictationState.Off)?.problem
        return ComposerLook(
            tiles = draft.tiles,
            photos = draft.tiles.mapNotNull { photos[it.id] },
            hint = ComposerHint.NewChat,
            send = if (enabled && !draft.isEmpty && ready) SendLook.On else SendLook.Off,
            agent = agent,
            notice = notice,
            problem =
                when {
                    problem != null -> ComposerProblem.NoDictation(problem)
                    missed > 0 -> ComposerProblem.LeftOut(missed)
                    else -> null
                },
            dictation = voice,
        )
    }

    public val isCovered: Boolean
        get() = state.isCovered || (state.over as? Over.Photos)?.isWhole == true

    public val ready: Boolean
        get() =
            !locked && !verifying && !attachments.importing &&
                current.tiles.none {
                    it.state.isFaulty || it.state == TileState.Failed || (it.content as? TileContent.File)?.place == ""
                }

    private fun insert(text: String) {
        state.words.show(state.words.edited.insert(text))
        flush()
    }

    override fun choose(choice: AgentChoice): Unit = update(current.copy(choice = choice))

    override fun chooseFast(isOn: Boolean) {
        val choice = current.choice ?: return
        choose(choice.copy(speed = if (isOn) PromptSpeed.Fast else null))
    }

    override fun loadAgents(): Unit = onReload()

    override fun send(): Unit = onSend()

    override fun take(received: Received): Unit = attachments.take(received, ::insert)

    override fun add(sources: List<Source>): Unit = attachments.add(sources)

    override fun takeOut(photos: List<Uri>): Unit = attachments.takeOut(photos)

    override fun remove(tileId: String): Unit = attachments.remove(tileId)

    override fun undoRemove(): Unit = attachments.undoRemove()

    override fun move(
        tileId: String,
        index: Int,
    ): Unit = attachments.move(tileId, index)

    override fun retry(tileId: String): Unit = attachments.retry(tileId)

    override fun explain(tile: Tile): Unit = attachments.explain(tile)

    override fun useAsPictures(tileId: String): Unit = attachments.useAsPictures(tileId)

    override fun missApp(): Unit = attachments.show(ComposerNotice.NoApp)

    override fun open(content: TileContent) {
        if (content is TileContent.File && !intake.open(content)) missApp()
    }

    override fun closeProblem() {
        attachments.closeProblem()
        dictation.dismiss()
    }

    override fun inserted(): Unit = Unit

    override fun stopAgent(): Unit = Unit

    override fun stopChanging(): Unit = Unit

    override fun addChats(chats: List<TileContent.Chat>): Unit = Unit

    override fun open(pill: Pill): Unit = Unit

    override fun pick(row: Suggestion): Unit = Unit

    override fun loadListAgain(): Unit = Unit

    override fun startWorkspace(): Unit = Unit

    override fun closeList(): Unit = Unit

    override fun choosePlan(isOn: Boolean): Unit = Unit

    override fun loadTools(): Unit = Unit

    override fun switch(
        tool: ConnectedTool,
        isOn: Boolean,
    ): Unit = Unit

    override fun compact(): Unit = Unit
}
