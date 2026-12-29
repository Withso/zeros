package build.zeros.android

import android.database.sqlite.SQLiteDatabase
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.cloud.AccountStore
import build.zeros.core.Placement
import build.zeros.core.SavedRead
import build.zeros.core.SavedReadChange
import build.zeros.core.SavedReadOwner
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Drafts
import build.zeros.core.composer.Pill
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.Words
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant

/** On a phone, because its own SQLite runs here. */
@RunWith(AndroidJUnit4::class)
class SavedDraftsTest {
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
    fun aLaterStartOfTheAppHasTheDraft() =
        runBlocking {
            val store = store()
            val words = Words("see \uE000 😀", mapOf('\uE000' to Pill.File("phone/App/Row.swift")))
            val draft = Draft(words, listOf(Tile("chat", TileContent.Chat("w", "c", "Easing"), TileState.Ready())))
            val drafts = Drafts(dana, store, this)
            drafts.change(chat) { draft }
            drafts.settled()

            val later = Drafts(dana, AccountStore(context).also { it.eraseAll(except = dana) }, this)
            later.restored()
            assertEquals(mapOf(chat to draft), later.all.value)
        }

    @Test
    fun aDraftIsReplacedAndErased() =
        runBlocking {
            val store = store()
            val other = chat.copy(chatId = "CHAT")
            store.save(dana, chat, "first")
            store.save(dana, other, "other")
            store.save(dana, address("ORG-1", "WORKSPACE-1"), "second")
            assertEquals(mapOf(chat to "second", other to "other"), store.drafts(dana))
            store.save(dana, chat, null)
            assertEquals(mapOf(other to "other"), store.drafts(dana))
        }

    @Test
    fun aDraftCanBeLongerThanOneRowCanHold() =
        runBlocking {
            val store = store()
            val long = "a" + "😀".repeat(1_500_000)
            store.save(dana, chat, long)
            store.save(dana, chat.copy(chatId = "chat-2"), long.reversed())
            assertEquals(mapOf(chat to long, chat.copy(chatId = "chat-2") to long.reversed()), store.drafts(dana))
            store.save(dana, chat, "short")
            assertEquals("short", store.drafts(dana)[chat])
        }

    @Test
    fun aFailedMoveKeepsExactlyOneDraftAfterRestart() =
        runBlocking {
            val store = store()
            val drafts = Drafts(dana, store, this)
            val draft = Draft(Words("one message"))
            drafts.change(chat) { draft }
            drafts.settled()
            database { execSQL("CREATE TRIGGER full BEFORE INSERT ON draft BEGIN SELECT RAISE(ABORT, 'full'); END") }
            drafts.move(chat, chat.copy(chatId = "next"))
            drafts.settled()
            val later = Drafts(dana, store(), this)
            later.restored()
            assertEquals(mapOf(chat to draft), later.all.value)
        }

    @Test
    fun aSaveThatFailsLeavesTheDraftBefore() =
        runBlocking {
            val store = store()
            store.save(dana, chat, "first")
            database { execSQL("CREATE TRIGGER full BEFORE INSERT ON draft BEGIN SELECT RAISE(ABORT, 'full'); END") }
            store.save(dana, chat, "second")
            assertEquals("first", store.drafts(dana)[chat])
        }

    @Test
    fun whatTheAccountCannotSeeAnyMoreIsErased() =
        runBlocking {
            val store = store("org-1", "org-2")
            val second = address("org-1", "workspace-2")
            val other = address("org-2", "workspace-3")
            for (each in listOf(chat, second, other)) store.save(dana, each, "words")

            store.eraseWorkspace(dana, Placement.Cloud, "WORKSPACE-1")
            assertEquals(setOf(second, other), store.drafts(dana).keys)
            store.open(dana, me(dana, "org-1"))
            store.save(dana, other, "words")
            assertEquals(setOf(second), store.drafts(dana).keys)
            store.open(dana, me(dana, "org-1", "org-2"))
            assertEquals(setOf(second), store.drafts(dana).keys)

            store.eraseAll()
            store.save(dana, second, "words")
            assertTrue(store.drafts(dana).isEmpty())
            store.open(dana, me(dana, "org-1"))
            assertTrue(store.drafts(dana).isEmpty())
        }

    @Test
    fun theDatabaseOfTheVersionBeforeKeepsItsReads() =
        runBlocking {
            val time = Instant.ofEpochMilli(1_766_000_000_123)
            val owner = SavedReadOwner.Organization("org-1")
            store().save(dana, listOf(SavedReadChange(owner, "list", "value")), time)
            database {
                execSQL("DROP TABLE draft")
                version = 2
            }

            val store = store()
            assertEquals(SavedRead("value", time), store.read(dana, owner, "list"))
            store.save(dana, chat, "words")
            assertEquals("words", store.drafts(dana)[chat])
        }

    private suspend fun store(vararg organizations: String = arrayOf("org-1")) =
        AccountStore(context).also { it.open(dana, me(dana, *organizations)) }

    private fun database(change: SQLiteDatabase.() -> Unit) {
        val file = folder.walk().single { it.isFile && it.extension == "db" }
        SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE).use(change)
    }

    private fun address(
        organization: String,
        workspace: String,
    ) = ChatAddress(WorkspaceAddress(Placement.Cloud, organization, workspace), "chat")
}

internal suspend fun AccountStore.save(
    account: AccountKey,
    chat: ChatAddress,
    draft: String?,
) {
    saveDrafts(account, mapOf(chat to draft))
}
