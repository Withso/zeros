package build.zeros.core.chat

import build.zeros.core.CloudClient
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.Placement
import build.zeros.core.ReplyTooLong
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.auth.exception
import kotlinx.coroutines.CompletableDeferred
import java.io.IOException
import java.time.Instant

/** The server's side of one session, which counts and answers as the real one does. */
internal class FakeHistory {
    private class Row(
        val message: Message,
        val revision: Long,
    )

    private val rows = mutableListOf<Row>()
    var revision = 0L
        private set

    /** Changes since an earlier revision can't be told any more. */
    private var resync = 0L
    private var state: HistoryState? = null

    var isOnline = true

    /** A longer answer, in characters, is too much for the phone. */
    var omitOpening = false
    var longest = Int.MAX_VALUE

    /** What the next requests answer instead. */
    val refusals = mutableListOf<Int>()

    /** Runs once, right after the next request was answered and before the app has the answer. */
    var afterNext: () -> Unit = {}

    /** The next requests wait for it. */
    var hold: CompletableDeferred<Unit>? = null

    /** Each request in short, such as `range 0-500` and `since 7`. */
    val asked = mutableListOf<String>()

    val client = CloudClient("https://api.example.com", ::send)

    val messages get() = rows.map { it.message }

    fun add(
        count: Int = 1,
        name: String = "message",
    ) {
        revision++
        repeat(count) { rows += Row(message(rows.size, name), revision) }
    }

    fun edit(
        index: Int,
        payload: String,
    ) {
        revision++
        rows[index] = Row(rows[index].message.copy(payload = payload), revision)
    }

    /** Someone went back to an earlier message, so the ones from [index] on are gone. */
    fun cut(index: Int) {
        revision++
        resync = revision
        rows.subList(index, rows.size).clear()
        state = HistoryState(revision, beforeEpoch = "$index")
    }

    suspend fun send(request: HttpRequest): HttpResponse {
        if (!isOnline) throw IOException()
        val body = checkNotNull(request.body).decodeToString()
        val params = WireJson.decodeFromString<HistoryRequest>(body)
        val workspaceId = request.url.removeSuffix("/history").substringAfterLast('/')
        val answer = answer(params, HistoryReply.Owner(workspaceId, CHAT.workspace.organizationId))
        hold?.await()
        refusals.removeFirstOrNull()?.let {
            throw HttpResponse(it, emptyMap(), "{}".encodeToByteArray()).exception(Instant.EPOCH)
        }
        if (answer.length > longest) throw ReplyTooLong()
        afterNext.also { afterNext = {} }()
        return HttpResponse(200, emptyMap(), answer.encodeToByteArray())
    }

    private fun answer(
        request: HistoryRequest,
        owner: HistoryReply.Owner,
    ): String {
        if (request.op ==
            "chats.list"
        ) {
            return WireJson.encodeToString(
                HistoryReply(ChatList(listOf(ChatSummary(CHAT.chatId, null, null)), emptyList()), owner),
            )
        }
        val params = request.params
        val since = params.revision
        if (request.op == "messages.since" && since != null) {
            asked += "since $since"
            val news = rows.filter { it.revision > since }.map { it.message }
            val isLost = since > revision || since < resync || news.size > HistoryRequest.PAGE
            val changes =
                if (isLost) {
                    MessageChanges(true, revision, rows.size, null, null, null)
                } else {
                    MessageChanges(false, revision, rows.size, since, news, state)
                }
            return WireJson.encodeToString(HistoryReply(changes, owner))
        }
        check(request.op == "messages.range")
        val from = checkNotNull(params.fromIndex)
        val to = checkNotNull(params.toIndex)
        asked += "range $from-$to"
        check(to - from in 1..HistoryRequest.PAGE)
        val first = minOf(from, rows.size)
        val last = minOf(to, rows.size)
        val opening = rows.getOrNull(first - 1)?.message?.let { TurnOpening(it.id, it.kind, it.payload, it.createdAt) }
        val page =
            MessagePage(
                revision,
                rows.size,
                first,
                last,
                messages.subList(first, last),
                opening.takeUnless { omitOpening },
                state,
            )
        return WireJson.encodeToString(HistoryReply(page, owner))
    }

    companion object {
        val CHAT =
            ChatAddress(
                WorkspaceAddress(
                    Placement.Cloud,
                    "22222222-2222-4222-8222-222222222222",
                    "44444444-4444-4444-8444-44444444444a",
                ),
                "chat",
            )

        fun message(
            index: Int,
            name: String = "message",
        ) = Message(index, "$name-$index", "text", """{"text":"$name $index"}""", 1_790_000_000_000 + index)
    }
}

/** It checks what it is told about the copy before, because the real one relies on it. */
internal class FakeSavedChats : SavedChats {
    val saved = mutableMapOf<ChatAddress, Transcript>()

    /** What each save that worked was told to be the copy before it. */
    val lasts = mutableListOf<Transcript?>()
    var isFull = false

    override suspend fun transcript(
        account: AccountKey,
        chat: ChatAddress,
    ): Transcript? = saved[chat]

    override suspend fun save(
        account: AccountKey,
        chat: ChatAddress,
        transcript: Transcript,
        last: Transcript?,
    ): Boolean {
        val copy = saved[chat]
        check(last == null || copy == null || last == copy) { "another copy is there" }
        if (isFull) return false
        lasts += last
        saved[chat] = transcript
        return true
    }

    override suspend fun erase(
        account: AccountKey,
        chat: ChatAddress,
    ) {
        saved -= chat
    }

    override suspend fun eraseWorkspace(
        account: AccountKey,
        placement: Placement,
        workspaceId: String,
    ) {
        saved.keys.removeAll { it.workspace.placement == placement && it.workspace.workspaceId == workspaceId }
    }

    override suspend fun eraseOthers(
        account: AccountKey,
        organizationId: String,
        placement: Placement,
        workspaceIds: Set<String>,
    ) {
        saved.keys.removeAll {
            val workspace = it.workspace
            workspace.organizationId == organizationId &&
                workspace.placement == placement &&
                workspace.workspaceId !in workspaceIds
        }
    }
}
