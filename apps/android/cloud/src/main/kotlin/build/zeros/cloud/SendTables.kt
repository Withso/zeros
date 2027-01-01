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
import build.zeros.core.Placement
import build.zeros.core.WorkspaceAddress
import build.zeros.core.chat.ChatAddress
import build.zeros.core.create.CreateDelivery
import build.zeros.core.create.SavedCreation
import build.zeros.core.send.SavedSendQueue
import build.zeros.core.send.SendQueueChange
import java.io.IOException

/** What one session still has to send. */
@Entity(tableName = "send_queue", indices = [Index("organization", "placement", "workspace", "chat", unique = true)])
internal data class SendQueueRow(
    @PrimaryKey(autoGenerate = true) val id: Long,
    @Embedded val name: ChatName,
    val head: String,
    /** So a message that is missing is noticed. */
    val messageCount: Int,
)

/** One message that a person wrote, or a part of it: Android can't read a row of more than two megabytes. */
@Entity(
    tableName = "send_message",
    primaryKeys = ["queueRow", "message", "part"],
    foreignKeys = [
        ForeignKey(
            entity = SendQueueRow::class,
            parentColumns = ["id"],
            childColumns = ["queueRow"],
            onDelete = ForeignKey.CASCADE,
        ),
    ],
)
internal data class SendMessageRow(
    val queueRow: Long,
    val message: String,
    val part: Int,
    /** So a part that is missing is noticed. */
    val partCount: Int,
    val text: String,
)

@Dao
internal interface SendDao {
    @Query("SELECT * FROM workspace_create ORDER BY organization, part")
    suspend fun creations(): List<CreationRow>

    @Query("SELECT revision FROM workspace_create WHERE organization = :org ORDER BY part LIMIT 1")
    suspend fun revision(org: String): String?

    @Query("DELETE FROM workspace_create WHERE organization = :org")
    suspend fun clearCreation(org: String)

    @Query("DELETE FROM workspace_create WHERE organization NOT IN (:kept)")
    suspend fun eraseCreationsExcept(kept: Collection<String>)

    @Insert
    suspend fun addCreation(rows: List<CreationRow>)

    @Transaction
    suspend fun replaceCreation(
        org: String,
        previous: String?,
        next: SavedCreation,
        delivery: CreateDelivery?,
    ): Boolean {
        if (revision(org) != previous) return false
        if (delivery != null) {
            val name = delivery.chat.name
            if (find(name) != null || draft(org, name.placement, name.workspace, name.chat).isNotEmpty()) return false
            save(name, delivery.change)
        }
        val parts = next.text.sendable.parts()
        clearCreation(org)
        addCreation(parts.mapIndexed { part, text -> CreationRow(org, next.revision, part, parts.size, text) })
        return true
    }

    @Query(
        """
        SELECT * FROM send_queue
        WHERE organization = :organization AND placement = :placement AND workspace = :workspace AND chat = :chat
        """,
    )
    suspend fun find(
        organization: String,
        placement: String,
        workspace: String,
        chat: String,
    ): SendQueueRow?

    @Query("SELECT * FROM send_queue WHERE organization = :organization AND messageCount > 0")
    suspend fun withMessages(organization: String): List<SendQueueRow>

    @Query("SELECT * FROM send_message WHERE queueRow = :queueRow ORDER BY message, part")
    suspend fun messages(queueRow: Long): List<SendMessageRow>

    @Query("SELECT * FROM send_message ORDER BY queueRow, message, part")
    suspend fun allMessages(): List<SendMessageRow>

    @Query("SELECT COUNT(DISTINCT message) FROM send_message WHERE queueRow = :queueRow")
    suspend fun count(queueRow: Long): Int

    @Insert
    suspend fun add(queue: SendQueueRow): Long

    @Query(
        "DELETE FROM draft WHERE organization = :org AND placement = :place AND workspace = :workspace AND chat = :chat",
    )
    suspend fun clearDraft(
        org: String,
        place: String,
        workspace: String,
        chat: String,
    )

