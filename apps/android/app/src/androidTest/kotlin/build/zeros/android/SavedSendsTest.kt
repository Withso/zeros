package build.zeros.android

import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.cloud.AccountStore
import build.zeros.core.Placement
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.Transcript
import build.zeros.core.send.NewDraft
import build.zeros.core.send.SendQueueChange
import build.zeros.core.send.SubmittedDraft
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.IOException

/** On a phone, because its own SQLite runs here. */
@RunWith(AndroidJUnit4::class)
class SavedSendsTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val folder = context.noBackupFilesDir.resolve("accounts")
    private val dana = AccountKey("alpha", "dana")
    private val eli = AccountKey("alpha", "eli")
    private val chat = address("org-1", "workspace-1")

    @Before
    @After
    fun forgetEverything() {
        folder.deleteRecursively()
    }

    @Test
    fun aLaterStartOfTheAppHasTheMessages() =
        runBlocking {
            val store = store()
            assertNull(store.saved(chat))
            assertTrue(store.save(dana, chat, change("head", "a" to "first 😀", "b" to "")))
            assertTrue(store.save(dana, chat.copy(chatId = "stop"), change("only a head")))

            val later = AccountStore(context)
            later.eraseAll(except = dana)
            val saved = "head" to mapOf("a" to "first 😀", "b" to "")
            assertEquals(saved, later.saved(chat))
            assertEquals(saved, later.saved(address("ORG-1", "WORKSPACE-1")))
            assertEquals("only a head" to emptyMap<String, String>(), later.saved(chat.copy(chatId = "stop")))
            assertNull(later.saved(chat.copy(chatId = "CHAT")))
            assertEquals(listOf(chat), later.chatsWithSends(dana, "ORG-1"))
        }

    @Test
    fun aQueueRowAndItsNewDraftMoveTogetherOrNeitherChanges() =
        runBlocking {
            val store = store()
            val next = chat.copy(chatId = "next")
            val move = SendQueueChange(null, emptyMap(), setOf("one"), NewDraft(next.chatId, "changed"))
            assertTrue(store.save(dana, chat, change("queue", "one" to "first")))
            database {
                execSQL(
                    "CREATE TRIGGER full BEFORE DELETE ON send_queue BEGIN SELECT RAISE(ABORT, 'full'); END",
                )
            }
            assertFalse(store.save(dana, chat, move))
            val later = store()
            assertEquals("queue" to mapOf("one" to "first"), later.saved(chat))
            assertEquals(emptyMap<ChatAddress, String>(), later.drafts(dana))
            database { execSQL("DROP TRIGGER full") }
            assertTrue(later.save(dana, chat, move))
            val restarted = store()
            assertNull(restarted.saved(chat))
            assertEquals(mapOf(next to "changed"), restarted.drafts(dana))
        }

    @Test
    fun aChangeLeavesEveryOtherMessage() =
        runBlocking {
            val store = store()
            val other = chat.copy(chatId = "chat-2")
            store.save(dana, chat, change("1", "a" to "a", "b" to "b", "c" to "c"))
            store.save(dana, other, change("1", "a" to "other"))
            store.save(dana, chat, change("2", "b" to "changed", "d" to "d", gone = setOf("c", "unknown")))
            assertEquals("2" to mapOf("a" to "a", "b" to "changed", "d" to "d"), store.saved(chat))
            assertEquals("1" to mapOf("a" to "other"), store.saved(other))

            store.save(dana, chat, change("3", gone = setOf("a", "b", "d")))
            assertEquals("3" to emptyMap<String, String>(), store.saved(chat))
            assertEquals(listOf(other), store.chatsWithSends(dana, "org-1"))
        }

    @Test
    fun everyMessageOfTheAccountIsFoundWhereverItGoes() =
        runBlocking {
            val store = store()
            val long = "a" + "😀".repeat(1_500_000)
            val other = ChatAddress(chat.workspace.copy(workspaceId = "ws-2"), "chat-2")
            store.save(dana, chat, change("1", "a" to "first", "b" to long))
            store.save(dana, other, change("1", "a" to "second"))
            assertEquals(setOf("first", long, "second"), store.messages(dana).toSet())

            database { execSQL("DELETE FROM send_message WHERE message = 'b' AND part = 0") }
            assertThrows(IOException::class.java) { runBlocking { store.messages(dana) } }
            Unit
        }

    @Test
    fun nothingStaysWhenAllIsSent() =
        runBlocking {
            val store = store()
            assertTrue(store.save(dana, chat, change(null)))
            store.save(dana, chat, change("head", "a" to "a", "b" to "b"))
            assertTrue(store.save(dana, chat, change(null, gone = setOf("a", "b"))))
            assertNull(store.saved(chat))
            database {
                assertEquals(0L, DatabaseUtils.queryNumEntries(this, "send_queue"))
                assertEquals(0L, DatabaseUtils.queryNumEntries(this, "send_message"))
            }
        }

    @Test
    fun aMessageCanBeLongerThanOneRowCanHold() =
        runBlocking {
            val store = store()
            // Every cut would fall inside a character.
            val long = "a" + "😀".repeat(1_500_000)
            store.save(dana, chat, change("head", "a" to long, "b" to "short", "c" to long.reversed()))
            assertEquals("head" to mapOf("a" to long, "b" to "short", "c" to long.reversed()), store.saved(chat))

            store.save(dana, chat, change("head", "a" to "short"))
            assertEquals("head" to mapOf("a" to "short", "b" to "short", "c" to long.reversed()), store.saved(chat))
        }

    @Test
    fun halfOfACharacterTakesNothingElseWithIt() =
        runBlocking {
            val store = store()
            val half = "😀".take(1)
            store.save(dana, chat, change("""["$half"]""", "a" to """{"text":"cut $half"}"""))
            assertEquals("""["?"]""" to mapOf("a" to """{"text":"cut ?"}"""), store.saved(chat))
        }

    @Test
    fun theQueueAndRemainingFieldCommitOrRollBackTogether() =
        runBlocking {
            val store = store()
            store.save(dana, chat, "original and later")
            val change =
                SendQueueChange("head", mapOf("a" to "original"), emptySet(), submitted = SubmittedDraft("later"))
            database { failBefore("INSERT ON send_message") }
            assertFalse(store.save(dana, chat, change))
            assertEquals("original and later", store.drafts(dana)[chat])
            assertNull(store.saved(chat))
            database { execSQL("DROP TRIGGER full") }
            assertTrue(store.save(dana, chat, change))
            val later = store()
            assertEquals("later", later.drafts(dana)[chat])
            assertEquals("head" to mapOf("a" to "original"), later.saved(chat))
            val edit = SendQueueChange("saved", mapOf("a" to "changed"), emptySet(), submitted = SubmittedDraft(null))
            assertTrue(later.save(dana, chat, edit))
            assertNull(later.drafts(dana)[chat])
            assertEquals("saved" to mapOf("a" to "changed"), later.saved(chat))
        }

    @Test
    fun aSaveThatFailsChangesNothingAndSaysSo() =
        runBlocking {
            val store = store()
            store.save(dana, chat, change("1", "a" to "a", "b" to "b"))
            val next = change("2", "b" to "changed", "c" to "c", gone = setOf("a"))
            for (step in listOf("DELETE ON send_message", "INSERT ON send_message", "UPDATE ON send_queue")) {
                database { failBefore(step) }
                assertFalse(store.save(dana, chat, next))
                assertEquals("1" to mapOf("a" to "a", "b" to "b"), store.saved(chat))
                database { execSQL("DROP TRIGGER full") }
            }
            assertTrue(store.save(dana, chat, next))
            assertEquals("2" to mapOf("b" to "changed", "c" to "c"), store.saved(chat))

            val new = chat.copy(chatId = "chat-2")
            database {
                execSQL(
                    "CREATE TRIGGER full BEFORE INSERT ON send_message BEGIN SELECT RAISE(ABORT, 'full'); END",
                )
            }
            assertFalse(store.save(dana, new, change("1", "a" to "a")))
            assertNull(store.saved(new))
        }

    @Test
    fun aStorageThatCannotBeOpenedIsNotAnEmptyOne() =
        runBlocking {
            folder.writeText("no folder")
            val store = store()
            assertFalse(store.save(dana, chat, change("head", "a" to "a")))
            assertUnreadable(store, dana, chat)

            folder.delete()
            assertTrue(store.save(dana, chat, change("head", "a" to "a")))
            assertEquals("head" to mapOf("a" to "a"), store.saved(chat))
        }

    @Test
    fun aMessageThatIsNotWholeIsNeverTakenForNone() =
        runBlocking {
            val store = store()
            val other = chat.copy(chatId = "chat-2")
            store.save(dana, other, change("head", "a" to "a"))
            for (missing in listOf("part = 0", "part = 1", "part = 2", "message = 'a'", "message = 'b'")) {
                store.save(dana, chat, change("head", "a" to "a", "b" to "b".repeat(700_000)))
                database {
                    val row = "(SELECT id FROM send_queue WHERE chat = 'chat')"
                    assertTrue(delete("send_message", "queueRow = $row AND $missing", null) > 0)
                }
                assertUnreadable(store, dana, chat)
                assertEquals("head" to mapOf("a" to "a"), store.saved(other))
                assertEquals(setOf(chat, other), store.chatsWithSends(dana, "org-1").toSet())
                store.save(dana, chat, change(null))
            }
            database { execSQL("DROP TABLE send_message") }
            assertUnreadable(store, dana, other)
            assertFalse(store.save(dana, other, change("head", "b" to "b")))
        }

    @Test
    fun aSaveIsOverWhenTheDiskHasIt() =
        runBlocking {
            val store = store()
            store.save(dana, chat, change("head", "a" to "a"))
            // Only the connection that writes can tell how it does so.
            database {
                execSQL("CREATE TABLE seen (synchronous INTEGER)")
                execSQL(
                    """
                    CREATE TRIGGER see AFTER INSERT ON send_message
                    BEGIN INSERT INTO seen SELECT synchronous FROM pragma_synchronous; END
                    """,
                )
            }
            store.save(dana, chat, change("head", "b" to "b"))
            val later = AccountStore(context)
            later.eraseAll(except = dana)
            later.save(dana, chat, change("head", "c" to "c"))
            database {
                val full = 2L
                assertEquals(2L, DatabaseUtils.queryNumEntries(this, "seen", "synchronous = $full"))
                assertEquals(2L, DatabaseUtils.queryNumEntries(this, "seen"))
            }
        }

    /** Otherwise the app would take it that nothing waits, and never look again. */
    @Test
    fun whatCantBeReadNowIsNotNothing() =
        runBlocking {
            val store = store()
            store.save(dana, chat, change("head", "a" to "a"))
            database { execSQL("ALTER TABLE send_queue RENAME TO away") }
            assertThrows(IOException::class.java) { runBlocking { store.chatsWithSends(dana, "org-1") } }
            assertUnreadable(store, dana, chat)
            database { execSQL("ALTER TABLE away RENAME TO send_queue") }
            assertEquals(listOf(chat), store.chatsWithSends(dana, "org-1"))
        }

    @Test
    fun noAccountReadsOrChangesTheMessagesOfAnother() =
        runBlocking {
            val store = store()
            store.save(dana, chat, change("head", "a" to "of dana"))
            assertUnreadable(store, eli, chat)
            assertFalse(store.save(eli, chat, change("head", "a" to "of eli")))
            assertThrows(IOException::class.java) { runBlocking { store.chatsWithSends(eli, "org-1") } }
            store.eraseSends(eli, Placement.Cloud, "workspace-1")

            store.open(eli, me(eli, "org-1"))
            assertNull(store.saved(chat, eli))
            store.save(eli, chat, change("head", "a" to "of eli"))
            store.eraseSends(eli, Placement.Cloud, "workspace-1")
            assertNull(store.saved(chat, eli))
            assertEquals("head" to mapOf("a" to "of dana"), store.saved(chat))

            // Before the app knows who is signed in, nothing says that there is nothing.
            assertUnreadable(AccountStore(context), dana, chat)
        }

    @Test
    fun onlyTheEndOfTheAccessErasesMessages() =
        runBlocking {
            val store = store("org-1", "org-2")
            val second = address("org-1", "workspace-2")
            val other = address("org-2", "workspace-3")
            for (each in listOf(chat, chat.copy(chatId = "chat-2"), second, other)) {
                store.save(dana, each, change("head", "a" to each.chatId))
            }

            suspend fun saved(vararg organizations: String = arrayOf("org-1", "org-2")) =
                organizations.flatMap { store.chatsWithSends(dana, it) }.toSet()

            // These are about the saved copy of the session.
            store.erase(dana, chat)
            store.eraseWorkspace(dana, Placement.Cloud, "workspace-1")
            store.eraseOthers(dana, "org-1", Placement.Cloud, emptySet())
            assertEquals(setOf(chat, chat.copy(chatId = "chat-2"), second, other), saved())

            store.eraseSends(dana, Placement.Cloud, "WORKSPACE-1")
            assertEquals(setOf(second, other), saved())
            assertNull(store.saved(chat))

            store.open(dana, me(dana, "org-1"))
            assertUnreadable(store, dana, other)
            assertFalse(store.save(dana, other, change("head", "a" to "a")))
            assertEquals(setOf(second), saved("org-1"))
            store.open(dana, me(dana, "org-1", "org-2"))
            assertNull(store.saved(other))

            store.eraseAll()
            assertUnreadable(store, dana, second)
            store.open(dana, me(dana, "org-1"))
            assertNull(store.saved(second))
        }

    @Test
    fun theDatabaseOfTheVersionBeforeKeepsItsSessionsAndDrafts() =
        runBlocking {
            val transcript = Transcript(1, 0, emptyList(), opening = null, historyState = null)
            with(store()) {
                save(dana, chat, transcript, last = null)
                save(dana, chat, "draft")
            }
            database {
                execSQL("DROP TABLE send_message")
                execSQL("DROP TABLE send_queue")
                version = 3
            }

            val store = store()
            assertNull(store.saved(chat))
            assertTrue(store.save(dana, chat, change("head", "a" to "a")))
            assertEquals("head" to mapOf("a" to "a"), store.saved(chat))
            assertEquals(transcript, store.transcript(dana, chat))
            assertEquals(mapOf(chat to "draft"), store.drafts(dana))
        }

    private suspend fun AccountStore.saved(
        chat: ChatAddress,
        account: AccountKey = dana,
    ) = sendQueue(account, chat)?.let { it.head to it.messages }

    private fun assertUnreadable(
        store: AccountStore,
        account: AccountKey,
        chat: ChatAddress,
    ) {
        assertThrows(IOException::class.java) { runBlocking { store.sendQueue(account, chat) } }
    }

    private fun SQLiteDatabase.failBefore(step: String) =
        execSQL("CREATE TRIGGER full BEFORE $step BEGIN SELECT RAISE(ABORT, 'full'); END")

    private fun change(
        head: String?,
        vararg messages: Pair<String, String>,
        gone: Set<String> = emptySet(),
    ) = SendQueueChange(head, messages.toMap(), gone)

    private suspend fun store(vararg organizations: String = arrayOf("org-1")) =
        AccountStore(context).also { it.open(dana, me(dana, *organizations)) }

    private fun database(change: SQLiteDatabase.() -> Unit) {
        val file = folder.walk().single { it.isFile && it.extension == "db" }
        SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE).use {
            it.setForeignKeyConstraintsEnabled(true)
            it.change()
        }
    }

    private fun address(
        organization: String,
        workspace: String,
    ) = ChatAddress(WorkspaceAddress(Placement.Cloud, organization, workspace), "chat")
}
