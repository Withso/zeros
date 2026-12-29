package build.zeros.cloud

import androidx.room3.Dao
import androidx.room3.Embedded
import androidx.room3.Entity
import androidx.room3.ForeignKey
import androidx.room3.Index
import androidx.room3.Insert
import androidx.room3.PrimaryKey
import androidx.room3.Query
import androidx.room3.Transaction
import androidx.room3.Update
import build.zeros.core.WireJson
import build.zeros.core.chat.CachedState
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.HistoryState
import build.zeros.core.chat.Message
import build.zeros.core.chat.Transcript
import build.zeros.core.chat.TurnOpening

/** Which session it is, with the ids in lowercase except its own. */
internal data class ChatName(
    val organization: String,
    val placement: String,
    val workspace: String,
    val chat: String,
)

@Entity(tableName = "chat", indices = [Index("organization", "placement", "workspace", "chat", unique = true)])
internal data class ChatRow(
    @PrimaryKey(autoGenerate = true) val id: Long,
    @Embedded val name: ChatName,
    val revision: Long,
    val messageCount: Int,
    /** As JSON. */
    val historyState: String?,
)

/**
 * One message, or a part of it: Android can't read a row of more than two megabytes. What began the turn that the
 * messages start in the middle of is one more, at [OPENING].
 */
@Entity(
    tableName = "chat_message",
    primaryKeys = ["chatRow", "position", "part"],
    foreignKeys = [
        ForeignKey(
            entity = ChatRow::class,
            parentColumns = ["id"],
            childColumns = ["chatRow"],
            onDelete = ForeignKey.CASCADE,
        ),
    ],
)
internal data class MessageRow(
    val chatRow: Long,
    val position: Int,
    val part: Int,
    val message: String,
    val kind: String,
    val payload: String,
    val createdAt: Long,
)

@Dao
internal interface ChatDao {
    @Query(
        """
        SELECT * FROM chat
        WHERE organization = :organization AND placement = :placement AND workspace = :workspace AND chat = :chat
        """,
    )
    suspend fun find(
        organization: String,
        placement: String,
        workspace: String,
        chat: String,
    ): ChatRow?

    @Query("SELECT * FROM chat_message WHERE chatRow = :chatRow ORDER BY position, part")
    suspend fun messages(chatRow: Long): List<MessageRow>

    @Insert
    suspend fun add(chat: ChatRow): Long

    @Update
    suspend fun update(chat: ChatRow)

    @Insert
    suspend fun add(messages: List<MessageRow>)

    @Query("DELETE FROM chat_message WHERE chatRow = :chatRow AND position IN (:positions)")
    suspend fun eraseMessages(
        chatRow: Long,
        positions: List<Int>,
    )

    @Query("DELETE FROM chat WHERE id = :id")
    suspend fun erase(id: Long)

    @Query("DELETE FROM chat WHERE placement = :placement AND workspace = :workspace")
    suspend fun eraseWorkspace(
        placement: String,
        workspace: String,
    )

    @Query("SELECT DISTINCT workspace FROM chat WHERE organization = :organization AND placement = :placement")
    suspend fun workspaces(
        organization: String,
        placement: String,
    ): List<String>

    @Transaction
    suspend fun eraseWorkspacesExcept(
        organization: String,
        placement: String,
        kept: Set<String>,
    ) {
        for (workspace in workspaces(organization, placement) - kept) {
            eraseWorkspace(placement, workspace)
        }
    }

    @Query("DELETE FROM chat WHERE organization NOT IN (:kept)")
    suspend fun eraseOrganizationsExcept(kept: Collection<String>)

    @Transaction
    suspend fun read(name: ChatName): Transcript? {
        val chat = find(name) ?: return null
        return transcript(chat, messages(chat.id))
    }

