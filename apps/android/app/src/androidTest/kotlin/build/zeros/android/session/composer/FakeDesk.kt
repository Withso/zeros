package build.zeros.android.session.composer

import android.content.Context
import build.zeros.composer.ComposerSession
import build.zeros.composer.Composers
import build.zeros.composer.SessionNews
import build.zeros.composer.StopLook
import build.zeros.core.CloudClient
import build.zeros.core.HttpResponse
import build.zeros.core.Placement
import build.zeros.core.SavedRead
import build.zeros.core.SavedReadChange
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.ComposerLink
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Pill
import build.zeros.core.composer.SavedDrafts
import build.zeros.core.composer.SuggestionPlace
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.written
import build.zeros.core.link.LinkFrame
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceLink
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.io.File
import java.time.Instant
import java.util.Base64
import kotlin.time.Duration

/** The real field with its drafts and uploads, a workspace in memory, and everything the rest of the session is told. */
internal class FakeDesk(
    context: Context,
    val folder: File = File(context.cacheDir, "composer-flow").apply { deleteRecursively() },
    val drafts: FakeDrafts = FakeDrafts(),
    /** What an earlier launch left in the queue. */
    waiting: List<Draft> = emptyList(),
    val other: OtherApp = OtherApp(context.cacheDir.resolve("composer-other")),
) {
    val chat = address("easing")
    val workspace = FakeWorkspace()
    val session =
        RecordedSession(drafts, chat) { edit, read, callback ->
            val next = address("next")
            scope.launch {
                val moved = composers.drafts.move(chat, next, edit, read).await()
                callback(next.takeIf { moved })
            }
        }
    val ears = FakeEars()
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val composers =
        Composers(
            context = context,
            account = AccountKey("test", "account"),
            folder = folder,
            savedDrafts = drafts,
            savedReads = NoReads,
            scope = scope,
            waiting = { waiting },
            ears = ears,
            resolver = other.resolver,
        )
    private val client =
        CloudClient("https://example.test") {
            HttpResponse(200, emptyMap(), WireJson.encodeToString(ComposerSamples.options).encodeToByteArray())
        }

    /** How many keep the workspace connected, besides its screen. */
    var stays = 0
        private set
    val link =
        ComposerLink(ComposerSamples.options.workspaceId, workspace, client) {
            stays++
            try {
                awaitCancellation()
            } finally {
                stays--
            }
        }
    val place = SuggestionPlace("organization", ComposerSamples.options.workspaceId)

    fun address(chat: String) =
        ChatAddress(WorkspaceAddress(Placement.Cloud, "organization", ComposerSamples.options.workspaceId), chat)

    fun close() = scope.cancel()
}

internal class FakeDrafts(
    kept: Map<ChatAddress, String> = emptyMap(),
) : SavedDrafts {
    val texts = kept.toMutableMap()

    /** The storage of a phone that has just started takes a moment. */
    val isRead = MutableStateFlow(true)

    override suspend fun drafts(account: AccountKey): Map<ChatAddress, String> {
        isRead.first { it }
        return texts.toMap()
    }

    override suspend fun saveDrafts(
        account: AccountKey,
        changes: Map<ChatAddress, String?>,
    ): Boolean {
        for ((chat, draft) in changes) {
            if (draft == null) texts -= chat else texts[chat] = draft
        }
        return true
    }

    override suspend fun eraseWorkspace(
        account: AccountKey,
        placement: Placement,
        workspaceId: String,
    ) = Unit
}

private object NoReads : SavedReads {
    override suspend fun read(
        account: AccountKey,
        owner: SavedReadOwner,
        name: String,
    ): SavedRead? = null

    override suspend fun readWorkspaces(
        account: AccountKey,
        organizationId: String,
        name: String,
    ): Map<WorkspaceAddress, SavedRead> = emptyMap()

    override suspend fun save(
        account: AccountKey,
        changes: List<SavedReadChange>,
        at: Instant,
    ) = Unit
}

