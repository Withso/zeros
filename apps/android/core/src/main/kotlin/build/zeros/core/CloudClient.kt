package build.zeros.core

import build.zeros.core.auth.AuthFailure
import build.zeros.core.auth.HttpException
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.ChatList
import build.zeros.core.chat.HistoryReply
import build.zeros.core.chat.HistoryRequest
import build.zeros.core.chat.MembersReply
import build.zeros.core.chat.MessageChanges
import build.zeros.core.chat.MessagePage
import build.zeros.core.chat.SendersReply
import build.zeros.core.composer.AgentOptions
import build.zeros.core.composer.ChatToolList
import build.zeros.core.composer.ConnectedTool
import build.zeros.core.create.Connections
import build.zeros.core.link.LinkTicket
import build.zeros.core.pulls.MERGED_PULLS
import build.zeros.core.pulls.MergedPage
import build.zeros.core.send.Posted
import build.zeros.core.send.PromptList
import build.zeros.core.send.PromptReply
import build.zeros.core.send.StopBody
import build.zeros.core.send.StopReply
import build.zeros.core.trouble.ToolList
import build.zeros.core.trouble.ToolSignInPage
import build.zeros.core.trouble.ToolSignInRequest
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.IOException
import java.net.URLEncoder
import java.time.Duration
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.util.UUID

/** Why a request about workspaces didn't go through. */
public class CloudFailure internal constructor(
    public val reason: Reason,
    /** What the server answered, with [Reason.Refused]. */
    public val status: Int? = null,
    public val code: String? = null,
    /** The same in words for the person, from a workspace. It can name what is theirs, so it is no part of [message]. */
    public val explanation: String? = null,
    internal val mayHaveArrived: Boolean = false,
    internal val repository: String? = null,
    internal val branch: String? = null,
) : Exception(listOfNotNull(reason.name, status, code).joinToString(" ")) {
    public enum class Reason {
        /** No answer, or one that only says "not now". It proves nothing, so what was read before stays. */
        Unreachable,

        /** The server answered and turned it down. */
        Refused,

        /** An answer that this version of the app can't use. */
        Unreadable,

        /** The sign-in ended or is closed. The app shows that by itself. */
        SignIn,
    }

    internal companion object {
        /** The [code] of an answer that was given up. Less of the same may fit. */
        const val TOO_LONG = "reply_too_long"
    }
}