    /** Without [last], everything that was saved goes. */
    @Transaction
    suspend fun save(
        name: ChatName,
        transcript: Transcript,
        last: Transcript?,
    ) {
        val found = find(name)
        val row =
            ChatRow(
                id = found?.id ?: 0,
                name = name,
                revision = transcript.revision,
                messageCount = transcript.messageCount,
                historyState = transcript.cachedState(),
            )
        if (found != null && last != null) {
            val before = last.all.associateBy { it.index }
            val changed = transcript.all.filter { it != before[it.index] }
            val gone = before.keys - transcript.all.mapTo(mutableSetOf()) { it.index }
            (gone + changed.map { it.index }).chunked(MOST_VALUES).forEach { eraseMessages(found.id, it) }
            update(row)
            add(changed.flatMap { it.rows(found.id) })
        } else {
            if (found != null) erase(found.id)
            val id = add(row.copy(id = 0))
            add(transcript.all.flatMap { it.rows(id) })
        }
    }

    @Transaction
    suspend fun erase(name: ChatName) {
        find(name)?.let { erase(it.id) }
    }

    private suspend fun find(name: ChatName) = find(name.organization, name.placement, name.workspace, name.chat)

    private companion object {
        const val MOST_VALUES = 500
    }
}

internal val ChatAddress.name: ChatName
    get() =
        ChatName(
            organization = workspace.organizationId.lowercase(),
            placement = workspace.placement.wireName,
            workspace = workspace.workspaceId.lowercase(),
            chat = chatId,
        )

private fun Transcript.cachedState(): String? {
    val evidence =
        all
            .filter { it != Message(it.index, it.id, it.kind, it.payload, it.createdAt) }
            .associate { it.index to it.copy(payload = "") }
    val state = historyState
    if (evidence.isEmpty()) return state?.let { WireJson.encodeToString(it) }
    val cached = CachedState(state?.revision ?: revision, state?.beforeEpoch, state == null, evidence)
    return WireJson.encodeToString(cached)
}

/** The place of what began the turn, before every message. */
private const val OPENING = -1

private val Transcript.all: List<Message>
    get() {
        val first =
            opening?.let {
                Message(
                    OPENING,
                    it.id,
                    it.kind,
                    it.payload,
                    it.createdAt,
                    contextFull = it.contextFull,
                )
            }
        return listOfNotNull(first) + messages
    }

/** In characters. Each takes at most three bytes. */
private const val MOST_CHARACTERS = 300_000

private fun Message.rows(chatRow: Long): List<MessageRow> =
    payload.parts().mapIndexed { part, text -> MessageRow(chatRow, index, part, id, kind, text, createdAt) }

/** Never cut inside a character that takes two places, because half of one can't be saved. */
internal fun String.parts(): List<String> =
    buildList {
        var start = 0
        do {
            var end = minOf(start + MOST_CHARACTERS, length)
            if (end < length && this@parts[end].isLowSurrogate()) end--
            add(substring(start, end))
            start = end
        } while (start < length)
    }

/** Null unless it has every message it should have. */
private fun transcript(
    chat: ChatRow,
    rows: List<MessageRow>,
): Transcript? {
    val cached = chat.historyState?.let { WireJson.decodeFromString<CachedState>(it) }
    val (openings, messages) =
        rows
            .groupBy { it.position }
            .map { (position, parts) ->
                val first = parts.first()
                val payload = parts.joinToString("") { it.payload }
                val evidence = cached?.evidence?.get(position)?.takeIf { it.id == first.message }
                evidence?.copy(payload = payload)
                    ?: Message(position, first.message, first.kind, payload, first.createdAt)
            }.partition { it.index == OPENING }
    val first = chat.messageCount - messages.size
    if (messages.withIndex().any { (offset, message) -> message.index != first + offset }) return null
    if (messages.isEmpty() && chat.messageCount > 0) return null
    return Transcript(
        revision = chat.revision,
        messageCount = chat.messageCount,
        messages = messages,
        opening = openings.firstOrNull()?.let { TurnOpening(it.id, it.kind, it.payload, it.createdAt, it.contextFull) },
        historyState = cached?.takeUnless { it.missing }?.let { HistoryState(it.revision, it.beforeEpoch) },
    )
}
