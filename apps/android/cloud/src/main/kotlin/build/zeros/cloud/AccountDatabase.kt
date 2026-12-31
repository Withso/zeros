package build.zeros.cloud

import androidx.room3.AutoMigration
import androidx.room3.Dao
import androidx.room3.Database
import androidx.room3.Delete
import androidx.room3.Entity
import androidx.room3.Query
import androidx.room3.RoomDatabase
import androidx.room3.Transaction
import androidx.room3.Upsert
import androidx.sqlite.SQLiteConnection
import androidx.sqlite.driver.SupportSQLiteConnection

@Database(
    entities = [
        SavedReadRow::class,
        ChatRow::class,
        MessageRow::class,
        DraftRow::class,
        SendQueueRow::class,
        SendMessageRow::class,
        CreationRow::class,
    ],
    version = 5,
    autoMigrations = [
        AutoMigration(from = 1, to = 2),
        AutoMigration(from = 2, to = 3),
        AutoMigration(from = 3, to = 4),
        AutoMigration(from = 4, to = 5),
    ],
)
internal abstract class AccountDatabase : RoomDatabase() {
    abstract fun savedReads(): SavedReadDao

    abstract fun chats(): ChatDao

    abstract fun drafts(): DraftDao

    abstract fun sends(): SendDao
}

/**
 * Makes every change wait for the disk. Room alone lets the last ones go when the phone loses its power, and among them
 * can be a message that a person sent. It has to hold for each connection of the database, those opened later too.
 */
internal object WaitForDisk : RoomDatabase.Callback() {
    override suspend fun onOpen(connection: SQLiteConnection) {
        (connection as SupportSQLiteConnection).db.execPerConnectionSQL("PRAGMA synchronous = FULL", null)
    }
}

/** Ids are in lowercase, because the server's live updates write them that way. An empty one means none. */
@Entity(tableName = "saved_read", primaryKeys = ["organization", "placement", "workspace", "name"])
internal data class SavedReadRow(
    val organization: String,
    val placement: String,
    val workspace: String,
    val name: String,
    val value: String,
    val savedAt: Long,
)

@Dao
internal interface SavedReadDao {
    @Query(
        """
        SELECT * FROM saved_read
        WHERE organization = :organization AND placement = :placement AND workspace = :workspace AND name = :name
        """,
    )
    suspend fun find(
        organization: String,
        placement: String,
        workspace: String,
        name: String,
    ): SavedReadRow?

    @Query("SELECT * FROM saved_read WHERE organization = :organization AND workspace != '' AND name = :name")
    suspend fun findInWorkspaces(
        organization: String,
        name: String,
    ): List<SavedReadRow>

    @Upsert
    suspend fun put(rows: List<SavedReadRow>)

    /** Only the key of each row counts. */
    @Delete
    suspend fun erase(rows: List<SavedReadRow>)

    @Transaction
    suspend fun change(
        erased: List<SavedReadRow>,
        saved: List<SavedReadRow>,
    ) {
        erase(erased)
        put(saved)
    }

    @Query("DELETE FROM saved_read WHERE organization != '' AND organization NOT IN (:kept)")
    suspend fun eraseOrganizationsExcept(kept: Collection<String>)

    @Transaction
    suspend fun openAs(
        me: SavedReadRow,
        organizations: Collection<String>,
    ) {
        eraseOrganizationsExcept(organizations)
        put(listOf(me))
    }
}
