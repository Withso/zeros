package build.zeros.android.cloud

import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import kotlinx.serialization.json.JsonElement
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
    const val COLLEAGUE = "33333333-3333-4333-8333-333333333333"

    /** The same person and sign-in at the sign-in provider. */
    const val SUBJECT = "user_sample"
    const val SESSION = "session_sample"

    /** `GET /v1/organizations/{id}/members`. */
    val members: JsonObject =
        buildJsonObject {
            putJsonArray("members") {
                for ((id, name) in listOf(ID to "Ada", COLLEAGUE to "Maya")) {
                    addJsonObject {
                        put("id", id)
                        put("email", "${name.lowercase()}@example.invalid")
                        put("display_name", name)
                    }
                }
            }
        }

    /** `GET /v1/me`, of someone who is also in the organizations with these IDs. */
    fun me(vararg others: String): JsonObject =
        buildJsonObject {
            putJsonObject("user") {
                put("id", ID)
                put("email", EMAIL)
                put("displayName", "Ada")
                put("avatarUrl", JsonNull)
            }
            putJsonArray("organizations") {
                for (id in listOf(ORGANIZATION, *others)) {
                    addJsonObject {
                        put("id", id)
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
    var createdAt: Instant,
    /** The one that opens first comes first. */
    var chats: List<SampleChat>,
    /** The number of its open one. */
    val pullRequest: Int? = null,
    /** Someone else's, which this account follows and can only read. */
    val isViewOnly: Boolean = false,
    /** By path, the words in each. */
    val files: Map<String, String> = emptyMap(),
) {
    private var writer: Boolean? = null
    var canWrite: Boolean
        get() = writer ?: !isViewOnly
        set(value) {
            writer = value
        }

    var feed = SampleFeed()
    var historyReplacement = true
    var supportsCutRevision = false

    val creatorId: String get() = if (isViewOnly) SampleAccount.COLLEAGUE else SampleAccount.ID

    var updatedAt: Instant = chats.maxOfOrNull { it.updatedAt } ?: createdAt

    /** Why it failed. */
    var errorCode: String? = null

    /** The newest commit of each repository, for a workspace of several. */
    var repositories: Map<String, String> = emptyMap()

    /** What is different about it, by the name of the field. */
    val fields = mutableMapOf<String, JsonElement>()
    val setups = mutableMapOf<String, JsonObject>()

    val isArchived: Boolean get() = "archivedAt" in fields

    fun document(): JsonObject = JsonObject(basics() + fields)

    private fun basics() =
        buildJsonObject {
            setups[repository]?.let { put("setup", it) }
            putJsonArray("repositories") {
                val folders = mutableSetOf<String>()
                for ((name, commit) in repositories) {
                    val short = name.substringAfter('/')
                    val folder = if (folders.add(short.lowercase())) short else "$short-${name.substringBefore('/')}"
                    addJsonObject {
                        put("repository", name)
                        put("checkoutPath", "/work/$folder")
                        put("branch", branch)
                        put("baseBranch", "main")
                        setups[name]?.let { put("setup", it) }
                        putJsonObject("github") {
                            put(412)
                            put("headSha", commit)
                        }
                    }
                }
            }
            put("id", id)
            put("organizationId", SampleAccount.ORGANIZATION)
            put("creatorUserId", creatorId)
            put("createdByUserId", creatorId)
            put("number", number)
            put("title", JsonNull)
            put("name", name)
            put("repository", repository)
            put("branch", branch)
            put("baseBranch", "main")
            put("placement", "cloud")
            put("version", 2)
            put("state", state.name.lowercase())
            put("errorCode", errorCode)
            put("activeAt", "$updatedAt")
            put("archivedAt", JsonNull)
            put("createdAt", "$createdAt")
            put("updatedAt", "$updatedAt")
            if (pullRequest == null) put("github", JsonNull) else putJsonObject("github") { put(pullRequest) }
            put("teamSharing", 1)
            put("following", isViewOnly)
            put("pinned", false)
            put("readOnly", !canWrite)
            writer?.let {
                put("teamWriting", 1)
                put("canExecute", it)
            }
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
}

/** A command that goes on when the agent is done, and what it has [printed]. */
internal class SampleTask(
    val id: String,
    val name: String,
    val printed: String,
    private val startedAt: Instant = Instant.now(),
) {
    fun document(): JsonObject =
        buildJsonObject {
            put("taskId", id)
            put("name", name)
            put("taskType", "local_bash")
            put("command", name)
            put("startedAt", startedAt.toEpochMilli())
            put("updatedAt", startedAt.toEpochMilli())
        }
}

/** One session of a workspace. It counts its revisions as the server does: one for everything that is stored at once. */
internal class SampleChat(
    val id: String,
    var title: String,
    private val startedAt: Instant,
    messages: List<SampleMessage>,
    val agentId: String = "claude",
    private val sideOf: String? = null,
) {
    var speed: String? = null
    val senders = mutableMapOf<String, String?>()
    private val current = mutableListOf<SampleRow>()
    private var rows = listOf<SampleRow>()
    private var sequence = 0L
    private var resetAt = 0L
    private var replacedAt = 0L
    private var cuts = 0L
    var userRevision = 0L
        private set
    private var before: Int? = null
    private val history get() =
        buildJsonObject {
            put("revision", cuts)
            before?.let { put("beforeEpoch", it.toString()) }
        }

    private var savedHistory = history

    fun window(
        params: JsonObject,
        epoch: String,
        replacement: Boolean,
    ) = SampleWindow(current, params, epoch, sequence, resetAt, history.takeIf { replacement })

    var revision = 0L
        private set
    var updatedAt = startedAt
        private set
    var isArchived = false
    var closedAt: Long? = null

    var state = LiveState.Idle
        private set

    /** What its agent has running behind the answer. */
    var tasks: List<SampleTask> = emptyList()
    var stateRevision = 0L
        private set

    init {
        messages.forEachIndexed { index, message -> store(listOf(message), startedAt.plusSeconds(index * PACE)) }
    }

    fun forgetChangesThrough(number: Long) {
        resetAt = maxOf(resetAt, number)
    }

    fun restart() {
        sequence = 0
        resetAt = 0
        current.forEach { it.sequence = 0 }
    }

    fun store(
        messages: List<SampleMessage>,
        at: Instant,
        next: Long = sequence,
    ) {
        write(messages, at, next)
        if (savedHistory != history) replacedAt = revision + 1
        savedHistory = history
        rows = current.toList()
        revision++
        updatedAt = at
    }

    fun write(
        messages: List<SampleMessage>,
        at: Instant,
        next: Long,
    ) {
        sequence = next
        var rewritten = false
        for (message in messages) {
            val place = current.indexOfFirst { it.message.id == message.id }
            val old = current.getOrNull(place)
            val time = old?.createdAt ?: at.toEpochMilli()
            val changed = old?.let { maxOf(it.updatedAt + 1, at.toEpochMilli()) }
            val row = SampleRow(message, time, revision + 1, sequence, changed)
            if (old != null && row.isFromPerson && old.userText != row.userText) rewritten = true
            if (place < 0) current += row else current[place] = row
        }
        if (rewritten) userRevision++
    }

    val lastQuestion: SampleMessage get() = current.last { it.isFromPerson }.message

    fun checkCut(
        id: String,
        expected: JsonObject,
        sequence: Int,
    ): Boolean {
        if (current.none { it.message.id == id }) return false
        val anchor = current.indexOfFirst { it.message.id == expected.text("lastMsgId") }
        if (expected["revision"] != history["revision"] || anchor < 0 ||
            current.drop(anchor + 1).any { it.isFromPerson } ||
            (expected["userRevision"] ?: JsonPrimitive(0)) != JsonPrimitive(userRevision) ||
            (expected["sequence"] ?: JsonPrimitive("0")) != JsonPrimitive(sequence.toString())
        ) {
            throw SampleRefusal(409, "CHAT_HISTORY_CHANGED")
        }
        return true
    }

    fun takeOut(
        id: String,
        epoch: Int? = null,
        feed: SampleFeed? = null,
    ): Int {
        val from = current.indexOfFirst { it.message.id == id }
        if (from < 0) return 0
        val removed = current.size - from
        current.subList(from, current.size).clear()
        sequence = feed?.removed(this) ?: sequence
        resetAt = sequence
        cuts++
        updatedAt = maxOf(updatedAt.plusMillis(1), Instant.now())
        before = epoch
        return removed
    }

    fun become(state: LiveState) {
        this.state = state
        stateRevision++
    }

    fun workerChat(folder: String): JsonObject =
        buildJsonObject {
            put("id", id)
            put("folder", folder)
            put("composerMode", "code")
            put("composerModeRevision", 0)
            put("agentId", agentId)
            put("agentName", agentId.replaceFirstChar { it.uppercase() })
            put("model", if (agentId == "claude") JsonPrimitive("claude-opus-5-6") else JsonNull)
            put("effort", "high")
            put("permissionMode", "bypass")
            put("lastModeId", JsonNull)
            put("prePlanModeId", JsonNull)
            put("fast", speed == "fast")
            speed?.let { put("speed", it) }
            putJsonArray("additionalDirectories") {}
            put("title", title)
            put("createdAt", startedAt.toEpochMilli())
            put("updatedAt", updatedAt.toEpochMilli())
            put("sessionId", JsonNull)
            put("providerBinding", JsonNull)
            put("providerMetadata", JsonNull)
            put("pinned", false)
            put("archived", isArchived)
            put("sourceChatId", JsonNull)
            put("kind", JsonNull)
        }

    fun summary(): JsonObject =
        buildJsonObject {
            put("id", id)
            put("agentId", agentId)
            put("title", title)
            if (agentId == "claude") put("model", "claude-opus-5-6")
            speed?.let { put("speed", it) }
            put("effort", "high")
            put("permissionMode", "bypass")
            put("createdAt", startedAt.toEpochMilli())
            put("updatedAt", updatedAt.toEpochMilli())
            put("archived", isArchived)
            if (sideOf != null) {
                put("sourceChatId", sideOf)
                put("kind", "side")
            }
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
            put("historyState", savedHistory)
            put("fromIndex", start)
            put("toIndex", end)
            putRows(start until end)
            val earlier = rows.take(start)
            val opening = earlier.lastOrNull { it.beginsTurn } ?: earlier.lastOrNull { it.isFromPerson }
            if (start < end && opening != null && !rows[start].beginsTurn) put("turnOpening", opening.stored)
        }
    }

    fun since(from: Long): JsonObject =
        buildJsonObject {
            val changed = rows.indices.filter { rows[it].revision > from }
            val resync = from < replacedAt || from > revision || changed.size > LARGEST_CHANGE
            put("resync", resync)
            put("historyState", savedHistory)
            put("revision", revision)
            put("messageCount", rows.size)
            if (!resync) {
                put("fromRevision", from)
                putRows(changed)
            }
        }

    private fun JsonObjectBuilder.putRows(places: Iterable<Int>) {
        putJsonArray("rows") { places.forEach { add(JsonObject(rows[it].stored + ("index" to JsonPrimitive(it)))) } }
    }

    private companion object {
        /** In seconds, between two messages. */
        const val PACE = 4L
        const val LARGEST_CHANGE = 500
    }
}
