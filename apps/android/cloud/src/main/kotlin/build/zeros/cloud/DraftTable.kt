package build.zeros.cloud

import androidx.room3.Dao
import androidx.room3.Entity
import androidx.room3.Insert
import androidx.room3.Query
import androidx.room3.Transaction
import build.zeros.core.Placement
import build.zeros.core.WorkspaceAddress
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.DraftMove

/** A draft, or a part of it: Android can't read a row of more than two megabytes. The ids are as in [SavedReadRow]. */
@Entity(tableName = "draft", primaryKeys = ["organization", "placement", "workspace", "chat", "part"])
internal data class DraftRow(
    val organization: String,
    val placement: String,
    val workspace: String,
    val chat: String,
    val part: Int,
    val text: String,
)

@Dao
internal interface DraftDao {
    @Query("SELECT * FROM draft ORDER BY part")
    suspend fun all(): List<DraftRow>

    @Insert
    suspend fun add(rows: List<DraftRow>)

    @Query(
        """
        DELETE FROM draft
        WHERE organization = :organization AND placement = :placement AND workspace = :workspace AND chat = :chat
        """,
    )
    suspend fun erase(
        organization: String,
        placement: String,
        workspace: String,
        chat: String,
    )

    @Query("DELETE FROM draft WHERE placement = :placement AND workspace = :workspace")
    suspend fun eraseWorkspace(
        placement: String,
        workspace: String,
    )

    @Query("DELETE FROM draft WHERE organization NOT IN (:kept)")
    suspend fun eraseOrganizationsExcept(kept: Collection<String>)

    suspend fun read(): Map<ChatAddress, String> =
        buildMap {
            for ((address, parts) in all().groupBy { it.address }) {
                if (address != null) put(address, parts.joinToString("") { it.text })
            }
        }

    @Transaction
    suspend fun move(move: DraftMove) {
        save(move.changes())
    }

    /** Null erases it. */
    @Transaction
    suspend fun save(changes: Map<ChatAddress, String?>) {
        for ((chat, text) in changes) {
            val name = chat.name
            erase(name.organization, name.placement, name.workspace, name.chat)
            if (text != null) add(name.draftRows(text))
        }
    }
}

/** In characters. Each takes at most three bytes. */
private const val MOST_CHARACTERS = 300_000

internal fun ChatName.draftRows(text: String): List<DraftRow> =
    text.pieces().mapIndexed { part, piece ->
        DraftRow(
            organization = organization,
            placement = placement,
            workspace = workspace,
            chat = chat,
            part = part,
            text = piece,
        )
    }

/** Never cut inside a character that takes two places, because half of one can't be saved. */
private fun String.pieces(): List<String> =
    buildList {
        var start = 0
        do {
            var end = minOf(start + MOST_CHARACTERS, length)
            if (end < length && this@pieces[end].isLowSurrogate()) end--
            add(substring(start, end))
            start = end
        } while (start < length)
    }

private val DraftRow.address: ChatAddress?
    get() =
        Placement.entries
            .find { it.wireName == placement }
            ?.let { ChatAddress(WorkspaceAddress(it, organization, workspace), chat) }
