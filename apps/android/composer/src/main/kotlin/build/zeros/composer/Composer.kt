package build.zeros.composer

import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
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
import build.zeros.core.Placement
import build.zeros.core.changes.WorkspaceSleep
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
import build.zeros.core.composer.WaitingMessage
import build.zeros.core.composer.Words
import build.zeros.core.composer.act
import build.zeros.core.composer.find
import build.zeros.core.composer.fromChat
import build.zeros.core.composer.pick
import build.zeros.core.composer.previewLength
import build.zeros.core.composer.previewText
import build.zeros.core.composer.send
import build.zeros.core.composer.sendState
import build.zeros.core.composer.sizes
import build.zeros.core.composer.typedAt
import build.zeros.core.send.PromptSpeed
import build.zeros.core.send.followedBy
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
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

    internal var sleep: WorkspaceSleep? = null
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
    private val tools = MutableStateFlow(ChatTools.State(isLoading = true))
    private val agents =
        session.news.map { it.agent }.distinctUntilChanged().map { id ->
            id?.let { desk.agentOf(draft.chat, it) }
        }
    internal var toolsAttempt by mutableIntStateOf(0)
        private set
    private val use = MutableStateFlow<ContextUse?>(null)

    private val currentHint = MutableStateFlow<String?>(null)
    private val checkedAt = MutableStateFlow(clock.millis())

    private val mutableLook = MutableStateFlow(look())
    public val look: StateFlow<ComposerLook> = mutableLook.asStateFlow()

    /** As long as the field is on the screen. */
    internal fun start() {
        attaching.onInsert = ::inserted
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
                    news.last == desk.choices.chats.value[chat]
                ) {
                    desk.choices.sent(chat)
                }
            }
        }
        screen.launch {
            agents.collectLatest { agent ->
                agentOfChat = agent
                agent?.context?.use?.collect { use.value = it }
            }
        }
        screen.launch {
            news().collect {
                val shown = look()
                // An interrupted reading ends this display. The cycle is already remembered.
                if (shown.planHint == null) currentHint.value = null
                mutableLook.value = shown
                // A share or a file-only draft can arrive without a keystroke.
                val agent = shown.agent.choice
                if (shown.hint == ComposerHint.NewChat && agent != null && draft.isRestored &&
                    draft.changing.value == null && !draft.now.isEmpty && draft.now.choice == null
                ) {
                    draft.changeOwn { it.copy(choice = agent) }
                }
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

    /** The change was saved, and goes once its files are in the workspace. */
    internal val isSaving: Boolean get() = message.changed != null && message in desk.waiting.current

    /**
     * What was said until now still arrives. A message that is being changed stays as it was, unless it [isSaving] or
     * Android only builds the screen again.
     */
    internal fun leave(isRebuilt: Boolean) {
        keepWords()
        if (isEarly) work.launch { catchUp() }
        if (!isSaving && draft.moving.value == null) {
            val retry = draft.retryMove
            if (!isRebuilt && retry != null && draft.changing.value != null) {
                choose(retry)
            } else if (draft.changing.value
                    ?.asked
                    ?.restorable == true
            ) {
                draft.detach()
            } else if (!isRebuilt) {
                stopChanging()
            }
        }
        dictation.leave()
        attaching.onInsert = {}
        attaching.closeProblem()
        screen.cancel()
    }

    // Other parts of the session

    /** A quote, a comment or a chat, with the cursor behind it. */
    public fun attach(content: TileContent) {
        attach(content, focus = true)
    }

    /** The pull request stays in front, so the keyboard waits. */
    internal fun attach(
        content: TileContent,
        focus: Boolean,
    ): Boolean {
        val added = if (content is TileContent.Comment) attaching.attach(content) else attaching.attach(listOf(content))
        if (focus) state.write()
        return added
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
        if (draft.moving.value != null) return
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
    public fun showModels(onModel: (AgentChoice) -> Unit) {
        state.over = Over.Agent(onModel = onModel)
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
        if (hasNoAgent || draft.moving.value != null) return
        if (isEarly) return later(::send)
        keepWords()
        val now = draft.now
        val changing = draft.changing.value
        val act = now.act(agent.orEmpty()).takeIf { changing == null }
        val asked = session.asked
        draft.retryMove = null
        when {
            act != null -> {
                state.words.show(Words())
                keepWords()
                act(act)
            }

            message in desk.waiting.current -> {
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
                    desk.choices.keep(chat, selected)
                }
                val deliver: suspend (Draft, String?) -> Boolean =
                    if (changing == null) {
                        session.delivery(selected, asked, unavailable)
                    } else {
                        { words, rest -> changing.asked.onSave(words, selected, rest) }
                    }
                val send = { ready: Draft, left: Words -> go(tapped.changed, ready, left, deliver) }
                if (now.sendState == SendState.Waiting) {
                    desk.waitFor(tapped, draft, now, session, send)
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
        if (draft.moving.value != null || ready.sendState == SendState.Blocked ||
            ready.sendState == SendState.Empty
        ) {
            return
        }
        val current = draft.of(changed) ?: return
        val sent = ready.copy(revision = null).send()
        val rest =
            current.copy(
                words = left,
                wokeAtMillis = null,
                tiles = current.tiles - sent.message.tiles.toSet(),
                handoff = null,
            )
        draft.submit(rest, changed) { remaining -> deliver(sent.message, remaining) }
        if (changed != null) attaching.settle()
        takeWords(draft.now.words)
    }

    override fun stopAgent(): Unit = session.stopAgent()

    override fun stopChanging() {
        if (draft.moving.value != null) return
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
        if (!words.isBlank) session.writing()
        if (attaching.leftOut > 0) attaching.closeProblem()
        val selected = choice()
        draft.change {
            it.copy(
                words = words,
                choice =
                    if (words.isBlank &&
                        it.tiles.isEmpty()
                    ) {
                        null
                    } else {
                        selected ?: it.choice
                    },
            )
        }
    }

    private fun write(edited: EditedWords) {
        state.words.show(edited)
        keepWords()
    }

    private fun write(words: Words): Unit = write(EditedWords(words, words.text.length))

    private fun insert(text: String): Unit = write(state.words.edited.insert(text))

    override fun inserted() {
        val workspace = sleep ?: return
        if (!workspace.hasRules || chat.workspace.placement != Placement.Cloud || draft.changing.value != null) return
        screen.launch {
            // The first keystroke can precede restoration of a saved wake.
            draft.restored()
            if (workspace !== sleep || draft.changing.value != null) return@launch
            val stamp = workspace.draftInserted(draft.now.wokeAtMillis) ?: return@launch
            draft.changeOwn { it.copy(wokeAtMillis = stamp) }
        }
    }

    private fun hear(said: String) {
        if (said.isNotEmpty()) inserted()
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

    override fun retry(tileId: String) {
        if (desk.intake.retry(tileId) != null) attaching.retry(tileId) else desk.uploads.retry(tileId)
    }

    override fun explain(tile: Tile): Unit = attaching.explain(tile)

    override fun useAsPictures(tileId: String): Unit = attaching.useAsPictures(tileId)

    override fun open(content: TileContent) {
        if (content !is TileContent.File || content.previewLength != null ||
            content.place.isEmpty()
        ) {
            return session.open(content)
        }
        openOutside(content)
    }

    public suspend fun preview(id: String): String? {
        val file =
            look.value.tiles
                .find { it.id == id }
                ?.content as? TileContent.File ?: return null
        val length = file.previewLength ?: return null
        val bytes = desk.intake.read(file.place, 0, length) ?: return null
        return kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) { file.previewText(bytes) }
    }

    public fun openOutside(content: TileContent.File) {
        if (!desk.intake.open(content)) missApp()
    }

    override fun open(pill: Pill): Unit = open(pill, (state.over as? Over.Reference)?.wasWriting ?: state.isFocused)

    internal fun open(
        pill: Pill,
        wasWriting: Boolean,
    ) {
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

    override suspend fun sizes(visible: List<String>): Map<String, Long> = suggestions.place.sizes(desk.link, visible)

    override fun startWorkspace(): Unit = session.startWorkspace()

    override fun closeList(): Unit = suggestions.close()

    // Agent, model and mode

    private fun act(act: CommandAct) {
        when (act) {
            CommandAct.Compact -> {
                compact()
            }

            CommandAct.Clear -> {
                session.startChat(choice()?.copy(speed = null))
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

    public fun retryMove(): Boolean {
        val choice = draft.retryMove ?: return false
        choose(choice)
        return true
    }

    override fun choose(choice: AgentChoice) {
        if (isEarly) return later { choose(choice) }
        if (draft.moving.value != null) {
            draft.moving.value = choice
            draft.revised()
            return
        }
        draft.retryMove = null
        val keeps = session.news.value.agent
        if (keeps == null || keeps == choice.agent) {
            if (draft.changing.value != null) {
                draft.choose(choice)
                return
            }
            desk.choices.choose(chat, choice)
            if (!draft.now.isEmpty || draft.now.handoff != null) {
                draft.change { it.copy(choice = choice) }
            }
            return
        }
        keepWords()
        desk.stopWaiting(message)
        val changing = draft.changing.value
        val queued = changing?.asked?.takeUnless { it.isInSession }
        draft.moving.value = choice
        // Only StateFlow snapshots are read by the store.
        val read = { draft.now.copy(choice = (draft.moving.value ?: choice).copy(speed = null)) }
        session.switchAgent(choice, changing != null, read, queued?.id) { next ->
            val selected = checkNotNull(draft.moving.value)
            if (next != null) {
                screen.cancel()
                val current = draft.changing.value
                if (current != null) {
                    desk.uploads.keep(next.chatId, current.draft.tiles.filter { it.id !in desk.intake.coming.value })
                    dictation.throwAway()
                    draft.begin(null)
                    attaching.settle()
                    if (queued == null) current.asked.onStop()
                }
                attaching.moved(next)
            }
            if (next == null) draft.retryMove = selected
            draft.moving.value = null
        }
    }

    override fun choosePlan(isOn: Boolean) {
        val options = desk.agents.state.value.options ?: return
        choice()?.let { choose(options.withPlan(it, isOn)) }
    }

    override fun chooseFast(isOn: Boolean) {
        val current = choice() ?: return
        if (desk.agents.state.value.options
                ?.model(current)
                ?.supportsFast != true
        ) {
            return
        }
        val speed =
            when {
                isOn -> PromptSpeed.Fast
                session.speedSoFar?.isOn == true -> PromptSpeed.Off
                else -> null
            }
        choose(current.copy(speed = speed))
    }

    override fun loadAgents(): Unit = desk.agents.load()

    override fun loadTools() {
        toolsAttempt++
    }

    internal suspend fun followTools() {
        val workspace = session.workspaceTools
        if (workspace != null) {
            workspace.follow(agents.map { it?.tools }, desk.link.link.state) { tools.value = it }
        } else {
            agents.collectLatest { agent ->
                if (agent == null) {
                    tools.value = ChatTools.State(waitsForAgent = true)
                } else {
                    agent.tools.stayCurrent { rows, _ -> tools.value = rows }
                }
            }
        }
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
        val choice = selected() ?: return null
        val supported =
            desk.agents.state.value.options
                ?.model(choice)
                ?.supportsFast
        val runningFast = session.speedSoFar?.isOn == true
        val speed =
            when {
                supported == false -> PromptSpeed.Off.takeIf { runningFast }
                choice.speed?.isOn == true -> choice.speed
                runningFast -> PromptSpeed.Off
                else -> null
            }
        return if (speed == choice.speed) choice else choice.copy(speed = speed)
    }

    private fun selected(): AgentChoice? {
        val news = session.news.value
        val edit = draft.changing.value
        val pinned = draft.now.choice.takeIf { edit == null }
        val bound =
            edit?.choice ?: pinned ?: desk.choices.chats.value[chat] ?: news.last?.copy(speed = session.speedSoFar)
                ?: draft.now.handoff?.choice
        val chosen = bound ?: desk.choices.last.value
        val options =
            desk.agents.state.value.options
                ?: return chosen?.takeIf { news.agent == null || it.agent == news.agent }
        // An established chat still submits to its own agent and receives the server's refusal.
        if (news.agent != null && edit == null) return options.choice(chosen, news.agent)
        if (news.agent == null && options.offered.isEmpty()) return null
        // A side chat can keep its history in a locally refused queue entry until an agent is chosen.
        if (pinned != null && draft.now.handoff == null) return options.choice(pinned, pinned.agent)
        if (bound != null && (news.agent == null || bound.agent == news.agent)) {
            return options.choice(bound, bound.agent) ?: bound
        }
        return options.choice(chosen, news.agent)
    }

    private fun news(): Flow<Unit> =
        combine(
            draft.all,
            draft.changing,
            draft.moving,
            desk.uploads.waitsFor,
            desk.waiting.changes,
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
            send =
                when {
                    message in desk.waiting.current -> SendLook.Waits
                    isFull || hasNoAgent || this.draft.moving.value != null -> SendLook.Off
                    else -> draft.copy(words = state.words.words).sendLook
                },
            stop = news.stop,
            isChanging = this.draft.changing.value != null,
            isSentAgain =
                this.draft.changing.value
                    ?.asked
                    ?.isInSession == true,
            agent =
                AgentLook(
                    desk.agents.state.value,
                    choice(),
                    news.agent,
                    unavailable = draft.choice?.agent?.takeIf { hasNoAgent && !desk.agents.state.value.hasNone },
                ),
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

    private val hasNoAgent: Boolean
        get() =
            session.news.value.hint == ComposerHint.NewChat && desk.agents.state.value.options != null &&
                choice() == null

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
                SendState.Ready, SendState.Waiting -> SendLook.On
            }
}
