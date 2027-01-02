package build.zeros.session

import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusManager
import androidx.compose.ui.platform.LocalFocusManager
import build.zeros.composer.AgentLook
import build.zeros.composer.Composer
import build.zeros.composer.MessageToChange
import build.zeros.composer.SendLook
import build.zeros.core.Workspace
import build.zeros.core.above.ChatDesk
import build.zeros.core.above.DeskEvent
import build.zeros.core.above.DeskState
import build.zeros.core.asks.Answer
import build.zeros.core.asks.AskNotice
import build.zeros.core.asks.Form
import build.zeros.core.asks.WaitingAsk
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.AgentNames
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Words
import build.zeros.core.composer.written
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.blocksOf
import build.zeros.core.rooms.Room
import build.zeros.core.send.ChatSender
import build.zeros.core.send.SendOptions
import build.zeros.core.send.SendProblem
import build.zeros.core.send.asDraft
import build.zeros.core.send.choice
import build.zeros.core.send.options
import build.zeros.core.sharedCheckoutPath
import build.zeros.core.trouble.Trouble
import build.zeros.core.trouble.Trouble.Action
import build.zeros.core.turns.Asked
import build.zeros.design.ZerosBack
import build.zeros.session.above.AboveActions
import build.zeros.session.above.AboveCard
import build.zeros.session.above.AboveNames
import build.zeros.session.above.AboveNotice
import build.zeros.session.above.AboveState
import build.zeros.session.above.AskPage
import build.zeros.session.above.NoticeActions
import build.zeros.session.above.QueueActions
import build.zeros.session.above.QueueNames
import build.zeros.session.above.SelectedCard
import build.zeros.session.above.TroubleNames
import build.zeros.session.chat.AnswerActions
import build.zeros.session.chat.AnswerText
import build.zeros.session.chat.Opened
import build.zeros.session.chat.OpenedChat
import build.zeros.session.chat.WideCode
import build.zeros.session.chat.WideTable
import build.zeros.session.newchat.LocalNewChats
import build.zeros.session.newchat.withRecovery
import build.zeros.session.workspace.startFailure
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.time.Duration.Companion.seconds

/** The queue still belongs to the session when archiving takes the field away. */
@Stable
internal open class SessionQueue(
    protected val session: OpenSession,
    protected val chat: OpenedChat,
) : QueueActions,
    NoticeActions {
    protected val desk: ChatDesk = session.desk
    val above: AboveState = session.above

    override fun edit(id: String) {
        session.cards?.editQueued(id, chooseAgent = false)
    }

    override fun chooseAgent(id: String) {
        session.cards?.editQueued(id, chooseAgent = true)
    }

    override fun sendNow(id: String): Unit = tell { sendNow(id) }

    override fun copy(text: String): Unit = chat.copy(text)

    override fun delete(id: String): Unit = tell { delete(id) }

    override fun move(
        id: String,
        before: String?,
    ): Unit = tell { move(id, before) }

    override fun resume(): Unit = tell { resume() }

    override fun retry(id: String): Unit = tell { retry(id) }

    override fun check(id: String): Unit = tell { check() }

    override fun undoDelete(): Unit = tell { undoDelete() }

    override fun forgetDeleted(): Unit = tell { forgetDeleted() }

    override fun stopAgain(): Unit = desk.stop()

    override fun dismiss(notice: AskNotice): Unit = desk.dismiss(notice)

    /** It goes on when the screen goes. */
    protected fun tell(what: suspend ChatSender.() -> Unit): Unit = session.tell(what)
}

