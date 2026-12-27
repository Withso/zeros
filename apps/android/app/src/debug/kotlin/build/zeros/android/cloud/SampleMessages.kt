package build.zeros.android.cloud

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import java.util.UUID

/** One entry of a session. Its [payload] is made when the server stores it, because the time is part of it. */
internal class SampleMessage(
    val id: String,
    val kind: String,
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
    ) = text(id, "user", text)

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
    ) = tool(id, "read", "Reading $path") { putJsonObject("rawInput") { put("file_path", path) } }

    /** Changes [path] from [line] on. Each of [lines] starts with a space, "-" or "+", as in a patch. */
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
    ) = tool(id, "execute", "Running $command") {
        putJsonObject("rawInput") {
            put("command", command)
            put("description", description)
        }
        putJsonObject("rawOutput") {
            put("stdout", output)
            put("exitCode", 0)
        }
    }

    private fun text(
        id: String,
        role: String,
        text: String,
    ) = SampleMessage(id, "text") { createdAt ->
        buildJsonObject {
            put("id", id)
            put("kind", "text")
            put("role", role)
            put("text", text)
            put("createdAt", createdAt)
        }
    }

    private fun tool(
        id: String,
        toolKind: String,
        title: String,
        fields: JsonObjectBuilder.() -> Unit,
    ) = SampleMessage(id, "tool") { createdAt ->
        buildJsonObject {
            put("id", id)
            put("kind", "tool")
            put("toolCallId", "call-$id")
            put("toolKind", toolKind)
            put("title", title)
            put("status", "completed")
            fields()
            put("createdAt", createdAt)
            put("updatedAt", createdAt + TOOL_TIME)
            put("settledAt", createdAt + TOOL_TIME)
        }
    }

    private fun newId() = UUID.randomUUID().toString()

    /** In milliseconds. */
    private const val TOOL_TIME = 1_000
}
