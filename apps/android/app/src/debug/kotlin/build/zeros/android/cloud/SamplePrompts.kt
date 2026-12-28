package build.zeros.android.cloud

import build.zeros.android.BuildConfig
import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import java.time.Instant
import java.util.concurrent.CopyOnWriteArrayList

/**
 * The messages that phones sent. One goes to its agent when that is free, and the same request twice is one message, as
 * with the real server.
 */
internal class SamplePrompts(
    private val cloud: SampleCloud,
) {
    /** One message. [body] is the request that it came with. */
    class Prompt(
        val chat: SampleChat,
        val body: JsonObject,
        val sequence: Int,
        val epoch: Int,
        /** Before the message woke it. */
        val workspaceState: WorkspaceState,
    ) {
        /** `queued`, `accepted`, `completed` or `cancelled`. */
        var state = "queued"
        var stoppedBy: String? = null
        var cancelRequested = false

        /** Cancelled because the workspace didn't start. */
        var hasNotStarted = false
        var modelOverloaded = false

        val id: String = checkNotNull(body.text("userMessageId"))
        val acceptedAt: String = Instant.now().toString()
        val text: String
            get() =
                body
                    .getValue("prompt")
                    .jsonArray
                    .firstNotNullOfOrNull { it.jsonObject.text("text") }
                    .orEmpty()

        /** What stands in the chat, which can be less than what the agent reads. */
        val shown: String get() = (body["bubble"] as? JsonObject)?.text("displayText") ?: text

        val attachments: JsonElement? get() = (body["bubble"] as? JsonObject)?.get("attachments")

        /** It joins what the agent does. */
        val isSteer: Boolean get() = body.text("mode") == "steer"
    }

    /** All of them, the oldest first. */
    var supportsStopper = true
    val sent: MutableList<Prompt> = CopyOnWriteArrayList()

    /** How often each session was stopped. */
    private val epochs = mutableMapOf<SampleChat, Int>()
    private val SampleChat.epoch get() = epochs[this] ?: 0

    private val stops = mutableMapOf<String, Int>()
    var supportsWake = true

    fun slept(workspace: SampleWorkspace) {
        stops[workspace.id] = (stops[workspace.id] ?: 0) + 1
    }

    private fun count(
        workspace: SampleWorkspace,
        id: String?,
    ): String {
        val chat = workspace.chats.find { it.id == id }
        return "${chat?.epoch ?: 0}.${stops[workspace.id] ?: 0}.0"
    }

    fun checkWake(
        workspace: SampleWorkspace,
        request: SampleRequest,
    ): JsonObject {
        val body = request.body
        if (!request.hasFeature("prompt-wake-v1")) return body
        if (!supportsWake || body.text("expectedStopCount") == null) throw SampleRefusal(400, "invalid_request")
        val replay = sent.any { it.id == body.text("userMessageId") }
        if (!replay && body.text("expectedStopCount") != count(workspace, body.text("chatId"))) {
            throw SampleRefusal(CONFLICT, "workspace_stopped")
        }
        return JsonObject(body - "expectedStopCount")
    }

    /** `POST …/prompts` */
    fun take(
        workspace: SampleWorkspace,
        body: JsonObject,
    ): JsonObject {
        val chatId = checkNotNull(body.text("chatId"))
        // The first message begins its session.
        val chat =
            workspace.chats.find { it.id == chatId }
                ?: SampleChat(chatId, "", Instant.now(), emptyList(), checkNotNull(body.text("agentId"))).also {
                    workspace.chats +=
                        it
                }
        val id = body.text("userMessageId")
        val prompt =
            sent.find { it.id == id }?.also { if (it.body != body) throw SampleRefusal(CONFLICT, "prompt_conflict") }
                ?: Prompt(chat, body, sent.count { it.chat === chat } + 1, chat.epoch, workspace.state).also {
                    sent += it
                    cloud.start(workspace)
                    goOn(chat)
                }
        return buildJsonObject { put("receipt", receipt(workspace, prompt)) }
    }

    /** `GET …/prompts` */
    fun list(
        workspace: SampleWorkspace,
        request: SampleRequest,
    ): JsonObject {
        val query = request.query
        val identify = request.hasFeature("prompt-stopper-v1")
        val wake = request.hasFeature("prompt-wake-v1")
        val chat = workspace.chats.find { it.id == query["chatId"] }
        val rest = sent.filter { it.chat === chat && it.sequence > query.getValue("after").toInt() }
        val page = rest.take(query.getValue("limit").toInt())
        return buildJsonObject {
            put("epoch", "${chat?.epoch ?: 0}")
            if (supportsWake && wake) put("stopCount", count(workspace, query["chatId"]))
            put("queueRevision", 1)
            if (page.size < rest.size) put("nextAfter", "${page.last().sequence}")
            put(
                "items",
                JsonArray(
                    page.map { prompt ->
                        buildJsonObject {
                            put("receipt", receipt(workspace, prompt))
                            put("state", prompt.state)
                            if (identify && supportsStopper) put("stoppedByUserId", prompt.stoppedBy)
                            put("cancelRequested", prompt.cancelRequested || prompt.state == "cancelled")
                            if (prompt.state == "failed" && !prompt.hasNotStarted) {
                                if (request.hasFeature("prompt-begun-v1")) put("begun", true)
                                if (prompt.modelOverloaded &&
                                    request.hasFeature("model-overload-v1")
                                ) {
                                    put("modelOverloaded", true)
                                }
                            }
                            if (prompt.hasNotStarted) put("startFailed", true)
                            if (prompt.state == "cancelled" && !prompt.hasNotStarted) put("cancelCause", "user")
                        }
                    },
                ),
            )
        }
    }

    /** `POST …/prompts/stop`, which ends everything that was sent before the person tapped. */
    fun stop(
        workspace: SampleWorkspace,
        request: SampleRequest,
    ): JsonObject {
        val body = request.body
        val chat = workspace.chat(body.text("chatId"))
        val target = body.text("expectedSequence")?.toIntOrNull()
        if ("expectedSequence" in body || "expectedUserMessageId" in body) {
            if (!supportsTarget || !request.hasFeature("prompt-stop-target-v1") || target == null || target <= 0 ||
                body.text("expectedUserMessageId").isNullOrEmpty()
            ) {
                throw SampleRefusal(400, "invalid_request", "Invalid conversation Stop")
            }
        }
        val active = sent.filter { it.chat === chat && it.epoch == chat.epoch && !it.cancelRequested }
        val running = active.lastOrNull { it.state == "queued" || it.state == "dispatching" || it.state == "accepted" }
        // A live execution context keeps its completed opening stoppable until the agent retires.
        val opening = active.find { it.id == activeOpening && it.state == "completed" }
        val current =
            (running ?: opening)?.let { first ->
                active.last { it === first || (it.sequence > first.sequence && it.state == "completed") }
            }
        val expected = body.text("expectedUserMessageId")
        val actual = sent.find { it.chat === chat && it.sequence == target }?.id
        val sameEpoch = body.text("throughEpoch") == "${chat.epoch}"
        val result =
            when {
                target == null -> null
                expected != null && actual != null && expected != actual -> "newer_turn"
                current != null && current.sequence > target -> "newer_turn"
                !sameEpoch || current?.sequence != target -> "already_finished"
                else -> "stopped"
            }
        if (sameEpoch && (result == null || result == "stopped")) stop(chat)
        return buildJsonObject {
            put("chatId", chat.id)
            put("epoch", "${chat.epoch}")
            if (result != null) put("result", result)
        }
    }

    var activeOpening: String? = null

    fun deliverSteer(chat: SampleChat) {
        sent.last { it.chat === chat && it.isSteer }.state = "completed"
    }

    /** Whether the sample phone asks for a targeted Stop. */
    var targetsStop = BuildConfig.TARGETED_STOP
    var supportsTarget = true
    var delayStop = false

    /** Somebody stops [chat]. */
    fun stop(
        chat: SampleChat,
        by: String? = null,
    ) {
        sent.filter { it.chat === chat && it.state in listOf("queued", "dispatching", "accepted") }.forEach {
            it.stoppedBy =
                by
        }
        epochs[chat] = chat.epoch + 1
        sent.filter { it.chat === chat && it.state == "queued" }.forEach { it.state = "cancelled" }
        for (prompt in sent.filter { it.chat === chat && (it.state == "accepted" || it.state == "dispatching") }) {
            prompt.cancelRequested = true
        }
        if (delayStop) cloud.status(chat, LiveState.Stopping) else finishStop(chat)
    }

    fun finishStop(chat: SampleChat) {
        sent
            .filter { it.chat === chat && it.state == "dispatching" && it.cancelRequested }
            .forEach { it.state = "cancelled" }
        end(chat, "cancelled")
        cloud.status(chat, LiveState.Idle)
    }

    /** The workspace of [chat] didn't start for what waits. */
    fun drop(chat: SampleChat) {
        for (prompt in sent.filter { it.chat === chat && it.state == "queued" }) {
            prompt.state = "cancelled"
            prompt.hasNotStarted = true
        }
    }

    /** The session goes on from before a message, and nothing that was sent until now counts any more. */
    fun takeOut(
        workspace: SampleWorkspace,
        body: JsonObject,
    ): JsonObject {
        val id = body.requiredString("chatId")
        val from = body.requiredString("fromMsgId")
        if (!workspace.historyReplacement) {
            throw SampleRefusal(400, "CLOUD_V2_UNSUPPORTED", "This operation is not available in cloud workspaces yet.")
        }
        val chat =
            workspace.chats.find { it.id == id }
                ?: throw SampleRefusal(NOT_FOUND, "WORKSPACE_NOT_FOUND", "This conversation is unavailable.")
        val expected = body["expectedHistory"] as? JsonObject
        if (expected != null && !chat.checkCut(from, expected, sent.count { it.chat === chat })) {
            return buildJsonObject { put("removed", 0) }
        }
        stop(chat)
        val removed = chat.takeOut(from, epoch = chat.epoch, feed = workspace.feed)
        if (removed > 0) cloud.replaced(chat)
        return buildJsonObject { put("removed", removed) }
    }

    /** The agent of [chat] is free, so what it worked on is over and the next message begins. */
    fun finished(chat: SampleChat) {
        end(chat, "completed")
        goOn(chat)
    }

    private fun end(
        chat: SampleChat,
        state: String,
    ) {
        for (prompt in sent.filter { it.chat === chat && it.state == "accepted" }) {
            prompt.state = state
            if (!prompt.isSteer) cloud.say(chat, prompt.message(turn = state))
        }
    }

    /** What waits goes to the agent of [chat] if it can take it. */
    fun goOn(chat: SampleChat) {
        if (cloud.workspaces.first { chat in it.chats }.state != WorkspaceState.Running) return
        val waiting = sent.filter { it.chat === chat && it.state == "queued" }
        val turn = sent.lastOrNull { it.chat === chat && it.state == "accepted" && !it.isSteer }
        val next = if (chat.state == LiveState.Idle) waiting.firstOrNull() else waiting.firstOrNull { it.isSteer }
        if (next == null) return
        next.state = "accepted"
        if (chat.state == LiveState.Idle) {
            cloud.say(chat, next.message(turn = "running"))
            cloud.status(chat, LiveState.Working)
        } else {
            cloud.say(
                chat,
                next.message(joins = turn?.id ?: "turn"),
            )
        }
        cloud.onTurn(chat)
    }

    private fun Prompt.message(
        turn: String? = null,
        joins: String? = null,
    ): SampleMessage {
        val bubble = body["bubble"] as? JsonObject
        return SampleMessages.person(
            shown,
            id,
            turn,
            joins,
            attachments,
            retryText = bubble?.text("retryText"),
            segments = bubble?.get("segments"),
            autoAction = bubble?.text("autoAction"),
        )
    }

    private fun SampleWorkspace.chat(id: String?) =
        chats.find { it.id == id } ?: throw SampleRefusal(NOT_FOUND, "chat_not_found")

    private fun receipt(
        workspace: SampleWorkspace,
        prompt: Prompt,
    ) = buildJsonObject {
        put("workspaceId", workspace.id)
        put("chatId", prompt.chat.id)
        put("userMessageId", prompt.id)
        put("sequence", "${prompt.sequence}")
        put("epoch", "${prompt.epoch}")
        put("acceptedAt", prompt.acceptedAt)
        put("workspaceState", prompt.workspaceState.name.lowercase())
    }

    private companion object {
        const val NOT_FOUND = 404
        const val CONFLICT = 409
    }
}

/** How the turn that a message began is getting on, as the server writes it into that message. */
internal fun JsonObjectBuilder.putTurn(
    status: String,
    endedAt: Long,
) = putJsonObject("turnSummary") {
    put("status", status)
    put("agentId", "claude")
    if (status != "running") put("endedAt", endedAt)
}