/** Takes every file, and says so as soon as [isTaking]. */
internal class FakeWorkspace : WorkspaceLink {
    override val state = MutableStateFlow(LinkState.Open)
    override val frames = MutableSharedFlow<LinkFrame>(extraBufferCapacity = 10)
    val isTaking = MutableStateFlow(true)

    /** Turns the next uploads down. */
    var isBroken = false
    val names = mutableListOf<String>()

    /** What arrived, by its name. */
    val files = mutableMapOf<String, ByteArray>()
    private val sizes = mutableMapOf<String, Long>()

    override suspend fun send(
        type: String,
        fields: JsonObject,
    ) = error("Nothing is sent without an answer")

    override suspend fun ask(
        type: String,
        fields: JsonObject,
        timeout: Duration,
    ): JsonElement {
        if (type == "AGENT_LOAD_SESSION") return buildJsonObject { put("sessionId", "running") }
        val asked = fields.getValue("params").jsonObject
        val operation = fields.getValue("op").jsonPrimitive.content
        if (operation.startsWith("tools.session.")) return Json.parseToJsonElement(TOOLS)
        if (operation != "attachment.write") return JsonArray(emptyList())
        val resume = asked["resume"]?.jsonObject
        val name = asked.getValue("filename").jsonPrimitive.content
        // Without a size it is asked whether the file is there already.
        val total = asked["totalBytes"]?.jsonPrimitive?.long ?: sizes[name] ?: return JsonObject(emptyMap())
        sizes[name] = total
        if ("abort" in asked) files.remove(name)
        val chunk = resume?.get("chunk") ?: asked["base64"]
        if (chunk != null && "offset" in asked) {
            names += name
            files[name] = (files[name] ?: ByteArray(0)) + Base64.getDecoder().decode(chunk.jsonPrimitive.content)
            isTaking.first { it }
        }
        // The file arrived but the answer was lost. A retry can resolve it without another copy.
        if (isBroken) return JsonObject(emptyMap())
        return buildJsonObject {
            val bytes = files[name]?.size?.toLong() ?: 0L
            put("bytes", bytes)
            if (bytes < total) put("pending", true)
            put("relativePath", ".context/attachments/$name")
            put("absolutePath", "/workspace/.context/attachments/$name")
        }
    }
}

private const val TOOLS =
    """{"state":"ready","entries":[{"id":"linear","name":"Linear","status":"connected","toolCount":12}]}"""

/** Writes down what the field asks of the rest of the session. */
internal class RecordedSession(
    private val storage: FakeDrafts,
    private val source: ChatAddress,
    private val move: (Boolean, () -> Draft, (ChatAddress?) -> Unit) -> Unit,
) : ComposerSession {
    override val news = MutableStateFlow(SessionNews(title = "Easing on the desktop"))
    val sent = mutableListOf<Pair<Draft, AgentChoice?>>()
    val done = mutableListOf<String>()

    /** For what each of them answers. */
    val answered = mutableListOf<String?>()
    override var asked: String? = null

    override fun delivery(
        choice: AgentChoice?,
        asked: String?,
        unavailable: Boolean,
    ): suspend (Draft, String?) -> Boolean =
        { message, rest ->
            if (rest == null) storage.texts.remove(source) else storage.texts[source] = rest
            sent += message to choice
            answered += asked
            true
        }

    override fun stopAgent() {
        done += "stop"
        news.value = news.value.copy(stop = StopLook.Stopping)
    }

    override fun startWorkspace() {
        done += "start"
    }

    override fun compact() {
        done += "compact"
    }

    override fun startChat(choice: AgentChoice?) {
        done += "new chat ${choice?.agent} ${choice?.model}"
    }

    override fun switchAgent(
        choice: AgentChoice,
        isEdit: Boolean,
        read: () -> Draft,
        queuedId: String?,
        onResult: (ChatAddress?) -> Unit,
    ) {
        startChat(choice)
        move(isEdit, read, onResult)
    }

    override fun open(content: TileContent) {
        done += "open $content"
    }

    override fun open(
        pill: Pill,
        wasWriting: Boolean,
    ) {
        done += "open $pill"
    }

    val words: List<String> get() = sent.map { it.first.words.written }
}
