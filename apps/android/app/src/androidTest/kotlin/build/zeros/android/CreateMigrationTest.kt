package build.zeros.android

import android.database.sqlite.SQLiteDatabase
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.cloud.AccountStore
import build.zeros.core.Placement
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.create.CreateDelivery
import build.zeros.core.create.SavedCreation
import build.zeros.core.send.SendQueueChange
import build.zeros.core.send.SubmittedDraft
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class CreateMigrationTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val account = AccountKey("alpha", "member")
    private val chat = ChatAddress(WorkspaceAddress(Placement.Cloud, "org", "workspace"), "chat")
    private val store = AccountStore(context)

    @Before
    @After
    fun clear() {
        context.noBackupFilesDir.resolve("accounts").deleteRecursively()
    }

    @Test
    fun aVersionFourDraftSurvivesMigrationAndAStaleWriterCannotRepeatTheTransfer() =
        runBlocking {
            val source = AccountKey("alpha", "source")
            store.open(source, me(source, "org"))
            val origin = store.files(source).parentFile!!.resolve("saved.db")
            val target =
                store
                    .files(account)
                    .parentFile!!
                    .apply { mkdirs() }
                    .resolve("saved.db")
            // Version five only adds a table. Start with the other six tables and their original indices.
            SQLiteDatabase.openOrCreateDatabase(target, null).use { old ->
                SQLiteDatabase.openDatabase(origin.path, null, SQLiteDatabase.OPEN_READONLY).use { current ->
                    current
                        .rawQuery(
                            "SELECT sql FROM sqlite_master WHERE type IN ('table','index') AND sql IS NOT NULL " +
                                "AND tbl_name IN ('saved_read','chat','chat_message'," +
                                "'draft','send_queue','send_message')",
                            null,
                        ).use { cursor ->
                            while (cursor.moveToNext()) old.execSQL(cursor.getString(0))
                        }
                }
                old.execSQL("INSERT INTO draft VALUES ('org','cloud','workspace','old',0,'text')")
                old.version = 4
            }
            store.open(account, me(account, "org"))
            assertEquals("text", store.drafts(account)[chat.copy(chatId = "old")])
            val long = "word".repeat(600_000)
            val first = SavedCreation("one", long)
            assertTrue(store.saveCreation(account, "org", null, first, null))
            val later = AccountStore(context)
            later.eraseAll(except = account)
            assertEquals(long, later.creations(account).getValue("org").text)
            val delivery =
                CreateDelivery(
                    chat,
                    SendQueueChange("head", mapOf("first" to "sent"), emptySet(), submitted = SubmittedDraft("field")),
                )
            val next = SavedCreation("two", "rest")
            assertTrue(later.saveCreation(account, "org", "one", next, delivery))
            assertFalse(store.saveCreation(account, "org", "one", first, delivery))
            assertEquals("two", store.creations(account).getValue("org").revision)
            assertEquals("field", store.drafts(account)[chat])
            assertEquals("sent", store.sendQueue(account, chat)?.messages?.get("first"))
            later.open(account, me(account, "other"))
            assertFalse(later.saveCreation(account, "org", null, first, null))
            later.open(account, me(account, "org"))
            assertTrue(later.creations(account).isEmpty())
            assertTrue(later.saveCreation(account, "org", null, first, null))
            later.eraseAll()
            assertFalse(later.saveCreation(account, "org", null, first, null))
            later.open(account, me(account, "org"))
            assertTrue(later.creations(account).isEmpty())
        }
}
