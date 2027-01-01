package build.zeros.android.session

import android.database.sqlite.SQLiteDatabase
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.cloud.AccountStore
import build.zeros.core.MeResponse
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.Draft
import build.zeros.core.send.SavedSends
import build.zeros.core.send.SendQueueChange
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith

/** The screens can disappear on either side of the commit to the account database. */
@RunWith(AndroidJUnit4::class)
class DraftTransferTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val account = AccountKey("alpha", SampleAccount.ID)
    private val folder get() = compose.activity.noBackupFilesDir.resolve("accounts")
    private val workspace = app.cloud.running
    private val old = workspace.chats.first()
    private val field = compose.onNode(hasSetTextAction())
    private val unnamed = compose.onNode(hasText(workspace.name) and hasText("zeros"))

    private fun button(name: String) = compose.onNodeWithContentDescription(name)

    private val send = button("Send")
    private val prompts get() = app.cloud.requests.filter { it.method == "POST" && it.path.endsWith("/prompts") }
    private val route = "POST /v1/cloud-v2/workspaces/{id}/prompts"
    private val respond = app.cloud.routes.getValue(route)
    private val disk get() = checkNotNull(app.disk)
    private val stored get() = runBlocking { disk.drafts(account) }

    private val started = CompletableDeferred<Unit>()
    private val allow = CompletableDeferred<Unit>()
    private val committed = CompletableDeferred<Unit>()
    private val publish = CompletableDeferred<Unit>()

    @Before
    fun prepare() {
        clean()
        app.disk = AccountStore(compose.activity)
        runBlocking { disk.open(account, WireJson.decodeFromJsonElement(MeResponse.serializer(), SampleAccount.me())) }
        app.queue =
            object : SavedSends by disk {
                override suspend fun save(
                    account: AccountKey,
                    chat: ChatAddress,
                    change: SendQueueChange,
                ): Boolean {
                    if (change.moved == null) return disk.save(account, chat, change)
                    started.complete(Unit)
                    allow.await()
                    val saved = disk.save(account, chat, change)
                    committed.complete(Unit)
                    publish.await()
                    return saved
                }
            }
        app.cloud.routes[OPTIONS] = { agentOptions(workspace.id) }
        app.start()
        enter()
    }

    @After
    fun clean() {
        folder.deleteRecursively()
    }

    private fun tap(label: String) {
        val matches = compose.onAllNodesWithText(label, useUnmergedTree = true)

        fun index() = matches.fetchSemanticsNodes().indexOfFirst { it.layoutInfo.isPlaced }
        app.waitUntil { index() >= 0 }
        matches[index()].performClick()
        compose.waitForIdle()
    }

    private fun enter() {
        tap(workspace.name)
        app.waitUntil { app.drafts.isRestored && field.isDisplayed() }
        compose.waitForIdle()
    }

    private fun refuse() {
        app.cloud.routes[route] =
            { throw SampleRefusal(409, "agent_login_required", "Connect your claude account", "claude") }
        field.performClick().performTextInput("Continue here")
        send.performClick()
        val choose = compose.onNodeWithText("Choose an agent")
        app.waitUntil { choose.isDisplayed() }
        app.closeKeyboard()
        compose.mainClock.advanceTimeBy(600)
        choose.performClick()
        tap("Cursor")
        app.waitUntil { started.isCompleted }
        app.cloud.routes[route] = respond
    }

    private fun switch() {
        tap("Haiku 4.5")
        tap("Claude Code")
        tap("Cursor")
    }

    private fun restore() {
        app.resetPhone()
        enter()
        if (!unnamed.isDisplayed()) {
            tap(workspace.name)
            tap("New chat")
        }
        app.waitUntil { field.isDisplayed() }
        compose.waitForIdle()
    }

    private fun sendToCursor(text: String) {
        val chat = stored.keys.single()
        assertNotEquals(old.id, chat.chatId)
        field.assertTextContains(text)
        val count = prompts.size
        send.performClick()
        app.waitUntil { prompts.size > count }
        val sent = prompts.last().body
        assertEquals(chat.chatId, sent.text("chatId"))
        assertEquals("cursor", sent.text("agentId"))
        assertEquals("default", sent.text("model"))
        assertTrue(stored.isEmpty())
    }

    @Test
    fun deletedQueueRestartsOnBothSidesOfTheRecoveryCommit() {
        app.cloud.routes[route] = {
            app.cloud.chats.delete(old)
            throw SampleRefusal(409, "conversation_deleted")
        }
        field.performClick().performTextInput("Keep these words")
        send.performClick()
        app.waitUntil { started.isCompleted }
        assertTrue(stored.isEmpty())
        assertEquals(1, runBlocking { disk.messages(account) }.size)
        app.resetPhone()
        enter()
        allow.complete(Unit)
        app.waitUntil { committed.isCompleted }
        assertTrue(runBlocking { disk.messages(account) }.isEmpty())
        val (to, text) = stored.entries.single()
        assertNotEquals(old.id, to.chatId)
        val draft = WireJson.decodeFromString<Draft>(text)
        assertEquals("Keep these words", draft.words.text)
        assertEquals("claude", draft.choice?.agent)
        app.resetPhone()
        enter()
        app.waitUntil { app.drafts.unsent.value.keys == setOf(to) }
        assertEquals(1, prompts.size)
        assertEquals(setOf(to), stored.keys)
    }

    @Test
    fun onlyTheMoveCanTakeTheQueueRow() {
        refuse()
        button("Save").assertIsNotEnabled().performClick()
        allow.complete(Unit)
        publish.complete(Unit)
        app.waitUntil { unnamed.isDisplayed() }
        compose.waitForIdle()
        assertEquals(1, app.drafts.all.value.size)
        assertEquals(1, stored.size)
        assertEquals(1, prompts.size)
    }

    @Test
    fun typingThenLeavingDuringTheWriteFollowsTheMessage() {
        refuse()
        field.performTextReplacement("Keep the revision")
        button("Back").performClick()
        app.waitUntil { compose.onNodeWithText(app.cloud.asleep.name).isDisplayed() }
        allow.complete(Unit)
        publish.complete(Unit)
        app.waitUntil {
            app.drafts.all.value.keys
                .singleOrNull()
                ?.chatId
                ?.let { it != old.id } == true
        }
        assertEquals(
            "Keep the revision",
            app.drafts.all.value.values
                .single()
                .words.text,
        )
        app.waitUntil { stored.values.singleOrNull()?.contains("Keep the revision") == true }
        restore()
        sendToCursor("Keep the revision")
    }

    @Test
    fun restartingOnBothSidesOfTheMoveRestoresOneEditorThenOneDestination() {
        refuse()
        app.resetPhone()
        enter()
        app.waitUntil { button("Save").isDisplayed() }
        field.assertTextContains("Continue here")
        assertOnlySourceRevision("Continue here")
        assertEquals(1, runBlocking { disk.messages(account) }.size)
        allow.complete(Unit)
        switch()
        app.waitUntil { committed.isCompleted }
        assertTrue(runBlocking { disk.messages(account) }.isEmpty())
        restore()
        assertEquals(1, prompts.size)
        sendToCursor("Continue here")
    }

    @Test
    fun theQueueTransferIncludesTheChoiceBeforeTheScreenHearsAboutIt() {
        allow.complete(Unit)
        refuse()
        app.waitUntil { committed.isCompleted }
        assertTrue(runBlocking { disk.chatsWithSends(account, SampleAccount.ORGANIZATION) }.isEmpty())
        restore()
        assertEquals(1, prompts.size)
        sendToCursor("Continue here")
    }

    @Test
    fun theTransactionTakesTheLastChoiceAndRevisionBeforeItCommits() {
        refuse()
        field.performTextReplacement("Use the new wording")
        app.cloud.routes[OPTIONS] = {
            agentOptions(workspace.id, codex = true)
        }
        tap("Haiku 4.5")
        tap("Claude Code")
        tap("Codex")
        allow.complete(Unit)
        app.waitUntil { committed.isCompleted }
        restore()
        field.assertTextContains("Use the new wording")
        val target = stored.keys.single()
        send.performClick()
        app.waitUntil { prompts.size > 1 }
        assertEquals("codex", prompts.last().body.text("agentId"))
        assertEquals("gpt", prompts.last().body.text("model"))
        assertEquals(target.chatId, prompts.last().body.text("chatId"))
    }

    @Test
    fun losingOnlyTheChosenAgentNeverFallsBackToAnAvailableOne() {
        field.performClick().performTextInput("Cursor only")
        switch()
        app.waitUntil {
            stored.keys
                .singleOrNull()
                ?.chatId
                ?.let { it != old.id } == true
        }
        app.cloud.routes[OPTIONS] = {
            agentOptions(workspace.id, cursor = false)
        }
        restore()
        send.assertIsNotEnabled().performClick()
        field.assertTextContains("Cursor only")
        assertTrue(prompts.isEmpty())
        compose.onNodeWithText("Cursor").assertExists()
        app.cloud.routes[OPTIONS] = { agentOptions(workspace.id) }
        compose.mainClock.advanceTimeBy(61_000)
        compose.waitForIdle()
        send.assertIsEnabled()
        sendToCursor("Cursor only")
    }

    @Test
    fun aLaterDefaultCannotRedirectASavedDraft() {
        field.performClick().performTextInput("Inspect the change")
        switch()
        app.waitUntil {
            stored.keys
                .singleOrNull()
                ?.chatId
                ?.let { it != old.id } == true
        }
        tap(workspace.name)
        tap(old.title)
        button("More").performClick()
        tap("New chat")
        // The new chat inherits the workspace agent, independently of the saved draft.
        switch()
        assertEquals(
            "cursor",
            app.fields.composers.lastChoice
                ?.agent,
        )
        tap("Auto")
        tap("Cursor")
        tap("Claude Code")
        compose.waitForIdle()
        restore()
        assertEquals(
            "claude",
            app.fields.composers.lastChoice
                ?.agent,
        )
        sendToCursor("Inspect the change")
    }

    @Test
    fun wordsAfterCommitSurviveEvenBeforeTheQueueReturns() {
        allow.complete(Unit)
        refuse()
        app.waitUntil { committed.isCompleted }
        field.performTextReplacement("Revised after commit")
        compose.waitForIdle()
        assertTrue(stored.values.single().contains("Revised after commit"))
        restore()
        sendToCursor("Revised after commit")
    }

    @Test
    fun aFailedMoveAfterLeavingKeepsTheQueueEditor() {
        refuse()
        field.performTextReplacement("Leaving the editor")
        button("Back").performClick()
        app.waitUntil { compose.onNodeWithText(app.cloud.asleep.name).isDisplayed() }
        full()
        allow.complete(Unit)
        publish.complete(Unit)
        app.waitUntil { committed.isCompleted }
        compose.waitForIdle()
        enter()
        field.assertTextContains("Leaving the editor")
        assertOnlySourceRevision("Continue here")
        assertEquals(1, runBlocking { disk.messages(account) }.size)
        assertEquals(1, prompts.size)
        writable()
        compose.mainClock.advanceTimeBy(600)
        compose.onNodeWithText("Try again").performClick()
        app.waitUntil {
            stored.keys
                .singleOrNull()
                ?.chatId
                ?.let { it != old.id } == true
        }
        restore()
        sendToCursor("Leaving the editor")
    }

    private fun assertOnlySourceRevision(words: String) {
        val (address, text) = stored.entries.single()
        assertEquals(old.id, address.chatId)
        val draft = WireJson.decodeFromString<Draft>(text)
        assertTrue(draft.isEmpty)
        assertEquals(
            words,
            draft.revision
                ?.message
                ?.words
                ?.text,
        )
    }

    private fun writable() {
        val file = folder.walk().single { it.extension == "db" }
        SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE).use { db ->
            for (action in listOf("INSERT", "DELETE")) db.execSQL("DROP TRIGGER reject$action")
        }
    }

    @Test
    fun leavingRetriesAnEditWhenSpaceIsAvailableAgain() {
        compose.onNodeWithText("how does the run stream loader work on iOS?").performTouchInput { longClick() }
        tap("Edit and send again")
        app.waitUntil { stored.isNotEmpty() }
        full()
        field.performTextReplacement("Save when leaving")
        switch()
        app.waitUntil { compose.onNodeWithText("Phone is full, not saved").isDisplayed() }
        writable()
        button("Back").performClick()
        app.waitUntil { compose.onNodeWithText(app.cloud.asleep.name).isDisplayed() }
        compose.waitForIdle()
        assertTrue(stored.values.singleOrNull()?.contains("Save when leaving") == true)
        restore()
        sendToCursor("Save when leaving")
    }

    private fun full() {
        val file = folder.walk().single { it.extension == "db" }
        SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE).use { db ->
            for (action in listOf("INSERT", "DELETE")) {
                db.execSQL("CREATE TRIGGER reject$action BEFORE $action ON draft BEGIN SELECT RAISE(ABORT,'full'); END")
            }
        }
    }

    @Test
    fun failedTransferLeavesTheEditInPlace() {
        val original = "how does the run stream loader work on iOS?"
        compose.onNodeWithText(original).performTouchInput { longClick() }
        tap("Edit and send again")
        app.waitUntil { field.isDisplayed() }
        app.waitUntil { stored.values.singleOrNull()?.contains(original) == true }
        full()
        field.performTextReplacement("Unsaved revision")
        switch()
        compose.waitForIdle()
        assertTrue(compose.onNodeWithText("zeros · ${old.title}").isDisplayed())
        app.waitUntil { compose.onNodeWithText("Phone is full, not saved").isDisplayed() }
        field.assertTextContains("Unsaved revision")
        assertOnlySourceRevision(original)
        assertTrue(prompts.isEmpty())
        compose.mainClock.advanceTimeBy(600)
        compose.onNodeWithText("Try again").performClick()
        compose.waitForIdle()
        field.assertTextContains("Unsaved revision")
        assertOnlySourceRevision(original)
        assertTrue(prompts.isEmpty())
    }

    @Test
    fun failedMoveAndFailedSendKeepTheOriginalOnDisk() {
        field.performClick().performTextInput("Still mine")
        app.waitUntil { stored.isNotEmpty() }
        full()
        switch()
        assertEquals(
            old.id,
            app.drafts.all.value.keys
                .single()
                .chatId,
        )
        app.waitUntil { compose.onNodeWithText("Phone is full, not saved").isDisplayed() }
        send.performClick()
        compose.waitForIdle()
        app.waitUntil {
            app.drafts.all.value
                .isNotEmpty() || prompts.isNotEmpty()
        }
        assertTrue(prompts.isEmpty())
        app.resetPhone()
        enter()
        field.assertTextContains("Still mine")
        assertEquals(old.id, stored.keys.single().chatId)
    }
}
