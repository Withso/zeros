package build.zeros.composer

import android.net.Uri
import androidx.compose.runtime.snapshotFlow
import build.zeros.composer.intake.IntakeRules
import build.zeros.composer.intake.Received
import build.zeros.composer.intake.Source
import build.zeros.composer.over.CompactLook
import build.zeros.composer.over.ContextLook
import build.zeros.composer.share.followedBy
import build.zeros.composer.voice.Dictation
import build.zeros.composer.voice.DictationState
import build.zeros.composer.voice.Ears
import build.zeros.composer.voice.spokenBetween
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.ChatTools
import build.zeros.core.composer.CommandAct
import build.zeros.core.composer.CommandTab
import build.zeros.core.composer.ConnectedTool
import build.zeros.core.composer.ContextUse
import build.zeros.core.composer.Draft
import build.zeros.core.composer.DraftRevision
import build.zeros.core.composer.EditedWords
import build.zeros.core.composer.Pill
import build.zeros.core.composer.PlanHints
import build.zeros.core.composer.PlanLimits
import build.zeros.core.composer.SendState
import build.zeros.core.composer.Suggestion
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.Words
import build.zeros.core.composer.act
import build.zeros.core.composer.find
import build.zeros.core.composer.pick
import build.zeros.core.composer.send
import build.zeros.core.composer.sendState
import build.zeros.core.composer.typedAt
import build.zeros.core.send.followedBy
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.isActive
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import java.time.Clock

/**
 * The message field of one chat with everything behind it. [Composers.open] makes it, and it belongs to the main
 * thread. What was started here goes on after the screen is left: copies, uploads, and a message that waits for them.
 */