/** What stands above the message field of the session on screen, and what each of its buttons does. */
@Stable
internal class SessionCards(
    session: OpenSession,
    private val composer: Composer,
    chat: OpenedChat,
    private val focus: FocusManager,
    /** Ends with the screen. */
    private val work: CoroutineScope,
) : SessionQueue(session, chat),
    AboveActions {
    /** A pending Send owns the field until it finishes or is withdrawn, even if more words follow. */
    val words: String
        @Composable get() {
            val look by composer.look.collectAsState()
            if (above.isNotSaved || above.changing != null || look.isChanging || look.send == SendLook.Waits) return ""
            return composer.state.words.words.written
        }

    /** What the message field would send with now. */
    val options: SendOptions?
        get() =
            composer.look.value.agent.choice
                ?.options

    @Composable
    fun KeepForm(state: DeskState) {
        val form =
            state.asks.waiting
                .firstOrNull()
                ?.takeIf { it.mayAnswer }
                ?.ask as? Form ?: return
        val draft = above.drafts.of(form)
        LaunchedEffect(form, draft) {
            snapshotFlow { draft.written }.collect { desk.write(form, it) }
        }
    }

    override fun answer(
        waiting: WaitingAsk,
        answer: Answer,
    ) {
        if (session.cards !== this || waiting !in desk.state.value.asks.waiting) return
        val askId = waiting.ask.id
        if (answer is Answer.Picks) above.drafts.submitted(askId)
        desk.answer(askId, answer, waiting)
        val words = (answer as? Answer.Approve)?.note ?: (answer as? Answer.Reject)?.change
        // They go with the answer.
        if (words != null && composer.state.words.words.written
                .trim() == words
        ) {
            composer.state.words.show(Words())
        }
    }

    override fun answerAgain(waiting: WaitingAsk) {
        if (session.cards === this) desk.retry(waiting.ask.id, waiting)
    }

    override fun act(
        trouble: Trouble,
        action: Action,
    ): Unit = desk.act(trouble, action)

    override fun checkStop(): Unit = tell { checkStop() }

    override fun saveAgain() {
        above.isNotSaved = false
        if (composer.retryMove()) return
        // It was a message, also when a question stands there by now.
        val seen = above.seen
        above.seen = null
        composer.send()
        above.seen = seen
    }

    override fun write(words: String?): Boolean {
        val field = composer.state.words
        val moved = words != null && field.words.isBlank
        if (moved) field.show(Words(words))
        composer.state.write()
        return moved
    }

    override fun stopWriting(): Unit = focus.clearFocus()

    override fun open(askId: String): Unit = chat.open(Opened.Kind.Ask, askId)

    override fun openPage(address: String): Unit = chat.phone.open(address)

    // The messages that wait

    fun editQueued(
        id: String,
        chooseAgent: Boolean,
    ) {
        work.launch { if (change(id) && chooseAgent) composer.showAgents() }
    }

    private fun fieldIsEmpty(): Boolean {
        val field = composer.look.value
        return !field.isChanging && field.tiles.isEmpty() && composer.state.words.words.isBlank
    }

    private suspend fun change(
        id: String,
        automatic: Boolean = false,
    ): Boolean {
        val asked = session.edit(id)
        val message =
            try {
                asked.await() ?: return false
            } catch (left: CancellationException) {
                // Nobody changes it any more, so it doesn't wait for that. It can have got another name.
                tell { asked.await()?.let { leaveEdit(it.id) } }
                throw left
            }
        // Taking the queue row can suspend while the person starts another draft.
        if (automatic && !fieldIsEmpty()) {
            tell { leaveEdit(message.id) }
            return false
        }
        val draft = message.content.asDraft
        val next =
            if (message.problem ==
                SendProblem.HistoryChanged
            ) {
                session.editing(draft)
            } else {
                draft
            }
        change(message.id, next, message.options)
        return true
    }

    private fun change(
        id: String,
        words: Draft,
        options: SendOptions,
        selected: AgentChoice = options.choice,
    ) {
        composer.edit(
            MessageToChange(
                restorable = true,
                id = id,
                message = words,
                choice = selected,
                onSave = { changed, choice, rest ->
                    val now = choice?.options ?: options
                    session.save(id, changed, now, rest) { refused ->
                        val cards = session.cards
                        cards?.change(id, refused, now)
                        cards != null
                    }
                },
                onStop = { tell { leaveEdit(id) } },
            ),
        )
    }

    /** Brings a message of the session back into the field. Sent, the session goes on from there. */
    fun change(asked: Asked) {
        val speed = asked.speed ?: desk.sender.state.value.sentSpeeds[asked.id]
        val selected =
            composer.look.value.agent.choice
                ?.copy(speed = speed)
        sayAgain(asked.id, session.editing(asked.asDraft), selected)
    }

    private fun sayAgain(
        id: String,
        message: Draft,
        selected: AgentChoice? = null,
    ) {
        composer.edit(
            MessageToChange(
                restorable = true,
                id = id,
                message = message,
                isInSession = true,
                choice = selected,
                onSave = { words, choice, rest ->
                    above.changing = null
                    session.sayAgain(id, words, choice, rest) { refused ->
                        // Meanwhile the person can change another one.
                        val cards = session.cards?.takeUnless { it.composer.look.value.isChanging }
                        cards?.sayAgain(id, refused, choice)
                        cards != null
                    }
                },
                onStop = { above.changing = null },
            ),
        )
        // Not before, because that ends the change of another one.
        above.changing = id
    }

    // What only the screen can do

    suspend fun follow(startChat: (AgentChoice?) -> Unit): Nothing {
        composer.savedRevision()?.let { saved ->
            if (saved.isInSession) {
                sayAgain(saved.id, saved.message, saved.choice)
            } else {
                val held = session.edit(saved.id).await()
                if (held != null) {
                    change(held.id, saved.message, held.options, saved.choice ?: held.options.choice)
                } else {
                    composer.returnRevision(saved)
                }
            }
        }
        // Bring a newly refused rewrite back to the field once. Keep a later draft or another edit in front.
        work.launch {
            var previous = emptySet<String>()
            desk.sender.state.collect { state ->
                val changed =
                    state.rows
                        .mapNotNull { row ->
                            row.message.takeIf { it.problem == SendProblem.HistoryChanged }?.id
                        }.toSet()
                val arrived = changed - previous
                previous = changed
                if (fieldIsEmpty()) arrived.firstOrNull()?.let { change(it, automatic = true) }
            }
        }
        session.events.collect { event ->
            when (event) {
                is DeskEvent.Asked -> help(event, startChat)
                is DeskEvent.NewChat -> session.implement(event)
                is DeskEvent.OpenPage -> chat.phone.open(event.address)
                is DeskEvent.NotDone -> above.say(AboveNotice.NotDone)
                is DeskEvent.Returned -> if (event.hadFiles) above.say(AboveNotice.AttachAgain)
            }
        }
        error("A desk never stops to talk")
    }

    private fun help(
        asked: DeskEvent.Asked,
        startChat: (AgentChoice?) -> Unit,
    ) {
        when (asked.action) {
            Action.ChooseModel -> {
                composer.showModels { choice ->
                    work.launch {
                        // Only a model tap can retry. Wait for its choice to reach the field.
                        val chosen =
                            withTimeoutOrNull(A_MOMENT) {
                                composer.look.first { it.agent.choice == choice }
                            }
                        if (chosen != null) desk.act(asked.trouble, Action.TryAgain)
                    }
                }
            }

            Action.NewChat -> {
                startChat(composer.look.value.agent.choice)
            }

            else -> {}
        }
    }
}

