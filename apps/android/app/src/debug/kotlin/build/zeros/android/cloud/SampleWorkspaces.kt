package build.zeros.android.cloud

import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import java.time.Instant

/** The person who is signed in. */
internal object SampleAccount {
    const val ID = "11111111-1111-4111-8111-111111111111"
    const val EMAIL = "ada@example.invalid"
    const val ORGANIZATION = "22222222-2222-4222-8222-222222222222"

    /** The same person and sign-in at the sign-in provider. */
    const val SUBJECT = "user_sample"
    const val SESSION = "session_sample"

    /** `GET /v1/me`. */
    val me: JsonObject =
        buildJsonObject {
            putJsonObject("user") {
                put("id", ID)
                put("email", EMAIL)
                put("displayName", "Ada")
                put("avatarUrl", JsonNull)
            }
            putJsonArray("organizations") {
                addJsonObject {
                    put("id", ORGANIZATION)
                    put("slug", "zeros")
                    put("name", "Zeros")
                    put("logo", JsonNull)
                    put("role", "member")
                    put("isPersonal", false)
                    putJsonObject("workspaceCapabilities") {
                        put("local", true)
                        put("cloud", true)
                    }
                    put("seat", "pro")
                }
            }
        }
}

/** A workspace as the server has it. */
internal class SampleWorkspace(
    val id: String,
    val number: Int,
    val name: String,
    /** With its owner. */
    val repository: String,
    val branch: String,
    var state: WorkspaceState,
    val createdAt: Instant,
    /** The one that opens first comes first. */
    val chats: List<SampleChat>,
    /** The number of its open one. */
    val pullRequest: Int? = null,
    /** Someone else's, which this account follows and can only read. */
    val isViewOnly: Boolean = false,
) {
    var updatedAt: Instant = chats.maxOf { it.updatedAt }

    fun document(): JsonObject =
        buildJsonObject {
            put("id", id)
            put("organizationId", SampleAccount.ORGANIZATION)
            val creator = if (isViewOnly) COLLEAGUE else SampleAccount.ID
            put("creatorUserId", creator)
            put("createdByUserId", creator)
            put("number", number)
            put("title", JsonNull)
            put("name", name)
            put("repository", repository)
            put("branch", branch)
            put("baseBranch", "main")
            put("placement", "cloud")
            put("version", 2)
            put("state", state.name.lowercase())
            put("errorCode", JsonNull)
            put("activeAt", "$updatedAt")
            put("archivedAt", JsonNull)
            put("createdAt", "$createdAt")
            put("updatedAt", "$updatedAt")
            if (pullRequest == null) put("github", JsonNull) else putJsonObject("github") { put(pullRequest) }
            put("teamSharing", 1)
            put("following", isViewOnly)
            put("pinned", false)
            put("readOnly", isViewOnly)
            put("canManage", !isViewOnly)
            putJsonObject("capabilities") {
                listOf("design", "browser", "terminal", "files", "git").forEach { put(it, true) }
                put("simulators", false)
                putJsonArray("agents") { listOf("codex", "claude", "cursor").forEach { add(JsonPrimitive(it)) } }
                put("promptOutbox", 1)
            }
        }

    private fun JsonObjectBuilder.put(pullRequest: Int) {
        put("branch", branch)
        put("baseBranch", "main")
        put("headSha", JsonNull)
        put("prNumber", pullRequest)
        put("prState", "open")
        put("prUrl", "https://github.com/$repository/pull/$pullRequest")
    }

    private companion object {
        const val COLLEAGUE = "33333333-3333-4333-8333-333333333333"
    }
}

/** One session of a workspace. It counts its revisions as the server does: one for everything that is stored at once. */
internal class SampleChat(
    val id: String,
    val title: String,
    private val startedAt: Instant,
    messages: List<SampleMessage>,
    val agentId: String = "claude",
) {
    private class Row(
        val message: SampleMessage,
        val createdAt: Long,
        /** When it changed last. */
        val revision: Long,
    ) {
        val isFromPerson: Boolean
            get() = message.kind == "text" && message.payload(createdAt)["role"]?.jsonPrimitive?.content == "user"
    }

    private val rows = mutableListOf<Row>()
    var revision = 0L
        private set
    var updatedAt = startedAt
        private set

    var state = LiveState.Idle
        private set
    var stateRevision = 0L
        private set

    init {
        messages.forEachIndexed { index, message -> store(listOf(message), startedAt.plusSeconds(index * PACE)) }
    }

    fun store(
        messages: List<SampleMessage>,
        at: Instant,
    ) {
        revision++
        updatedAt = at
        for (message in messages) {
            val place = rows.indexOfFirst { it.message.id == message.id }
            if (place < 0) {
                rows += Row(message, at.toEpochMilli(), revision)
            } else {
                rows[place] = Row(message, rows[place].createdAt, revision)
            }
        }
    }

    fun become(state: LiveState) {
        this.state = state
        stateRevision++
    }

    fun summary(): JsonObject =
        buildJsonObject {
            put("id", id)
            put("agentId", agentId)
            put("title", title)
            put("createdAt", startedAt.toEpochMilli())
            put("updatedAt", updatedAt.toEpochMilli())
            putJsonObject("historyCache") {
                put("revision", revision)
                put("messageCount", rows.size)
            }
        }

    /** The messages from [from] until [to], of which the server never gives more than there are. */
    fun range(
        from: Int,
        to: Int,
    ): JsonObject {
        val end = to.coerceIn(0, rows.size)
        val start = from.coerceIn(0, end)
        return buildJsonObject {
            put("revision", revision)
            put("messageCount", rows.size)
            put("fromIndex", start)
            put("toIndex", end)
            putRows(start until end)
            val opening = rows.take(start).indexOfLast { it.isFromPerson }
            if (start < end && opening >= 0 && !rows[start].isFromPerson) put("turnOpening", stored(rows[opening]))
        }
    }

    fun since(from: Long): JsonObject =
        buildJsonObject {
            val changed = rows.indices.filter { rows[it].revision > from }
            val resync = from > revision || changed.size > LARGEST_CHANGE
            put("resync", resync)
            put("revision", revision)
            put("messageCount", rows.size)
            if (!resync) {
                put("fromRevision", from)
                putRows(changed)
            }
        }

    private fun JsonObjectBuilder.putRows(places: Iterable<Int>) {
        putJsonArray("rows") { places.forEach { add(JsonObject(stored(rows[it]) + ("index" to JsonPrimitive(it)))) } }
    }

    private fun stored(row: Row): JsonObject =
        buildJsonObject {
            put("msgId", row.message.id)
            put("kind", row.message.kind)
            put("payload", "${row.message.payload(row.createdAt)}")
            put("createdAt", row.createdAt)
        }

    private companion object {
        /** In seconds, between two messages. */
        const val PACE = 4L
        const val LARGEST_CHANGE = 500
    }
}
