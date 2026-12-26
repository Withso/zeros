package build.zeros.core.asks

import build.zeros.core.WireJson
import build.zeros.core.link.LinkFrame
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.time.Instant
import kotlin.test.assertIs

internal const val CHAT = "chat-1"

/** When the server sent the frames, 15 minutes before they are over. */
internal const val SENT = 1_798_314_100_000L
internal val NOW: Instant = Instant.ofEpochMilli(SENT)
internal val END: Instant = Instant.ofEpochMilli(1_798_315_000_000)

internal fun json(text: String): JsonObject = WireJson.parseToJsonElement(text.trimIndent()) as JsonObject

/** [request] without the wrapping, with one thing replaced that has to be there. */
internal fun changed(
    request: String,
    old: String,
    new: String,
): String {
    val flat = json(request).toString()
    require(old in flat) { "$old isn't in $flat" }
    return flat.replaceFirst(old, new)
}

/** The frames of a workspace, around what an agent asks. */
internal object Frames {
    fun question(
        request: String,
        agent: String = "claude",
        chat: String = CHAT,
        sentAt: Long = SENT,
    ): JsonObject {
        val asked = json(request)
        return JsonObject(
            json(
                """{"id":"f1","source":"engine","timestamp":$sentAt,"type":"AGENT_QUESTION_REQUEST","agentId":"$agent",
                "chatId":"$chat"}""",
            ) + mapOf("questionId" to asked.getValue("questionId"), "request" to asked),
        )
    }

    fun permission(
        request: String,
        agent: String = "codex",
        id: String = "2b7e",
        chat: String = CHAT,
    ): JsonObject =
        JsonObject(
            json(
                """{"id":"f5","source":"engine","timestamp":$SENT,"type":"AGENT_PERMISSION_REQUEST","agentId":"$agent",
                "chatId":"$chat","permissionId":"$id"}""",
            ) + ("request" to json(request)),
        )

    /** What Claude's driver makes of a tool it isn't sure about. */
    fun claude(
        title: String,
        input: String,
        workspace: String? = "Allow for this workspace",
        id: String = "2b7e",
        toolCallId: String = "c0de",
        native: String = "toolu_$id",
    ): JsonObject {
        val project =
            workspace?.let { """{"optionId":"allow_project","name":"$it","kind":"allow_always_project"},""" }.orEmpty()
        return permission(
            """{"sessionId":"exec-1","executionId":"exec-1","nativeRequestId":"$native","toolCall":{"toolCallId":
            "$toolCallId","nativeToolCallId":"$native","title":"$title","kind":"other","rawInput":$input,
            "status":"pending"},"options":[{"optionId":"allow_once","name":"Allow once","kind":"allow_once"},
            {"optionId":"allow_always","name":"Allow for this chat","kind":"allow_always"},$project
            {"optionId":"reject_once","name":"Deny","kind":"reject_once"}]}""",
            agent = "claude",
            id = id,
        )
    }

    fun plan(
        id: String = "2b7e",
        text: String = "# Add the change",
    ): JsonObject =
        permission(
            """{"sessionId":"exec-1","executionId":"exec-1","nativeRequestId":"toolu_$id","allowLocalPolicies":false,
            "toolCall":{"toolCallId":"plan-$id","title":"ExitPlanMode","kind":"switch_mode","status":"pending",
            "rawInput":{"plan":"$text"}},"options":[{"optionId":"allow_once","name":"Allow once","kind":"allow_once"},
            {"optionId":"reject_once","name":"Deny","kind":"reject_once"}]}""",
            agent = "claude",
            id = id,
        )

    /** Codex asks and goes on. */
    fun aside(id: String = "a51d"): JsonObject =
        question(
            """{"sessionId":"exec-1","executionId":"exec-1","questionId":"$id","toolCallId":"$id","nativeRequestId":
            "async:1:$id","source":"native_dialog","blocking":false,"expiresAt":1798315000000,"questions":[{"id":"q0",
            "prompt":"Should the old loader stay for idle rows?","multiSelect":false,"allowOther":true,"options":[
            {"id":"option-0","label":"Yes, keep it"},{"id":"option-1","label":"No, remove it"}],
            "defaultOptionIds":["option-0"]}]}""",
            agent = "codex",
        )

    /** A change of one step, as the worker tells it before it settles an ask. */
    fun step(
        toolCallId: String,
        fields: String,
        kind: String = "tool_call_update",
        chat: String = CHAT,
    ): JsonObject =
        json(
            """{"id":"f8","source":"engine","timestamp":$SENT,"type":"AGENT_SESSION_UPDATE","agentId":"codex",
            "chatId":"$chat","executionId":"exec-1","notification":{"sessionId":"exec-1","executionId":"exec-1",
            "update":{"sessionUpdate":"$kind","toolCallId":"$toolCallId",$fields}}}""",
        )

    fun read(
        frame: JsonObject,
        changes: Map<String, List<FileChange>> = emptyMap(),
        now: Instant = NOW,
    ): AskFrame? = AskFrame.of(LinkFrame(frame.text("type").orEmpty(), frame), CHAT, now) { changes[it].orEmpty() }

    fun asked(
        frame: JsonObject,
        changes: Map<String, List<FileChange>> = emptyMap(),
    ): AskFrame.Asked = assertIs<AskFrame.Asked>(read(frame, changes))

    /** Every frame that is like [frame] but for one thing: a field is missing, or something else stands there. */
    fun broken(frame: JsonElement): Sequence<JsonElement> =
        sequence {
            when (frame) {
                is JsonObject -> {
                    for ((name, value) in frame) {
                        yield(JsonObject(frame - name))
                        for (other in ODD) yield(JsonObject(frame + (name to other)))
                        for (inner in broken(value)) yield(JsonObject(frame + (name to inner)))
                    }
                }

                is JsonArray -> {
                    for ((index, value) in frame.withIndex()) {
                        for (inner in broken(value)) {
                            yield(JsonArray(frame.toMutableList().also { it[index] = inner }))
                        }
                    }
                    yield(JsonArray(frame + frame))
                    yield(JsonArray(frame + ODD))
                }

                else -> {}
            }
        }

    private val ODD =
        listOf(
            JsonNull,
            JsonPrimitive(""),
            JsonPrimitive("something new"),
            JsonPrimitive(-1),
            JsonPrimitive(9e300),
            JsonPrimitive(true),
            JsonPrimitive(false),
            JsonArray(emptyList()),
            JsonObject(emptyMap()),
        )
}