    @Insert
    suspend fun addDraft(rows: List<DraftRow>)

    @Query(
        "SELECT text FROM draft WHERE organization = :org AND placement = :place AND workspace = :workspace AND chat = :chat ORDER BY part",
    )
    suspend fun draft(
        org: String,
        place: String,
        workspace: String,
        chat: String,
    ): List<String>

    @Update
    suspend fun update(queue: SendQueueRow)

    @Insert
    suspend fun add(messages: List<SendMessageRow>)

    @Query("DELETE FROM send_message WHERE queueRow = :queueRow AND message IN (:messages)")
    suspend fun eraseMessages(
        queueRow: Long,
        messages: Collection<String>,
    )

    @Query("DELETE FROM send_queue WHERE id = :id")
    suspend fun erase(id: Long)

    @Query("DELETE FROM send_queue WHERE placement = :placement AND workspace = :workspace")
    suspend fun eraseWorkspace(
        placement: String,
        workspace: String,
    )

    @Query("DELETE FROM send_queue WHERE organization NOT IN (:kept)")
    suspend fun eraseOrganizationsExcept(kept: Collection<String>)

    /** Throws [IOException] if not all of it is here. */
    @Transaction
    suspend fun read(name: ChatName): SavedSendQueue? {
        val queue = find(name) ?: return null
        val messages = messages(queue.id).groupBy { it.message }
        val isWhole = messages.size == queue.messageCount && messages.values.all { it.size == it.first().partCount }
        if (!isWhole) throw IOException("A message is not whole")
        val field =
            if (messages.isEmpty()) {
                null
            } else {
                draft(
                    name.organization,
                    name.placement,
                    name.workspace,
                    name.chat,
                ).joinToString("").ifEmpty {
                    null
                }
            }
        return SavedSendQueue(
            queue.head,
            messages.mapValues { (_, parts) ->
                parts.joinToString("") { it.text }
            },
            field,
        )
    }

    /** Every message of every session. Throws [IOException] if one isn't whole. */
    suspend fun everything(): List<String> =
        allMessages().groupBy { it.queueRow to it.message }.values.map { parts ->
            if (parts.size != parts.first().partCount) throw IOException("A message is not whole")
            parts.joinToString("") { it.text }
        }

    @Transaction
    suspend fun save(
        name: ChatName,
        change: SendQueueChange,
    ) {
        change.submitted?.let {
            clearDraft(name.organization, name.placement, name.workspace, name.chat)
            it.rest?.let { text -> addDraft(name.draftRows(text.sendable)) }
        }
        change.moved?.let { move -> move.text?.let { addDraft(name.copy(chat = move.chatId).draftRows(it.sendable)) } }
        val found = find(name)?.id
        val head = change.head?.sendable
        if (head == null) {
            if (found != null) erase(found)
            return
        }
        val id = found ?: add(SendQueueRow(0, name, head, 0))
        eraseMessages(id, change.gone + change.messages.keys)
        add(change.messages.flatMap { (message, text) -> rows(id, message, text.sendable) })
        update(SendQueueRow(id, name, head, count(id)))
    }

    private suspend fun find(name: ChatName) = find(name.organization, name.placement, name.workspace, name.chat)
}

internal val SendQueueRow.address: ChatAddress?
    get() =
        Placement.entries
            .find { it.wireName == name.placement }
            ?.let { ChatAddress(WorkspaceAddress(it, name.organization, name.workspace), name.chat) }

private fun rows(
    queueRow: Long,
    message: String,
    text: String,
): List<SendMessageRow> {
    val parts = text.parts()
    return parts.mapIndexed { part, piece -> SendMessageRow(queueRow, message, part, parts.size, piece) }
}

/**
 * With a question mark for each half of a character, as the server gets it. SQLite would join the half with what comes
 * after it, and then nothing could read the message.
 */
private val String.sendable: String get() = encodeToByteArray().decodeToString()
