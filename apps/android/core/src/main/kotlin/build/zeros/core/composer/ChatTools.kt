package build.zeros.core.composer

import build.zeros.core.CloudFailure
import build.zeros.core.chat.ChatAddress
import build.zeros.core.link.LinkProtocol
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceLink
import build.zeros.core.link.request
import build.zeros.core.link.text
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/** Lets the agent of one chat use a tool, or not. No workspace can do that yet. */
public fun interface ToolSwitch {
    /** Throws [CloudFailure] when the tool stays as it was. */
    public suspend fun set(
        toolId: String,
        isOn: Boolean,
    )
}

/** What the agent of a chat may use besides the files. Everything here runs on the one thread of [scope]. */
public class ChatTools(
    private val link: WorkspaceLink,
    private val chat: ChatAddress,
    private val agent: String,
    private val scope: CoroutineScope,
    /** Without one the tools are only shown. */
    private val toolSwitch: ToolSwitch? = null,
) {
    public data class State(
        /** The last ones read. They stay when a later try fails. Null while nobody knows them. */
        val tools: List<ConnectedTool>? = null,
        val isLoading: Boolean = false,
        val hasFailed: Boolean = false,
        internal val denied: Boolean = false,
        val waitsForAgent: Boolean = false,
    )

    private val mutableState = MutableStateFlow(State())
    public val state: StateFlow<State> = mutableState.asStateFlow()

    /** The running agent, until the workspace says that it ended. */
    private var session: String? = null

    /** The newest one first. A workspace that started before the last release may only know a later one. */
    private var operations = OPERATIONS

    /** What the person wants and the workspace didn't confirm yet. */
    private val wanted = mutableMapOf<String, Boolean>()
    private var switched = 0

    /** Also "Try again". */
    public fun load() {
        if (state.value.isLoading) return
        mutableState.update { it.copy(isLoading = true, hasFailed = false) }
        scope.launch {
            try {
                read()
            } finally {
                mutableState.update { it.copy(isLoading = false) }
            }
        }
    }

    /** Reads until it is cancelled, because tools connect and people sign in while the list is open. */
    public suspend fun stayCurrent(show: (State, Boolean) -> Unit = { _, _ -> }) {
        try {
            link.state.collectLatest { connection ->
                if (connection != LinkState.Open) {
                    session = null
                    show(State(waitsForAgent = true), true)
                    return@collectLatest
                }
                while (true) {
                    read()
                    currentCoroutineContext().ensureActive()
                    show(state.value.copy(tools = state.value.tools?.ordered()), false)
                    delay(PAUSE)
                }
            }
        } finally {
            mutableState.value = State()
        }
    }

    /** It looks done at once, and goes back when the workspace refuses. The last one of several wins. */
    public fun switch(
        toolId: String,
        isOn: Boolean,
    ) {
        if (toolSwitch == null || state.value.tools?.any { it.id == toolId && it.canSwitch } != true) return
        val isAsking = toolId in wanted
        val before =
            state.value.tools
                ?.first { it.id == toolId }
                ?.isOn ?: return
        wanted[toolId] = isOn
        show(toolId, isOn)
        if (!isAsking) scope.launch { ask(toolSwitch, toolId, before) }
    }

    private suspend fun ask(
        toolSwitch: ToolSwitch,
        toolId: String,
        before: Boolean,
    ) {
        var confirmed = before
        try {
            while (confirmed != wanted[toolId]) {
                val next = wanted.getValue(toolId)
                toolSwitch.set(toolId, next)
                confirmed = next
            }
        } catch (_: CloudFailure) {
            show(toolId, confirmed)
        } finally {
            wanted -= toolId
            switched++
        }
    }

    private fun show(
        toolId: String,
        isOn: Boolean,
    ): Unit =
        mutableState.update { state ->
            state.copy(tools = state.tools?.map { if (it.id == toolId) it.copy(isOn = isOn) else it })
        }

    private suspend fun read() {
        if (link.state.value == LinkState.Asleep) {
            session = null
            return
        }
        val before = switched
        try {
            val answer = toolsAnswer(answer())
            currentCoroutineContext().ensureActive()
            // It may be from before the switch, and the next one isn't.
            if (switched != before) return
            val tools = answer.tools.map(::switchable)
            val isKnown = answer.isComplete || tools.isNotEmpty()
            mutableState.update {
                it.copy(tools = if (isKnown) tools else it.tools, hasFailed = false, waitsForAgent = !isKnown)
            }
        } catch (failure: CloudFailure) {
            val isAway = failure.code == ENDED || failure.code == LinkProtocol.NOT_RUNNING
            mutableState.update { it.copy(hasFailed = !isAway, waitsForAgent = isAway) }
        } catch (_: IllegalArgumentException) {
            mutableState.update { it.copy(hasFailed = true, waitsForAgent = false) }
        }
    }

    private fun switchable(tool: ConnectedTool): ConnectedTool =
        tool.copy(
            isOn = wanted[tool.id] ?: tool.isOn,
            canSwitch = toolSwitch != null && tool.state != ConnectedTool.State.OffForRepository,
        )

    private suspend fun answer() =
        try {
            inventory(session ?: running())
        } catch (failure: CloudFailure) {
            if (failure.code != ENDED || session == null) throw failure
            session = null
            // The agent started anew since the last time.
            inventory(running())
        }

    /** Never starts an agent. */
    private suspend fun running(): String {
        val fields =
            buildJsonObject {
                put("agentId", agent)
                put("chatId", chat.chatId)
                put("adoptOnly", true)
            }
        val loaded = link.ask(LinkProtocol.LOAD, fields, STARTING) as? JsonObject
        return loaded?.text("sessionId")?.also { session = it } ?: throw CloudFailure(CloudFailure.Reason.Unreadable)
    }

    private suspend fun inventory(session: String) =
        buildJsonObject {
            put("workspaceId", chat.workspace.workspaceId)
            put("agentId", agent)
            put("sessionId", session)
        }.let { parameters ->
            while (operations.size > 1) {
                try {
                    return@let link.request(operations.first(), parameters)
                } catch (failure: CloudFailure) {
                    if (failure.code != UNSUPPORTED) throw failure
                    operations = operations.drop(1)
                }
            }
            link.request(operations.single(), parameters)
        }

    private companion object {
        /** As often as the Mac. */
        val PAUSE: Duration = 5.seconds

        /** An agent that rested wakes up for this. */
        val STARTING: Duration = 20.seconds

        const val ENDED = "session-expired"
        const val UNSUPPORTED = "CLOUD_V2_UNSUPPORTED"

        val OPERATIONS =
            listOf("repositoryInventory", "labeledInventory", "countedInventory", "scopedInventory", "inventory")
                .map { "tools.session.$it" }
    }
}
