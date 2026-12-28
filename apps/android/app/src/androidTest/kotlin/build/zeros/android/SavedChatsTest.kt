package build.zeros.android

import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.cloud.AccountStore
import build.zeros.core.Placement
import build.zeros.core.SavedRead
import build.zeros.core.SavedReadChange
import build.zeros.core.SavedReadOwner
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.HistoryState
import build.zeros.core.chat.Message
import build.zeros.core.chat.Transcript
import build.zeros.core.chat.TurnOpening
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant

/** On a phone, because its own SQLite runs here. */
@RunWith(AndroidJUnit4::class)
class SavedChatsTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val folder = context.noBackupFilesDir.resolve("accounts")
    private val dana = AccountKey("alpha", "dana")
    private val chat = address("org-1", "workspace-1")

    @Before
    @After
    fun forgetEverything() {
        folder.deleteRecursively()
    }

    @Test
    fun aProjectedRowKeepsItsEvidenceAcrossRestart() =
        runBlocking {
            val store = store()
            val first = transcript(3..5).copy(historyState = null)
            val message =
                first.messages.first().copy(
                    permission = WireJson.parseToJsonElement("""{"state":"allowed"}""").jsonObject,
                    result = WireJson.parseToJsonElement("""{"reason":"answered"}""").jsonObject,
                )
            val part = first.copy(messages = listOf(message) + first.messages.drop(1))
            store.save(dana, chat, part, last = null)
            val later = AccountStore(context)
            later.eraseAll(except = dana)
            assertEquals(part, later.transcript(dana, chat))
            later.save(dana, chat, first, last = part)
            assertEquals(first, later.transcript(dana, chat))
        }

    @Test
    fun aLaterStartOfTheAppReadsTheSession() =
        runBlocking {
            val store = store()
            val part = transcript(3..5)
            store.save(dana, chat, part, last = null)
            val empty = Transcript(1, 0, emptyList(), opening = null, historyState = null)
            store.save(dana, chat.copy(chatId = "empty"), empty, last = null)

            val later = AccountStore(context)
            later.eraseAll(except = dana)
            assertEquals(part, later.transcript(dana, chat))
            assertEquals(empty, later.transcript(dana, chat.copy(chatId = "empty")))
            assertNull(later.transcript(dana, chat.copy(chatId = "CHAT")))
            assertNull(later.transcript(AccountKey("alpha", "eli"), chat))
            assertEquals(part, later.transcript(dana, address("ORG-1", "WORKSPACE-1")))
        }

    @Test
    fun aSessionGrowsAtBothEndsAndItsMessagesChange() =
        runBlocking {
            val store = store()
            val first = transcript(3..5)
            store.save(dana, chat, first, last = null)
            val grown = transcript(0..700, revision = 8).copy(opening = null)
            store.save(dana, chat, grown, last = first)
            assertEquals(grown, store.transcript(dana, chat))

            val edited = grown.messages.map { if (it.index == 4) it.copy(payload = "{}") else it }
            store.save(dana, chat, grown.copy(revision = 9, messages = edited), last = grown)
            assertEquals(grown.copy(revision = 9, messages = edited), store.transcript(dana, chat))
        }

    @Test
    fun aFullContextIsRememberedForTheMessageAndTheOpening() =
        runBlocking {
            val store = store()
            val first = transcript(3..5).copy(historyState = null)
            val message =
                first.messages.first().copy(
                    contextFull = true,
                )
            val part =
                first.copy(
                    messages = listOf(message) + first.messages.drop(1),
                    opening = first.opening?.copy(contextFull = true),
                )
            store.save(dana, chat, part, last = null)
            val later = AccountStore(context)
            later.eraseAll(except = dana)
            assertEquals(part, later.transcript(dana, chat))
            later.save(dana, chat, first, last = part)
            assertEquals(first, later.transcript(dana, chat))
        }

    @Test
    fun nothingStaysOfMessagesThatTheSessionNoLongerHas() =
        runBlocking {
            val store = store()
            val copies =
                listOf(
                    transcript(0..99),
                    // Cut near its start, with new ones since.
                    transcript(70..109, revision = 6),
                    // So many new ones that there is a gap to the copy before.
                    transcript(300..399, revision = 7).copy(opening = null),
                    transcript(0..4, revision = 8),
                    transcript(0..-1, revision = 9),
                )
            for ((last, next) in (listOf(null) + copies).zip(copies)) {
                assertTrue(store.save(dana, chat, next, last))
                assertEquals(next, store.transcript(dana, chat))
            }
            database { assertEquals(1L, DatabaseUtils.queryNumEntries(this, "chat_message")) }
        }

    @Test
    fun aSaveThatFailsLeavesTheCopyAndSaysSo() =
        runBlocking {
            val store = store()
            val first = transcript(0..2)
            assertTrue(store.save(dana, chat, first, last = null))
            database {
                execSQL("CREATE TRIGGER full BEFORE INSERT ON chat_message BEGIN SELECT RAISE(ABORT, 'full'); END")
            }
            assertFalse(store.save(dana, chat, transcript(0..3, revision = 6), last = first))
            assertEquals(first, store.transcript(dana, chat))
            assertFalse(store.save(dana, address("org-2", "workspace-1"), first, last = null))
        }

    @Test
    fun aMessageCanBeLongerThanOneRowCanHold() =
        runBlocking {
            val store = store()
            val long = "a" + "😀".repeat(1_500_000)
            val messages = listOf(message(0), message(1).copy(payload = long), message(2))
            val opening = TurnOpening("opening", "text", long, 1)
            val before = transcript(0..2).copy(messages = messages, opening = opening)
            store.save(dana, chat, before, last = null)
            assertEquals(before, store.transcript(dana, chat))

            val after = before.copy(revision = 6, messages = messages.map { it.copy(payload = "") })
            store.save(dana, chat, after, last = before)
            assertEquals(after, store.transcript(dana, chat))
        }

    @Test
    fun aCopyThatIsNotWholeIsNone() =
        runBlocking {
            val store = store()
            for (missing in listOf(3, 4, 5)) {
                store.save(dana, chat, transcript(3..5), last = null)
                database { execSQL("DELETE FROM chat_message WHERE position = $missing") }
                val read = AccountStore(context).also { it.eraseAll(except = dana) }.transcript(dana, chat)
                // Without its oldest message it is still the newest part of the session.
                assertEquals(if (missing == 3) transcript(4..5) else null, read)
            }
        }

    @Test
    fun whatTheAccountCannotSeeAnyMoreIsErased() =
        runBlocking {
            val store = store("org-1", "org-2")
            val second = address("org-1", "workspace-2")
            val other = address("org-2", "workspace-3")
            val all = listOf(chat, chat.copy(chatId = "chat-2"), second, other)

            suspend fun saved() = all.filter { store.transcript(dana, it) != null }
            for (each in all) store.save(dana, each, transcript(0..2), last = null)
            assertEquals(all, saved())

            store.erase(dana, chat.copy(chatId = "chat-2"))
            assertEquals(listOf(chat, second, other), saved())
            store.eraseOthers(dana, "ORG-1", Placement.Cloud, setOf("WORKSPACE-2"))
            assertEquals(listOf(second, other), saved())
            store.eraseWorkspace(dana, Placement.Cloud, "WORKSPACE-2")
            assertEquals(listOf(other), saved())

            store.open(dana, me(dana, "org-1"))
            store.save(dana, other, transcript(0..2), last = null)
            assertEquals(emptyList<ChatAddress>(), saved())
            store.open(dana, me(dana, "org-1", "org-2"))
            assertEquals(emptyList<ChatAddress>(), saved())

            store.eraseAll()
            store.save(dana, chat, transcript(0..2), last = null)
            assertEquals(emptyList<ChatAddress>(), saved())
        }

    @Test
    fun aChangeAfterTheCopyWasErasedSavesAllOfIt() =
        runBlocking {
            val store = store()
            val first = transcript(0..2)
            store.save(dana, chat, first, last = null)
            store.erase(dana, chat)
            store.save(dana, chat, transcript(0..3, revision = 6), last = first)
            assertEquals(transcript(0..3, revision = 6), store.transcript(dana, chat))
        }

    @Test
    fun theDatabaseOfTheFirstVersionKeepsItsReads() =
        runBlocking {
            val time = Instant.ofEpochMilli(1_766_000_000_123)
            val owner = SavedReadOwner.Organization("org-1")
            store().save(dana, listOf(SavedReadChange(owner, "list", "value")), time)
            database {
                execSQL("DROP TABLE chat_message")
                execSQL("DROP TABLE chat")
                version = 1
            }

            val store = store()
            assertEquals(SavedRead("value", time), store.read(dana, owner, "list"))
            store.save(dana, chat, transcript(0..2), last = null)
            assertEquals(transcript(0..2), store.transcript(dana, chat))
        }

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

    private fun transcript(
        indices: IntRange,
        revision: Long = 5,
    ) = Transcript(
        revision = revision,
        messageCount = indices.last + 1,
        messages = indices.map(::message),
        opening = TurnOpening("opening", "text", "{}", 1),
        historyState = HistoryState(3, beforeEpoch = null),
    )

    private fun message(index: Int) = Message(index, "message-$index", "text", """{"text":"$index"}""", 1_000L + index)
}