public class Composer internal constructor(
    internal val draft: OpenDraft,
    private val attaching: Attaching,
    private val desk: Desk,
    private val session: ComposerSession,
    /** The tiles that take long. */
    private val big: StateFlow<Set<String>>,
    private val work: CoroutineScope,
    ears: Ears,
    private val hints: PlanHints,
    private val clock: Clock,
) : ComposerActions {
    public val state: ComposerState = ComposerState(draft.now.words)
    public val dictation: Dictation = Dictation(ears, work, ::hear)

    internal val chat: ChatAddress get() = draft.chat

    /** What may be dropped over the chat. */
    public val rules: IntakeRules get() = desk.rules

    private val screen = CoroutineScope(work.coroutineContext + SupervisorJob(work.coroutineContext.job))
    private val suggestions = desk.suggestions(screen)

    /** The words that the field and the draft both have. Whichever differs from them is newer. */
    private var known = draft.now.words

    /** The draft of an earlier launch is still being read. What is typed until then goes behind it. */
    private var isEarly = !draft.isRestored

    private var agentOfChat: AgentOfChat? = null
    private val tools = MutableStateFlow(ChatTools.State(waitsForAgent = true))
    private val use = MutableStateFlow<ContextUse?>(null)

    private val currentHint = MutableStateFlow<String?>(null)
    private val checkedAt = MutableStateFlow(clock.millis())

    private val mutableLook = MutableStateFlow(look())
    public val look: StateFlow<ComposerLook> = mutableLook.asStateFlow()

    /** As long as the field is on the screen. */
    internal fun start() {
        desk.agents.load()
        screen.launch { catchUp() }
        screen.launch {
            look.map { it.context.plan }.distinctUntilChanged().collectLatest { plan ->
                val expires = plan?.limits?.mapNotNull { it.validUntil }?.minOrNull() ?: return@collectLatest
                delay(expires - clock.millis())
                checkedAt.value = maxOf(expires, clock.millis())
            }
        }
        screen.launch { draft.all.collect { takeWords(it.words) } }
        screen.launch { desk.place.collect { suggestions.place = it } }
        screen.launch {
            snapshotFlow { state.words.edited }.collect {
                keepWords()
                suggestions.follow(it)
            }
        }
        screen.launch { snapshotFlow { state.words.words }.collect { if (!it.isBlank) dictation.dismiss() } }
        screen.launch {
            session.news.collect { news ->
                // From here on the chat itself says what it runs with.
                if (news.agent != null && news.last != null &&
                    news.last == desk.choices.chats.value[chatId]
                ) {
                    desk.choices.sent(chatId)
                }
            }
        }
        screen.launch {
            session.news
                .map { it.agent }
                .distinctUntilChanged()
                .collectLatest { agent -> agent?.let { follow(desk.agentOf(draft.chat, it)) } }
        }
        screen.launch {
            news().collect {
                val next = look()
                // An interrupted reading ends this display. The cycle is already remembered.
                if (next.planHint == null) currentHint.value = null
                mutableLook.value = next
            }
        }
        screen.launch {
            combine(look, session.news, ::Pair).collect { (look, news) ->
                suggestions.agent =
                    look.agent.choice
                        ?.agent
                        .orEmpty()
                if (suggestions.found != news.commands) suggestions.found = news.commands
            }
        }
    }

    private suspend fun follow(agent: AgentOfChat): Unit =
        coroutineScope {
            agentOfChat = agent
            launch { agent.tools.state.collect { tools.value = it } }
            launch { agent.context.use.collect { use.value = it } }
            snapshotFlow { state.over == Over.Tools }.collectLatest { if (it) agent.tools.stayCurrent() }
        }

    /** The change was saved, and goes once its files are in the workspace. */
    internal val isSaving: Boolean get() = message.changed != null && message in desk.waiting.value

    /**
     * What was said until now still arrives. A message that is being changed stays as it was, unless it [isSaving] or
     * Android only builds the screen again.
     */
    internal fun leave(isRebuilt: Boolean) {
        keepWords()
        if (isEarly) work.launch { catchUp() }
        if (!isSaving) {
            if (draft.changing.value
                    ?.asked
                    ?.restorable == true
            ) {
                draft.detach()
            } else if (!isRebuilt) {
                stopChanging()
            }
        }
        dictation.leave()
        attaching.closeProblem()
        screen.cancel()
    }

    // Other parts of the session

    /** A quote, a comment or a chat, with the cursor behind it. */
    public fun attach(content: TileContent) {
        attaching.attach(listOf(content))
        state.write()
    }

    /** What another app shared. Its words go behind the ones that are there, wherever the cursor was. */
    public fun add(received: Received) {
        attaching.take(received) { write(state.words.words.followedBy(it)) }
        state.write()
    }

    /** A message comes back into the field to be changed. */
    public suspend fun savedRevision(): DraftRevision? = draft.savedRevision()

    public fun returnRevision(revision: DraftRevision) {
        draft.changeOwn { revision.message.followedBy(it.copy(revision = null)) }
    }

    public fun edit(message: MessageToChange) {
        if (isEarly) return later { edit(message) }
        stopChanging()
        keepWords()
        attaching.settle()
        draft.begin(message)
        desk.change(draft)
        takeWords(message.message.words)
        state.write()
    }

    /** The models of the agent. A card above the field asks for another one. */
    public fun showModels() {
        state.over = Over.Agent()
    }

    public fun showAgents() {
        state.over = Over.Agent(AgentPage.Agents)
    }

    /** What the agent may use besides the files. */
    public fun showTools() {
        state.over = Over.Tools
    }

    /** Refresh while a turn is using the plan, and once more when it ends. */
    public suspend fun followUsage() {
        var working = false
        session.news.map { it.stop != null }.distinctUntilChanged().collectLatest { active ->
            if (working && !active) desk.agents.load()
            working = active
            while (active) {
                delay(60_000)
                desk.agents.load()
            }
        }
    }

    public fun showedHint(limit: PlanLimits.Limit) {
        currentHint.value = limit.cycleId
        hints.remember(limit)
    }

    public fun dismissHint() {
        currentHint.value = null
    }

    /** How full the chat is, and how much of the plan is left. */
    public fun showContext() {
        desk.agents.load()
        state.over = Over.Context
    }

    // The message

    override fun send() {
        if (isEarly) return later(::send)
        keepWords()
        val now = draft.now
        val changing = draft.changing.value
        val act = now.act(agent.orEmpty()).takeIf { changing == null }
        val asked = session.asked
        when {
            act != null -> {
                state.words.show(Words())
                keepWords()
                act(act)
            }

            message in desk.waiting.value -> {
                desk.stopWaiting(message)
            }

            // Also with a key. The card above the field says why.
            isFull -> {
                return
            }

            else -> {
                val tapped = message
                val selected = choice()
                val unavailable =
                    selected != null &&
                        desk.agents.state.value.options
                            ?.offered
                            ?.none { it.id == selected.agent } == true
                if (unavailable && tapped.changed != null) return showAgents()
                if (tapped.changed == null && now.handoff != null &&
                    selected != null
                ) {
                    desk.choices.keep(chatId, selected)
                }
                val deliver: suspend (Draft, String?) -> Boolean =
                    if (changing == null) {
                        session.delivery(selected, asked, unavailable)
                    } else {
                        { words, rest -> changing.asked.onSave(words, selected, rest) }
                    }
                val send = { ready: Draft, left: Words -> go(tapped.changed, ready, left, deliver) }
                if (now.sendState == SendState.Waiting) {
                    desk.waitFor(tapped, draft, now, session::startWorkspace, send)
                } else {
                    send(now, Words())
                }
            }
        }
    }

    /** By then another message can stand in the field, and the agent can ask something else. */
    private fun go(
        changed: String?,
        ready: Draft,
        left: Words,
        deliver: suspend (Draft, String?) -> Boolean,
    ) {
        if (ready.sendState != SendState.Ready) return
        val current = draft.of(changed) ?: return
        val sent = ready.copy(revision = null).send()
        val ids = sent.message.tiles.mapTo(mutableSetOf()) { it.id }
        val rest =
            current.copy(
                words = left,
                tiles = current.tiles.filterNot { it.id in ids },
                handoff = null,
            )
        draft.submit(rest, changed) { remaining -> deliver(sent.message, remaining) }
        if (changed != null) attaching.settle()
        takeWords(draft.now.words)
    }

    override fun stopAgent(): Unit = session.stopAgent()

    override fun stopChanging() {
        val changing = draft.changing.value ?: return
        desk.stopWaiting(message)
        // What is being said belongs to that message, too.
        dictation.throwAway()
        draft.begin(null)
        attaching.settle(isUnchanged = true)
        takeWords(draft.now.words)
        changing.asked.onStop()
    }

    // Words

    /** From the draft, when something else than this field changed it. */
    private fun takeWords(words: Words) {
        if (words == known || isEarly) return
        known = words
        state.words.show(words)
    }

    private fun later(act: () -> Unit) {
        screen.launch {
            catchUp()
            act()
        }
    }

    private suspend fun catchUp() {
        draft.restored()
        if (!isEarly) return
        isEarly = false
        val typed = state.words.words
        val kept = draft.now.words
        if (typed.isBlank || kept.isBlank) takeWords(kept) else write(kept.followedBy(typed))
        keepWords()
    }

    private fun keepWords() {
        val words = state.words.words
        if (words == known || isEarly) return
        known = words
        if (attaching.leftOut > 0) attaching.closeProblem()
        draft.change { it.copy(words = words) }
    }

    private fun write(edited: EditedWords) {
        state.words.show(edited)
        keepWords()
    }

    private fun write(words: Words): Unit = write(EditedWords(words, words.text.length))

    private fun insert(text: String): Unit = write(state.words.edited.insert(text))

    private fun hear(said: String) {
        // The field was left meanwhile, and another one of this chat may have been written into.
        if (!screen.isActive) takeWords(draft.now.words)
        val edited = state.words.edited
        val text = edited.words.text
        insert(spokenBetween(text.take(edited.start), said, text.drop(edited.end)))
        state.write()
    }

    // Tiles

    override fun add(sources: List<Source>): Unit = attaching.add(sources)

    override fun addChats(chats: List<TileContent.Chat>) {
        attaching.attach(chats)
        state.write()
    }

    override fun take(received: Received): Unit = attaching.take(received, ::insert)

    override fun takeOut(photos: List<Uri>): Unit = attaching.takeOut(photos)

    override fun remove(tileId: String): Unit = attaching.remove(tileId)

    override fun undoRemove(): Unit = attaching.undoRemove()

    override fun move(
        tileId: String,
        index: Int,
    ): Unit = attaching.move(tileId, index)

    override fun retry(tileId: String): Unit = desk.uploads.retry(tileId)

    override fun explain(tile: Tile): Unit = attaching.explain(tile)

    override fun useAsPictures(tileId: String): Unit = attaching.useAsPictures(tileId)

    override fun open(content: TileContent) {
        if (content !is TileContent.File) return session.open(content)
        if (!desk.intake.open(content)) missApp()
    }

    override fun open(pill: Pill) {
        val wasWriting = (state.over as? Over.Reference)?.wasWriting ?: state.isFocused
        if (pill is Pill.Folder || pill is Pill.Skill) {
            state.over = Over.Reference(pill, wasWriting, desk.link.state) { suggestions.read(pill) }
        } else {
            session.open(pill, wasWriting)
        }
    }

    override fun missApp(): Unit = attaching.show(ComposerNotice.NoApp)

    override fun closeProblem() {
        attaching.closeProblem()
        dictation.dismiss()
    }

    // The list above the field

    override fun pick(row: Suggestion) {
        val edited = state.words.edited
        val typed = edited.words.typedAt(edited.start) ?: return
        val picked = edited.words.pick(row, typed)
        write(picked.edited)
        picked.act?.let(::act)
    }

    override fun show(tab: CommandTab): Unit = suggestions.show(tab)

    override fun loadListAgain(): Unit = suggestions.tryAgain()

    override fun startWorkspace(): Unit = session.startWorkspace()

    override fun closeList(): Unit = suggestions.close()

    // Agent, model and mode

    private fun act(act: CommandAct) {
        when (act) {
            CommandAct.Compact -> {
                compact()
            }

            CommandAct.Clear -> {
                session.startChat(choice())
            }

            CommandAct.Model -> {
                state.over = Over.Agent()
            }

            CommandAct.Tools -> {
                showTools()
            }

            CommandAct.Plan, CommandAct.Ultracode -> {
                val options = desk.agents.state.value.options ?: return
                choice()?.let { options.after(act, it) }?.let(::choose)
            }
        }
    }

    override fun choose(choice: AgentChoice) {
        val keeps = session.news.value.agent
        if (keeps == null || keeps == choice.agent) {
            draft.choose(choice)
            desk.choices.choose(chatId, choice)
        } else {
            session.startChat(choice)
        }
    }

    override fun choosePlan(isOn: Boolean) {
        val options = desk.agents.state.value.options ?: return
        choice()?.let { choose(options.withPlan(it, isOn)) }
    }

    /** The server can't be asked for it yet, so [AgentLook.isFast] is always null. */
    override fun chooseFast(isOn: Boolean): Unit = Unit

    override fun loadAgents(): Unit = desk.agents.load()

    override fun loadTools() {
        agentOfChat?.tools?.load()
    }

    override fun switch(
        tool: ConnectedTool,
        isOn: Boolean,
    ) {
        agentOfChat?.tools?.switch(tool.id, isOn)
    }

    override fun compact(): Unit = session.compact()

    // What the field shows

    private val chatId: String get() = draft.chat.chatId

    /** The one in the field. */
    private val message: WaitingMessage get() =
        WaitingMessage(
            draft.chat,
            draft.changing.value
                ?.asked
                ?.id,
        )
    private val agent: String? get() = choice()?.agent ?: session.news.value.agent

    /** What the next message runs with. */
    private fun choice(): AgentChoice? {
        val news = session.news.value
        val bound =
            draft.changing.value?.choice ?: desk.choices.chats.value[chatId] ?: news.last ?: draft.now.handoff?.choice
        val chosen = bound ?: desk.choices.last.value
        val options = desk.agents.state.value.options
        return if (options == null) {
            chosen?.takeIf { news.agent == null || it.agent == news.agent }
        } else {
            if (bound != null && (news.agent == null || bound.agent == news.agent)) {
                options.choice(bound, bound.agent) ?: bound
            } else {
                options.choice(chosen, news.agent)
            }
        }
    }

    private fun news(): Flow<Unit> =
        combine(
            draft.all,
            draft.changing,
            desk.uploads.waitsFor,
            desk.waiting,
            desk.agents.state,
            hints.shown,
            currentHint,
            checkedAt,
            desk.choices.chats,
            desk.choices.last,
            session.news,
            suggestions.menu,
            dictation.state,
            attaching.news,
            big,
            tools,
            use,
            snapshotFlow { state.words.words.isBlank },
        ) {}

    private fun look(): ComposerLook {
        val news = session.news.value
        val draft = draft.now
        val dictation = dictation.state.value
        val leftOut = attaching.leftOut
        val noDictation = (dictation as? DictationState.Off)?.problem
        val available = desk.agents.state.value
        val selected = agent
        val provider = available.options?.agents?.find { it.id == selected && it.available }
        val plan = hints.plan(provider, maxOf(checkedAt.value, clock.millis()))
        return ComposerLook(
            tiles = draft.tiles,
            photos = draft.tiles.mapNotNull { attaching.photos.value[it.id] },
            waitsFor = desk.uploads.waitsFor.value,
            hint = news.hint,
            send = if (isFull) SendLook.Off else draft.copy(words = state.words.words).sendLook,
            stop = news.stop,
            isChanging = this.draft.changing.value != null,
            isSentAgain =
                this.draft.changing.value
                    ?.asked
                    ?.isInSession == true,
            agent = AgentLook(desk.agents.state.value, choice(), news.agent),
            list = suggestions.menu.value,
            problem =
                when {
                    leftOut > 0 -> ComposerProblem.LeftOut(leftOut)
                    noDictation != null -> ComposerProblem.NoDictation(noDictation)
                    else -> null
                },
            notice = attaching.notice.value,
            dictation = dictation,
            takesLong = draft.tiles.any { it.id in big.value },
            tools = tools.value,
            context = ContextLook(use.value, news.compactLook, plan),
            planHint = hints.next(plan, currentHint.value),
        )
    }

    private val SessionNews.compactLook: CompactLook?
        get() =
            when {
                agentOfChat?.context?.canCompact != true -> null
                compact == CompactLook.Ready && stop != null -> CompactLook.Waits
                else -> compact
            }

    private val isFull: Boolean
        get() =
            session.news.value.isFull &&
                draft.changing.value
                    ?.asked
                    ?.isInSession != false

    private val Draft.sendLook: SendLook
        get() =
            when (sendState) {
                SendState.Empty, SendState.Blocked -> SendLook.Off
                SendState.Ready -> SendLook.On
                SendState.Waiting -> if (message in desk.waiting.value) SendLook.Waits else SendLook.On
            }
}