/** The cards of the session on screen. While they are there, its desk is kept up to date. */
@Composable
internal fun rememberCards(
    session: OpenSession,
    composer: Composer,
    chat: OpenedChat,
    room: Room,
): SessionCards {
    val focus = LocalFocusManager.current
    val work = rememberCoroutineScope()
    val cards = remember(session, composer, chat, focus, work) { SessionCards(session, composer, chat, focus, work) }
    // The server doesn't know a new session, so nobody could ask in it.
    if (!room.isNew) WhileStarted(cards, room.agentId) { session.desk.attend(room.agentId) { cards.options } }
    val newChats = LocalNewChats.current
    LaunchedEffect(cards) {
        cards.follow { choice -> newChats?.recover(chat, choice, work) ?: session.startChat(choice) }
    }
    DisposableEffect(session, cards) {
        session.cards = cards
        onDispose { if (session.cards === cards) session.cards = null }
    }
    return cards
}

@Composable
internal fun SessionCards.Show(
    state: DeskState,
    composer: Composer,
    chat: OpenedChat,
    workspace: Workspace?,
    /** The model that isn't there. */
    model: String?,
    creator: String?,
    organization: String,
    card: AboveCard?,
    active: Boolean,
) {
    KeepForm(state)
    val asked = state.trouble?.messageId?.let { id -> chat.page?.asked(id)?.text }
    val failure = startFailure()
    SelectedCard(
        state = state.withRecovery(this, card),
        above = above,
        actions = this,
        isWriting = composer.state.isFocused,
        words = words,
        names =
            AboveNames(
                trouble = TroubleNames(asked, creator, model, failure),
                queue = QueueNames(creator, failure, organization),
                root = workspace?.sharedCheckoutPath,
            ),
        card = card,
        active = active,
    )
}

