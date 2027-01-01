package build.zeros.android.cloud

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import java.util.UUID

/** One entry of a session. Its [payload] is made when the server stores it, because the time is part of it. */
internal class SampleMessage(
    val id: String,
    val kind: String,
    val permission: JsonObject? = null,
    val result: JsonObject? = null,
    val contextFull: Boolean = false,
    val payload: (createdAt: Long) -> JsonObject,
)

/**
 * Messages in the shape that the server stores them. The same `id` again changes a message, as an agent does while it
 * writes.
 */
internal object SampleMessages {
    /** What the person wrote. */
    fun person(
        text: String,
        id: String = newId(),
        /** How the turn is getting on that it began: `running`, `completed`, `failed` or `cancelled`. */
        turn: String? = null,
        /** The message that began the turn it was sent into. */
        joins: String? = null,
        /** The files that went along. */
        attachments: JsonElement? = null,
        retryText: String? = null,
        segments: JsonElement? = null,
        autoAction: String? = null,
    ) = text(id, "user", text) {
        if (joins != null) put("steeredTurnId", joins)
        if (retryText != null) put("retryText", retryText)
        if (segments != null) put("segments", segments)
        if (attachments != null) put("attachments", attachments)
        if (autoAction != null) put("autoAction", autoAction)
        if (turn != null) putTurn(turn, System.currentTimeMillis())
    }

    fun agent(
        text: String,
        id: String = newId(),
    ) = text(id, "agent", text)

    fun thought(
        text: String,
        id: String = newId(),
    ) = text(id, "thought", text)

    fun reading(
        path: String,
        id: String = newId(),
        isDone: Boolean = true,
    ) = tool(id, "read", "Reading $path", status = if (isDone) "completed" else "in_progress") {
        putJsonObject("rawInput") { put("file_path", path) }
    }

    /** Changes [path] from [line] on. Each of [lines] starts with a space, "-" or "+", as in a patch. */
    fun editing(
        path: String,
        patch: String,
    ) = tool(newId(), "edit", "Editing $path") {
        putJsonObject("rawInput") {
            put("file_path", path)
            put("patch", patch)
        }
    }

    fun editing(
        path: String,
        line: Int,
        vararg lines: String,
        id: String = newId(),
    ): SampleMessage {
        val before = lines.filter { !it.startsWith("+") }
        val after = lines.filter { !it.startsWith("-") }
        return tool(id, "edit", "Editing $path") {
            putJsonObject("rawInput") {
                put("file_path", path)
                put("old_string", before.joinToString("\n") { it.drop(1) })
                put("new_string", after.joinToString("\n") { it.drop(1) })
            }
            putJsonObject("rawOutput") {
                putJsonArray("structuredPatch") {
                    addJsonObject {
                        put("oldStart", line)
                        put("oldLines", before.size)
                        put("newStart", line)
                        put("newLines", after.size)
                        putJsonArray("lines") { lines.forEach { add(JsonPrimitive(it)) } }
                    }
                }
            }
        }
    }

    fun running(
        command: String,
        description: String,
        output: String,
        id: String = newId(),
        isDone: Boolean = true,
    ) = tool(id, "execute", "Running $command", if (isDone) "completed" else "in_progress") {
        putJsonObject("rawInput") {
            put("command", command)
            put("description", description)
        }
        if (isDone) {
            putJsonObject("rawOutput") {
                put("stdout", output)
                put("exitCode", 0)
            }
        } else {
            put("rawOutput", output)
        }
    }

    /** A command that failed, with what it said. */
    fun failing(
        command: String,
        description: String,
        error: String,
        id: String = newId(),
    ) = tool(id, "execute", "Running $command", status = "failed") {
        putJsonObject("rawInput") {
            put("command", command)
            put("description", description)
        }
        putJsonObject("rawOutput") {
            put("stderr", error)
            put("exitCode", 1)
        }
    }

    /** Another agent with a [task] of its own. It works until it has a [report]. */
    fun helping(
        name: String,
        task: String,
        report: String? = null,
        id: String = newId(),
    ) = tool(id, "subagent", "Agent", status = if (report == null) "in_progress" else "completed") {
        putJsonObject("rawInput") {
            put("description", name)
            put("prompt", task)
        }
        if (report != null) {
            putJsonArray("content") {
                addJsonObject {
                    put("type", "content")
                    putJsonObject("content") {
                        put("type", "text")
                        put("text", report)
                    }
                }
            }
        }
    }

    /** Why the turn that the message [turn] began has failed: `model-unavailable`, `rate-limited` and so on. */
    fun failure(
        turn: String,
        reason: String?,
    ) = "notice-failure:$turn".let { id ->
        SampleMessage(id, "error_notice") { createdAt ->
            buildJsonObject {
                put("id", id)
                put("kind", "error_notice")
                put("severity", "error")
                put("message", "The agent could not complete this request.")
                put("recoverable", false)
                if (reason != null) {
                    putJsonObject("cloud") {
                        put("source", "provider")
                        put("provider", "claude")
                        put("reason", reason)
                    }
                }
                putJsonObject("turnFailure") {
                    put("turnId", turn)
                    put("kind", "protocol-error")
                }
                put("createdAt", createdAt)
            }
        }
    }