/** What the app asks the server as one signed-in account, which [send] stands for. Every call throws [CloudFailure]. */
public class CloudClient internal constructor(
    api: String,
    internal val targetsStop: Boolean,
    private val send: suspend (HttpRequest) -> HttpResponse,
) {
    public constructor(api: String, send: suspend (HttpRequest) -> HttpResponse) : this(api, false, send)

    private val cloud = "$api/v1/cloud-v2"
    private val workspaces = "$cloud/workspaces"
    private val organizations = "$api/v1/cloud-v2/organizations"
    private val accounts = "$api/v1/organizations"
    private val chatTitles = "$api/v1/chat-titles"

    internal suspend fun warm(
        organizationId: String,
        projectId: String,
    ): JsonObject =
        post(
            "$organizations/${encoded(organizationId)}/cloud-projects/${encoded(projectId)}/warm",
            "{}",
            JsonObject.serializer(),
            null,
        )

    internal suspend fun githubConnection(organizationId: String): JsonObject =
        get("$cloud/github/connection?organizationId=${encoded(organizationId)}", JsonObject.serializer())

    internal suspend fun connections(organizationId: String): Connections =
        get("$accounts/${encoded(organizationId)}/agent-connections", Connections.serializer())

    internal suspend fun createWorkspace(
        body: String,
        key: String,
    ): WorkspaceResponse {
        val headers = JSON + SEVERAL_REPOSITORIES + ("Idempotency-Key" to key)
        return ask(HttpRequest("POST", workspaces, headers, body.encodeToByteArray()), WorkspaceResponse.serializer())
    }

    internal suspend fun stopCreation(workspaceId: String): Workspace = change(workspaceId, "stop")

    public suspend fun workspaces(query: WorkspaceListQuery): WorkspaceListResponse {
        val parameters = query.parameters.joinToString("&") { (name, value) -> "$name=${encoded(value)}" }
        val page = get("$workspaces?$parameters", WorkspaceListResponse.serializer())
        if (page.workspaces.any { it.organizationId != query.organizationId }) {
            throw CloudFailure(CloudFailure.Reason.Unreadable)
        }
        return page
    }

    public suspend fun workspace(
        organizationId: String,
        workspaceId: String,
    ): Workspace {
        val workspace = get("$workspaces/${encoded(workspaceId)}", WorkspaceResponse.serializer()).workspace
        if (workspace.organizationId != organizationId || !workspace.id.equals(workspaceId, ignoreCase = true)) {
            throw CloudFailure(CloudFailure.Reason.Unreadable)
        }
        return workspace
    }

    /**
     * Lets the machine of a workspace run. After some failures the server first has to stop what may be left of it, and
     * says so with "recoverable".
     */
    internal suspend fun start(workspace: Workspace): Workspace {
        val isFailed = workspace.state.known == WorkspaceState.Failed
        return start(workspace.id, isRecovery = isFailed && workspace.recoverable == true)
    }

    internal suspend fun start(
        workspaceId: String,
        isRecovery: Boolean,
        chatId: String? = null,
        stopCount: String? = null,
    ): Workspace {
        if (stopCount != null) {
            val action = if (isRecovery) "recover" else "start"
            val body =
                buildJsonObject {
                    put("chatId", checkNotNull(chatId))
                    put("expectedStopCount", stopCount)
                }
            val url = "$workspaces/${encoded(workspaceId)}/$action"
            val started = post(url, body.toString(), WorkspaceResponse.serializer(), null, WAKE).workspace
            if (!started.id.equals(workspaceId, true)) throw CloudFailure(CloudFailure.Reason.Unreadable)
            // A restart would overrule a concurrent Stop.
            return started
        }
        val started = change(workspaceId, if (isRecovery) "recover" else "start")
        // A start does nothing to a machine that is just being stopped. Only a restart waits for that and goes on.
        return if (chatId == null &&
            started.state.known == WorkspaceState.Stopping
        ) {
            change(workspaceId, "restart")
        } else {
            started
        }
    }

    /** Stops its machine, and with it an agent at work, and puts it into the archive. */
    internal suspend fun archive(workspaceId: String): Workspace = change(workspaceId, "archive")

    private suspend fun change(
        workspaceId: String,
        action: String,
    ): Workspace {
        val url = "$workspaces/${encoded(workspaceId)}/$action"
        val started = post(url, "{}", WorkspaceResponse.serializer(), patience = null).workspace
        if (!started.id.equals(workspaceId, ignoreCase = true)) throw CloudFailure(CloudFailure.Reason.Unreadable)
        return started
    }

    /** What the organization set for everyone, by `owner/name` in lowercase. */
    internal suspend fun repositoryIcons(organizationId: String): Map<String, SharedIcon> =
        get(organizationId, "repository-icons", RepositoryIconsResponse.serializer())
            .icons
            .associate { it.repository.lowercase() to it.icon }

    internal suspend fun chatTools(chat: ChatAddress): List<ConnectedTool> {
        val id = encoded(chat.chatId).replace("+", "%20")
        val url = "$workspaces/${encoded(chat.workspace.workspaceId)}/chats/$id/tools"
        val headers = HEADERS + (FEATURES to "${HEADERS[FEATURES]}, chat-tools-v1")
        return ask(HttpRequest("GET", url, headers), ChatToolList.serializer()).tools.map { it.tool }
    }

    public suspend fun chats(workspace: WorkspaceAddress): ChatList =
        history(workspace, HistoryRequest.chats, ChatList.serializer(), feature = "chat-closed-at-v1")

    internal suspend fun messages(
        chat: ChatAddress,
        indices: IntRange,
    ): MessagePage =
        history(chat.workspace, HistoryRequest.page(chat.chatId, indices), MessagePage.serializer(), MESSAGES)

    internal suspend fun changes(
        chat: ChatAddress,
        revision: Long,
    ): MessageChanges =
        history(chat.workspace, HistoryRequest.changes(chat.chatId, revision), MessageChanges.serializer(), MESSAGES)

    /** The accounts that wrote [messageIds], in a shared workspace. */
    internal suspend fun senders(
        chat: ChatAddress,
        messageIds: List<String>,
    ): Map<String, SendersReply.Sender?> =
        history(chat.workspace, HistoryRequest.senders(chat.chatId, messageIds), SendersReply.serializer()).senders

    /** Everyone in the organization. */
    internal suspend fun members(organizationId: String): List<MembersReply.Member> =
        get("$accounts/${encoded(organizationId)}/members", MembersReply.serializer()).members

    /** What a message to this workspace may name: agents, models, efforts and modes. It never starts the workspace. */
    public suspend fun agentOptions(
        workspaceId: String,
        withUsage: Boolean = false,
    ): AgentOptions {
        val url = "$workspaces/${encoded(workspaceId)}/agent-options"
        val base = "${HEADERS[FEATURES]}, prompt-speed-v1"
        val headers = HEADERS + (FEATURES to if (withUsage) "$base, plan-usage-v1" else base)
        if (!withUsage) return ask(HttpRequest("GET", url, headers), AgentOptions.serializer())
        var offset = 0L
        val options =
            ask(HttpRequest("GET", url, headers), AgentOptions.serializer()) { response ->
                response.headers["date"]?.let { date ->
                    try {
                        val at = ZonedDateTime.parse(date, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant()
                        offset = at.toEpochMilli() - System.currentTimeMillis()
                    } catch (_: DateTimeParseException) {
                        // A missing or unreadable Date leaves the phone clock as the fallback.
                    }
                }
            }
        return options.copy(agents = options.agents.map { it.copy(serverOffset = offset) })
    }

    /** One operation about pull requests, such as `gh.prList`. It is answered while the workspace sleeps, too. */
    internal suspend fun github(
        workspaceId: String,
        operation: JsonObject,
    ): JsonElement {
        val headers =
            HEADERS + ("Content-Type" to "application/json") + ("Idempotency-Key" to UUID.randomUUID().toString())
        val url = "$workspaces/${encoded(workspaceId)}/github"
        val body = operation.toString().encodeToByteArray()
        return ask(HttpRequest("POST", url, headers, body), JsonElement.serializer())
    }

    /** A ticket for one connection to a workspace that runs. One that doesn't is refused, and not started. */
    internal suspend fun connect(workspaceId: String): LinkTicket {
        val url = "$workspaces/${encoded(workspaceId)}/connect?wakePolicy=explicit"
        val headers = HEADERS + SEVERAL_REPOSITORIES + ("Content-Type" to "application/json")
        val body = """{"wake":false}""".encodeToByteArray()
        return ask(HttpRequest("POST", url, headers, body), LinkTicket.serializer())
    }

    /** Sends one message. It never throws, because what an answer proves decides what becomes of the message. */
    internal suspend fun post(
        chat: ChatAddress,
        messageId: String,
        body: String,
        stopCount: String? = null,
        lastStop: String? = null,
    ): Posted =
        try {
            val features = "${HEADERS[FEATURES]}, prompt-speed-v1"
            val headers = JSON + (FEATURES to if (stopCount == null) features else "$features, $WAKE")
            val url = prompts(chat.workspace) + (lastStop?.let { "?lastStop=${encoded(it)}" } ?: "")
            val reply = send(HttpRequest("POST", url, headers, body.encodeToByteArray()))
            val receipt = WireJson.decodeFromString<PromptReply>(reply.body.decodeToString()).receipt
            // Any other one says nothing about this message.
            val isIts = receipt.chatId == chat.chatId && receipt.userMessageId == messageId
            if (isIts) Posted.Accepted(receipt) else Posted.Lost
        } catch (failure: CancellationException) {
            throw failure
        } catch (failure: Exception) {
            Posted.of(failure)
        }

    /** The messages of everyone after [after], the oldest first, without what they say. */
    internal suspend fun prompts(
        chat: ChatAddress,
        after: Long,
        limit: Int = 100,
        identifyStopper: Boolean = false,
        readWake: Boolean = false,
    ): PromptList {
        val query = "chatId=${encoded(chat.chatId)}&after=$after&limit=$limit&includePayload=false"
        val features = if (identifyStopper) "$PROMPT_ENDS, prompt-stopper-v1, model-overload-v1" else PROMPT_ENDS
        val headers = HEADERS + (FEATURES to if (readWake) "$features, $WAKE" else features)
        return ask(HttpRequest("GET", "${prompts(chat.workspace)}?$query", headers), PromptList.serializer())
    }

    /** The optional sequence asks the server to compare and stop under the same lock. */
    internal suspend fun stop(
        chat: ChatAddress,
        epoch: Long,
        sequence: Long? = null,
        messageId: String? = null,
    ): StopReply {
        // A malformed target gets the same invalid_request as an older server that rejects the extra fields.
        if (sequence != null || messageId != null) {
            if (sequence == null || sequence !in 1 until Long.MAX_VALUE || epoch !in 0 until Long.MAX_VALUE ||
                !chat.chatId.isPromptId || messageId == null || !messageId.isPromptId
            ) {
                throw CloudFailure(CloudFailure.Reason.Refused)
            }
        }
        val headers = if (sequence == null) JSON else JSON + (FEATURES to "${HEADERS[FEATURES]}, prompt-stop-target-v1")
        val target = StopBody(chat.chatId, "$epoch", sequence?.toString(), messageId)
        val body = WireJson.encodeToString(target).encodeToByteArray()
        return ask(HttpRequest("POST", "${prompts(chat.workspace)}/stop", headers, body), StopReply.serializer())
    }

    private val String.isPromptId: Boolean
        get() = length in 1..256 && !startsWith("cloud:") && none { it < ' ' }

    /** The person has seen that work was lost, which counts on all their devices. */
    internal suspend fun dismissLostWork(workspace: WorkspaceAddress) {
        post(workspace, "lost-work/dismiss", "{}", WorkspaceResponse.serializer())
    }

    /** The page where the person signs in to a connected tool. The server wants its settings back as they are now. */
    internal suspend fun toolSignIn(
        organizationId: String,
        toolId: String,
    ): String {
        val tools = "$accounts/${encoded(organizationId)}/extensions"
        val tool =
            get("$tools?kind=mcp", ToolList.serializer()).extensions.find { it.id.equals(toolId, ignoreCase = true) }
                ?: throw CloudFailure(CloudFailure.Reason.Refused, NOT_FOUND, "not_found")
        val request = ToolSignInRequest(tool.config, tool.id, tool.revision)
        val body = WireJson.encodeToString(request)
        val page = post("$tools/mcp/oauth/start", body, ToolSignInPage.serializer(), patience = null).authorizationUrl
        if (!page.startsWith("https://")) throw CloudFailure(CloudFailure.Reason.Unreadable)
        return page
    }

    private fun prompts(workspace: WorkspaceAddress) = "$workspaces/${encoded(workspace.workspaceId)}/prompts"

    private suspend fun <T> history(
        workspace: WorkspaceAddress,
        request: HistoryRequest,
        result: KSerializer<T>,
        feature: String? = null,
    ): T {
        val reply =
            post(
                workspace,
                "history",
                WireJson.encodeToString(request),
                HistoryReply.serializer(result),
                feature = feature,
            )
        val owner = reply.workspace ?: return reply.result
        if (owner.organizationId != workspace.organizationId ||
            !owner.id.equals(workspace.workspaceId, ignoreCase = true)
        ) {
            throw CloudFailure(CloudFailure.Reason.Unreadable)
        }
        return reply.result
    }

    /**
     * Sends [body] to the route [path] of a workspace. A part of the path that isn't plain has to be [encoded]. With a
     * [feature], the server may answer in a way that not every version of the app understands.
     */
    internal suspend fun <T> post(
        workspace: WorkspaceAddress,
        path: String,
        body: String,
        reply: DeserializationStrategy<T>,
        patience: Duration? = null,
        feature: String? = null,
    ): T = post("$workspaces/${encoded(workspace.workspaceId)}/$path", body, reply, patience, feature)

    /** Asks for a name for a session, from what the person wrote first. */
    internal suspend fun <T> chatTitle(
        body: String,
        reply: DeserializationStrategy<T>,
    ): T = post(chatTitles, body, reply, patience = null)

    private suspend fun <T> post(
        url: String,
        body: String,
        reply: DeserializationStrategy<T>,
        patience: Duration?,
        feature: String? = null,
    ): T {
        val headers = if (feature == null) JSON else JSON + (FEATURES to "${HEADERS[FEATURES]}, $feature")
        return ask(HttpRequest("POST", url, headers, body.encodeToByteArray(), patience), reply)
    }

    /** Reads the route [path] of an organization. A part of it that isn't plain has to be [encoded]. */
    internal suspend fun <T> get(
        organizationId: String,
        path: String,
        reply: DeserializationStrategy<T>,
    ): T = get("$organizations/${encoded(organizationId)}/$path", reply)

    internal suspend fun merged(
        workspace: WorkspaceAddress,
        repository: String,
        before: Int?,
    ): MergedPage {
        val path = "$workspaces/${encoded(workspace.workspaceId)}/github/merged-pulls"
        val url = "$path?repository=${encoded(repository)}" + (before?.let { "&before=$it" } ?: "")
        val headers = HEADERS + (FEATURES to "${HEADERS[FEATURES]}, $MERGED_PULLS")
        return ask(HttpRequest("GET", url, headers), MergedPage.serializer())
    }

    internal fun encoded(value: String): String = URLEncoder.encode(value, "UTF-8")

    private suspend fun <T> get(
        url: String,
        reply: DeserializationStrategy<T>,
    ): T = ask(HttpRequest("GET", url, HEADERS), reply)

    private suspend fun <T> ask(
        request: HttpRequest,
        reply: DeserializationStrategy<T>,
        received: (HttpResponse) -> Unit = {},
    ): T =
        try {
            WireJson.decodeFromString(reply, send(request).also(received).body.decodeToString())
        } catch (failure: AuthFailure) {
            val unreachable = failure.reason == AuthFailure.Reason.Unavailable
            throw CloudFailure(if (unreachable) CloudFailure.Reason.Unreachable else CloudFailure.Reason.SignIn)
        } catch (answer: HttpException) {
            val reason =
                when {
                    answer.isTransient -> CloudFailure.Reason.Unreachable
                    answer.status == 401 -> CloudFailure.Reason.SignIn
                    else -> CloudFailure.Reason.Refused
                }
            throw CloudFailure(
                reason,
                answer.status,
                answer.code,
                repository = answer.repository,
                branch = answer.branch,
            )
        } catch (_: ReplyTooLong) {
            throw CloudFailure(CloudFailure.Reason.Unreadable, code = CloudFailure.TOO_LONG)
        } catch (failure: IOException) {
            throw CloudFailure(CloudFailure.Reason.Unreachable, mayHaveArrived = Posted.of(failure) == Posted.Lost)
        } catch (_: IllegalArgumentException) {
            throw CloudFailure(CloudFailure.Reason.Unreadable)
        }

    private companion object {
        const val NOT_FOUND = 404
        const val WAKE = "prompt-wake-v1"
        const val FEATURES = "X-Zeros-Client-Features"

        /** Without the first, the server leaves out what others share. The second allows titles in every script. */
        val HEADERS =
            mapOf(
                "X-Zeros-Team-Sharing" to "1",
                FEATURES to "workspace-title-code-points",
            )

        val JSON = HEADERS + ("Content-Type" to "application/json")

        const val MESSAGES = "interaction-result-v1, context-compact-v1"

        /** Without them, the server doesn't say why a message ended. */
        const val PROMPT_ENDS =
            "workspace-title-code-points, prompt-start-failed-v1, prompt-cancel-cause-v1, prompt-begun-v1"

        /** Without it, a workspace of several repositories refuses the connection. */
        val SEVERAL_REPOSITORIES =
            mapOf(FEATURES to "workspace-title-code-points, workspace-repositories-v1")
    }
}