/** Shows what the ask [id] holds, on the whole screen. */
@Composable
internal fun SessionCards.Page(
    id: String,
    state: DeskState,
    composer: Composer,
    chat: OpenedChat,
    workspace: Workspace?,
    /** The title of the session. */
    title: String,
    onClose: () -> Unit,
) {
    // A table or code of the plan, alone on the screen.
    var wide by remember { mutableStateOf<Block?>(null) }
    val close = { wide = null }
    ZerosBack<Any>(wide ?: id, behind = wide?.let { id }, onBack = close, isMoving = true) { shown ->
        when (shown) {
            is Block.Table -> {
                WideTable(shown, null, chat::follow, close)
            }

            is Block.Code -> {
                WideCode(shown, null, close)
            }

            else -> {
                AskPage(
                    waiting = state.asks.waiting.find { it.mayAnswer && it.ask.id == id },
                    words = words,
                    root = workspace?.sharedCheckoutPath,
                    session = title,
                    actions = this,
                    onClose = onClose,
                ) { markdown, modifier -> PlanText(markdown, chat, { wide = it }, modifier) }
            }
        }
    }
}

@Composable
private fun PlanText(
    markdown: String,
    chat: OpenedChat,
    onWide: (Block) -> Unit,
    modifier: Modifier,
) {
    val blocks = remember(markdown) { blocksOf(markdown) }
    val actions =
        remember(chat, onWide) {
            AnswerActions(
                open = chat::follow,
                openWide = onWide,
                openPicture = { if (isWebPage(it.address)) chat.phone.open(it.address) else chat.openFile(it.address) },
                pictures = chat.pictures,
            )
        }
    AnswerText(blocks, actions, modifier)
}

private fun isWebPage(address: String) = address.startsWith("https://")

/** Someone types in a card's own field, and both together have no room above the keyboard. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun SessionCards.isFieldInWay(
    state: DeskState,
    composer: Composer,
): Boolean {
    val front = state.asks.waiting.firstOrNull() ?: return false
    val isInCard = above.isTypingSecret(front) || (front.ask is Form && !composer.state.isFocused)
    return isInCard && WindowInsets.isImeVisible
}

private val A_MOMENT = 1.seconds

/** The model that isn't there, as its menu calls it. [last] is what the session ran with. */
internal fun Trouble.modelName(
    agent: AgentLook,
    last: AgentChoice?,
): String? {
    if (this !is Trouble.ModelUnavailable) return null
    val choice = last?.copy(model = model ?: last.model, effort = null)
    return AgentNames.button(choice, agent.offered.options) ?: model?.let(AgentNames::model)
}

/** The message that was held up. */
private val Trouble.messageId: String?
    get() =
        when (this) {
            is Trouble.OfTurn -> turnId
            is Trouble.DidNotStart -> unsentId
            else -> null
        }
