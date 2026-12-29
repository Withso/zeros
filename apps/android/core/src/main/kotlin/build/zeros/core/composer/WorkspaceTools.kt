package build.zeros.core.composer

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.WorkspaceAddress
import build.zeros.core.chat.ChatAddress
import build.zeros.core.link.LinkState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable

/** The reader's tools. Owned by one workspace in one open organization, never saved. */
public class WorkspaceTools internal constructor(
    private val client: CloudClient,
    private val workspace: WorkspaceAddress,
    private val chats: () -> List<String>,
) {
    private var last: List<ConnectedTool>? = null
    private var visit: List<ConnectedTool>? = null
    private var current: Job? = null
    private val refused = MutableStateFlow(emptySet<String>())

    internal fun arrive() {
        visit = null
    }

    internal fun forget() {
        current?.cancel()
        current = null
        last = null
        visit = null
        refused.value = emptySet()
    }

    /** One server read per opening. Only the running agent is asked again while the sheet stays up. */
    public suspend fun follow(
        agents: Flow<ChatTools?> = flowOf(null),
        connection: Flow<LinkState>? = null,
        show: (ChatTools.State) -> Unit,
    ): Unit =
        coroutineScope {
            current?.cancel()
            val opening = coroutineContext.job
            current = opening
            var server: ChatTools.State? = null
            var live: ChatTools.State? = null
            var sleeping = false

            fun publish() {
                if (!opening.isActive) return
                val active = live?.tools?.takeUnless { live?.hasFailed == true || live?.waitsForAgent == true }
                val selected = active ?: visit?.takeIf { sleeping } ?: server?.tools
                if (active != null) visit = active
                if (selected != null) last = selected
                val rows = selected ?: last?.takeUnless { server?.waitsForAgent == true && live != null }
                val loading = server == null || live == null
                val waiting = server?.waitsForAgent == true && live?.hasFailed != true
                show(
                    ChatTools.State(
                        tools = rows?.map { if (it.signInId in refused.value) it.copy(canSignIn = false) else it },
                        isLoading = rows == null && loading,
                        waitsForAgent = rows == null && !loading && waiting,
                        hasFailed = rows == null && !loading && !waiting,
                    ),
                )
            }

            launch { refused.collect { publish() } }
            launch {
                val previous = refused.value
                server = read()
                currentCoroutineContext().ensureActive()
                if (!opening.isActive) return@launch
                if (server.denied) {
                    forget()
                    show(ChatTools.State(hasFailed = true))
                } else {
                    // A fresh list replaces old restrictions, but a refusal during this read still stands.
                    server.tools?.let { rows ->
                        val denied = rows.filterNot { it.canSignIn }.map { it.signInId }
                        refused.value = (refused.value - previous) + denied
                    }
                    publish()
                }
            }
            agents.collectLatest { agent ->
                live = null
                sleeping = false
                if (agent == null) {
                    live = ChatTools.State(waitsForAgent = true)
                    if (connection == null) {
                        publish()
                    } else {
                        connection.collect {
                            sleeping = it != LinkState.Open
                            publish()
                        }
                    }
                } else {
                    agent.stayCurrent { result, asleep ->
                        // An unsuccessful refresh says nothing about the last live connections.
                        if (result.hasFailed && live?.tools != null) return@stayCurrent
                        sleeping = asleep
                        live = result
                        publish()
                    }
                }
            }
        }

    private suspend fun read(): ChatTools.State {
        for (id in chats()) {
            try {
                return ChatTools.State(client.chatTools(ChatAddress(workspace, id)).ordered())
            } catch (failure: CloudFailure) {
                if (failure.status == NOT_FOUND) continue
                val denied = failure.status == FORBIDDEN || failure.reason == CloudFailure.Reason.SignIn
                return ChatTools.State(hasFailed = true, denied = denied)
            }
        }
        return ChatTools.State(waitsForAgent = true)
    }

    public suspend fun signIn(tool: ConnectedTool): String {
        val opening = current ?: throw CancellationException()
        val id = tool.signInId
        try {
            val page = client.toolSignIn(workspace.organizationId, id)
            currentCoroutineContext().ensureActive()
            if (!opening.isActive) throw CancellationException()
            return page
        } catch (failure: CloudFailure) {
            if (opening.isActive && failure.status in setOf(FORBIDDEN, NOT_FOUND)) refused.value += id
            throw failure
        }
    }

    private companion object {
        const val NOT_FOUND = 404
        const val FORBIDDEN = 403
    }
}

internal fun List<ConnectedTool>.ordered(): List<ConnectedTool> =
    sortedWith(
        compareBy<ConnectedTool> {
            when (it.state) {
                ConnectedTool.State.SignIn, ConnectedTool.State.Failed -> 0
                ConnectedTool.State.Off, ConnectedTool.State.OffForRepository -> 2
                else -> 1
            }
        }.thenBy(String.CASE_INSENSITIVE_ORDER) { it.name },
    )

/** A settings check is not a live connection. Even a newer server's controls stay out of these rows. */
@Serializable
internal class ChatToolList(
    val tools: List<Entry>,
) {
    @Serializable
    class Entry(
        val id: String,
        val name: String,
        val state: String?,
        val canSignIn: Boolean? = null,
    ) {
        val tool: ConnectedTool
            get() =
                ConnectedTool(
                    id,
                    name,
                    when (state) {
                        "needs-auth" -> ConnectedTool.State.SignIn
                        "off" -> ConnectedTool.State.Off
                        "unknown", "stale" -> ConnectedTool.State.NotVerified
                        else -> ConnectedTool.State.Unknown
                    },
                    isOn = state != "off",
                    canSignIn = canSignIn != false,
                )
    }
}