    /** The question or the plan in [request] with what the person said to it. Null for all else that an agent asks. */
    fun settled(
        request: JsonObject,
        outcome: JsonObject,
        result: JsonObject? = null,
    ): SampleMessage? {
        val questions = (request["questions"] as? JsonArray)?.map { it.jsonObject }
        val call = request["toolCall"]?.jsonObject
        return when {
            questions != null -> {
                val callId = request.text("toolCallId") ?: request.requiredString("questionId")
                tool("tool-$callId", "question", "Question", callId = callId, result = result) {
                    putJsonObject("rawInput") { put("questions", JsonArray(questions)) }
                    putJsonObject("rawOutput") {
                        putJsonObject("zerosQuestion") {
                            if (outcome.text("outcome") == "declined") {
                                put("outcome", "declined")
                            } else {
                                val isAnswered = outcome.text("outcome") == "answered"
                                put("outcome", if (isAnswered) "answered" else "skipped")
                                putAnswers(
                                    questions,
                                    (outcome["answers"] as? JsonArray).orEmpty().map { it.jsonObject },
                                )
                            }
                        }
                    }
                }
            }

            call?.text("title") == "ExitPlanMode" -> {
                val isApproved = outcome.text("optionId").orEmpty().startsWith("allow")
                val status = if (isApproved) "completed" else "failed"
                val callId = call.requiredString("toolCallId")
                tool("tool-$callId", "switch_mode", "ExitPlanMode", status, callId, result) {
                    put("rawInput", call.getValue("rawInput"))
                    putJsonObject("rawOutput") { put("message", if (isApproved) "Approved" else "Denied") }
                }
            }

            else -> {
                null
            }
        }
    }

    private fun JsonObjectBuilder.putAnswers(
        questions: List<JsonObject>,
        answers: List<JsonObject>,
    ) = putJsonArray("answers") {
        for (question in questions) {
            val answer = answers.find { it.text("questionId") == question.text("id") }
            val chosen = (answer?.get("selectedOptionIds") as? JsonArray).orEmpty().map { it.jsonPrimitive.content }
            val options = (question["options"] as? JsonArray).orEmpty().map { it.jsonObject }
            val labels = options.filter { it.text("id") in chosen }.mapNotNull { it.text("label") }
            addJsonObject {
                put("prompt", question.text("prompt"))
                put("value", (labels + listOfNotNull(answer?.text("freeText"))).joinToString(", "))
            }
        }
    }

    /** The agent lost its connection to the model and tries again. */
    fun retrying(id: String = newId()) =
        SampleMessage(id, "error_notice") { createdAt ->
            buildJsonObject {
                put("id", id)
                put("kind", "error_notice")
                put("severity", "warning")
                put("code", "api_retry")
                put("message", "The connection was lost. Trying again.")
                put("recoverable", true)
                put("createdAt", createdAt)
            }
        }

    /** The same said or done by the [helper], not by the agent of the session. */
    fun SampleMessage.by(helper: SampleMessage) =
        SampleMessage(id, kind) { createdAt ->
            JsonObject(payload(createdAt) + ("parentToolId" to JsonPrimitive("call-${helper.id}")))
        }

    private fun text(
        id: String,
        role: String,
        text: String,
        fields: JsonObjectBuilder.() -> Unit = {},
    ) = SampleMessage(id, "text") { createdAt ->
        buildJsonObject {
            put("id", id)
            put("kind", "text")
            put("role", role)
            put("text", text)
            put("createdAt", createdAt)
            fields()
        }
    }

    fun partialEdit() =
        tool(newId(), "edit", "Editing Partial.kt") {
            putJsonObject("rawInput") { put("path", "Partial.kt") }
            putJsonObject("rawOutput") {
                putJsonObject("value") {
                    put("linesAdded", 55)
                    put("linesRemoved", 2)
                    put("diffString", "@@ -1,2 +1,55 @@\n-old\n+new")
                }
            }
        }

    fun runningTask() =
        tool("preview", "background_task", "Local server", "in_progress") {
            putJsonObject("rawInput") {
                put("taskId", "preview")
                put("taskType", "local_bash")
                put("command", "pnpm dev")
            }
        }

    private fun tool(
        id: String,
        toolKind: String,
        title: String,
        status: String = "completed",
        callId: String = "call-$id",
        result: JsonObject? = null,
        fields: JsonObjectBuilder.() -> Unit,
    ) = SampleMessage(id, "tool", result = result) { createdAt ->
        buildJsonObject {
            put("id", id)
            put("kind", "tool")
            put("toolCallId", callId)
            put("toolKind", toolKind)
            put("title", title)
            put("status", status)
            fields()
            put("createdAt", createdAt)
            val updated = if (status == "in_progress") createdAt else createdAt + TOOL_TIME
            put("updatedAt", updated)
            if (status != "in_progress") put("settledAt", updated)
        }
    }

    private fun newId() = UUID.randomUUID().toString()

    /** In milliseconds. */
    private const val TOOL_TIME = 1_000
}
