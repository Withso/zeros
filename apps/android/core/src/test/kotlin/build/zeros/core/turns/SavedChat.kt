package build.zeros.core.turns

import build.zeros.core.chat.Message
import build.zeros.core.chat.Transcript
import build.zeros.core.chat.TurnOpening
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** A session as the server keeps it. [onChange] runs after each thing that happens, as a phone would see it. */
internal class SavedChat(
    private val onChange: (SavedChat) -> Unit = {},
) {
    val messages = mutableListOf<Message>()
    private var clock = 1_790_000_000_000L
    private var turn = ""

    fun transcript(from: Int = 0): Transcript {
        val rows = messages.drop(from)
        val isInTurn = from > 0 && rows.isNotEmpty() && !rows.first().beginsTurn
        val opening = messages.take(from).lastOrNull { it.beginsTurn }?.takeIf { isInTurn }
        return Transcript(
            revision = clock,
            messageCount = messages.size,
            messages = rows,
            opening = opening?.let { TurnOpening(it.id, it.kind, it.payload, it.createdAt) },
            historyState = null,
        )
    }

    private val Message.beginsTurn get() = "\"turnSummary\"" in payload

    private fun save(
        id: String,
        kind: String = "text",
        fields: JsonObjectBuilder.() -> Unit,
    ): String {
        clock += 1000
        val place = messages.indexOfFirst { it.id == id }
        val createdAt = messages.getOrNull(place)?.createdAt ?: clock
        val payload =
            buildJsonObject {
                put("id", id)
                put("kind", kind)
                put("createdAt", createdAt)
                put("updatedAt", clock)
                fields()
            }
        val index = if (place < 0) messages.size else place
        val message = Message(index, id, kind, payload.toString(), createdAt)
        if (place < 0) messages += message else messages[place] = message
        onChange(this)
        return id
    }

    private fun saveTurn(
        text: String,
        status: String,
        begunAt: Long,
    ) = save(turn) {
        put("role", "user")
        put("text", text)
        putJsonObject("turnSummary") {
            put("startedAt", begunAt)
            put("status", status)
            put("agentId", "claude")
            if (status != "running") put("endedAt", clock)
            putJsonObject("run") {
                put("model", "claude-opus-5-6[1m]")
                put("effort", "high")
            }
        }
    }

    /** One turn with all that happens in it. */
    fun turn(
        text: String,
        status: String = "completed",
        happens: SavedChat.() -> Unit,
    ) {
        turn = "turn-${messages.size}"
        val begunAt = clock
        saveTurn(text, "running", begunAt)
        happens()
        saveTurn(text, status, begunAt)
    }

    fun adds(text: String) {
        val id = "steer-${messages.size}"
        save(id) {
            put("role", "user")
            put("text", text)
            put("steeredTurnId", turn)
        }
    }

    /** The words come in three parts. */
    fun says(
        text: String,
        parent: String? = null,
        id: String = "say-${messages.size}",
    ) {
        for (end in listOf(text.length / 3, text.length / 2, text.length)) {
            save(id) {
                put("role", "agent")
                put("text", text.take(maxOf(1, end)))
                put("messageId", "m-$id")
                parent?.let { put("parentToolId", it) }
            }
        }
    }

    fun thinks(text: String) {
        val id = "think-${messages.size}"
        save(id) {
            put("role", "thought")
            put("text", text)
        }
    }

    /** It runs first, and then it is over. */
    fun calls(
        kind: String,
        title: String,
        vararg input: Pair<String, String>,
        parent: String? = null,
        status: String = "completed",
        output: String? = null,
    ) {
        val id = begins(kind, title, *input, parent = parent)
        ends(id, kind, title, *input, parent = parent, status = status, output = output)
    }

    fun begins(
        kind: String,
        title: String,
        vararg input: Pair<String, String>,
        parent: String? = null,
        id: String = "tool-${messages.size}",
    ) = saveCall(id, kind, title, "in_progress", input.toMap(), parent, null)

    fun ends(
        id: String,
        kind: String,
        title: String,
        vararg input: Pair<String, String>,
        parent: String? = null,
        status: String = "completed",
        output: String? = null,
    ) {
        saveCall(id, kind, title, status, input.toMap(), parent, output)
    }

    private fun saveCall(
        id: String,
        kind: String,
        title: String,
        status: String,
        input: Map<String, String>,
        parent: String?,
        output: String?,
    ) = save(id, "tool") {
        put("toolCallId", "call-$id")
        put("title", title)
        put("toolKind", kind)
        put("status", status)
        put("rawInput", JsonObject(Story.fields(*input.toList().toTypedArray())))
        parent?.let { put("parentToolId", it) }
        output?.let { put("rawOutput", it) }
        if (status != "in_progress") put("settledAt", clock)
    }

    /** From a newer version. */
    fun saysSomethingNew() {
        save("new-${messages.size}", "hologram") { put("depth", 3) }
    }

    /** A morning's work: with searches, edits, tests, helpers, a preview, a full memory and another model. */
    fun work() {
        turn("The working rows still use the agent puzzle. Can you use the run stream?") {
            thinks("The rows are drawn in two places, so I look at both.")
            calls("search", "Grep", "pattern" to "style: .agent")
            calls("read", "Read", "file_path" to "ios/ActivityLead.swift")
            says("Both places use the **same** view, so one change is enough.\n\n- `ActivityLead`\n- `PuzzleGlyph`")
            calls(
                "edit",
                "Edit",
                "file_path" to "ios/ActivityLead.swift",
                "old_string" to "agent",
                "new_string" to "run",
            )
            calls("execute", "Bash", "command" to "pnpm lint:ios", status = "failed", output = "exit 1")
            calls("edit", "Edit", "file_path" to "ios/ActivityLead.swift", "old_string" to "let a", "new_string" to "a")
            adds("and make the snapshots again")
            calls("execute", "Bash", "command" to "pnpm lint:ios")
            says("Done. Working rows now use the run stream.")
        }
        turn("Check that Android has the same rows") {
            calls("read", "Read", "file_path" to "android/HomeRow.kt")
            says("I'll let two helpers compare them.")
            val rows = arrayOf("description" to "Check the rows", "prompt" to "Compare the rows.")
            val time = arrayOf("description" to "Check the timing", "prompt" to "Compare the timing.")
            val first = begins("subagent", "Agent", *rows)
            val second = begins("subagent", "Agent", *time)
            calls("read", "Read", "file_path" to "android/HomeSizes.kt", parent = "call-$first")
            calls("execute", "Bash", "command" to "pnpm test:ios")
            says("The mark is 16 high on both.", parent = "call-$first")
            ends(first, "subagent", "Agent", *rows, output = "The mark is 16 high on both.")
            ends(second, "subagent", "Agent", *time, status = "failed", output = "Couldn't find the folder")
            thinks("One of them failed, but the other says enough.")
            says("Android has the same rows.")
        }
        calls("harness_switch", "Switched to Sonnet 5.6", "toAgentId" to "claude", "toModel" to "claude-sonnet-5-6")
        turn("Start the preview") {
            calls("compaction", "Compacting", "trigger" to "auto")
            calls("execute", "Bash", "command" to "pnpm dev")
            begins("background_task", "pnpm dev", "taskId" to "t${messages.size}", "command" to "pnpm dev")
            saysSomethingNew()
            saysSomethingNew()
            calls("mcp", "Created an issue in Linear", "name" to "create_issue")
            says("The preview runs.")
        }
        turn("Stop", status = "cancelled") {
            calls("execute", "Bash", "command" to "pnpm build", status = "failed")
        }
    }
}
