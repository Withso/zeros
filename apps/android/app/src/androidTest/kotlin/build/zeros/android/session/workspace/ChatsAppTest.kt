package build.zeros.android.session.workspace

import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties.Selected
import androidx.compose.ui.semantics.SemanticsProperties.StateDescription
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleChanges
import build.zeros.android.cloud.SampleChat
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.SampleRequest
import build.zeros.android.cloud.SampleWorkspace
import build.zeros.android.cloud.hasFeature
import build.zeros.android.pressBack
import build.zeros.core.home.AccountPlace
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.time.ZonedDateTime

/** What a person does with the chats of a workspace, from Home and back, in the whole app on a server in memory. */
@RunWith(AndroidJUnit4::class)
class ChatsAppTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val workspace = app.cloud.running
    private val rows = workspace.chats[0]
    private val snapshots = workspace.chats[1]
    private val easing = workspace.chats[2]
    private val note = workspace.chats[3]

    // The way of a person.

    private fun open(workspace: SampleWorkspace = this.workspace) {
        // The menu asks how many files changed, which is nothing for these tests.
        for (operation in listOf("git.status", "git.diff")) {
            app.cloud.operations.putIfAbsent(operation) { _, _ -> throw SampleRefusal(500, "INTERNAL_ERROR") }
        }
        app.start()
        waitForHome()
        enter(workspace)
    }

    private fun waitForHome() = app.waitUntil { app.cloud.workspaces.all { isThere(it.name) } }

    private fun enter(
        workspace: SampleWorkspace = this.workspace,
        chat: SampleChat = workspace.chats.first(),
    ) {
        tap(workspace.name)
        val place = if (chat.title == workspace.name) "zeros" else "zeros · ${chat.title}"
        app.waitUntil { compose.onNode(hasText(workspace.name) and hasText(place)).isDisplayed() }
        app.waitUntil { compose.onNodeWithContentDescription("More").isDisplayed() }
    }

    /** All of the bar's title is one element for a screen reader. */
    private fun waitForChat(name: String) = app.waitUntil { compose.onNodeWithText("zeros · $name").isDisplayed() }

    private fun waitForUnnamedChat() =
        app.waitUntil { compose.onNode(hasText(workspace.name) and hasText("zeros")).isDisplayed() }

    private fun text(text: String): SemanticsNodeInteraction = compose.onNodeWithText(text)

    private fun isThere(text: String) = compose.onAllNodes(hasText(text)).fetchSemanticsNodes().isNotEmpty()

    private fun waitFor(text: String) = app.waitUntil { isThere(text) }

    private fun waitWithout(text: String) = app.waitUntil { !isThere(text) }

    private fun tap(text: String) {
        text(text).performClick()
    }

    private fun waitForNewChat() {
        app.waitUntil { compose.onNodeWithContentDescription("Close").isDisplayed() }
        text("New chat").assertIsDisplayed()
    }

    private fun tapMore(row: String) {
        compose.onNodeWithContentDescription("More").performClick()
        tap(row)
    }

    private fun openMenu() {
        tap(workspace.name)
        text("All chats").assertIsDisplayed()
    }

    private fun openAllChats() {
        openMenu()
        tap("All chats")
        waitFor(SEARCH)
        waitWithout("All chats")
    }

    private val isRow = SemanticsMatcher.keyIsDefined(Selected)

    /** What stands in the menu under the title, in the order of the workspace. */
    private fun menu(): List<String> {
        openMenu()
        // The row that starts a new one has the same words as a new one, but can't be the one on screen.
        val names = workspace.chats.map { it.title } + "New chat"
        val shown = names.filter { compose.onAllNodes(hasText(it) and isRow).fetchSemanticsNodes().isNotEmpty() }
        compose.pressBack()
        waitWithout("All chats")
        return shown
    }

    /** What a row says about its chat, without a word for one that just rests. */
    private fun waitForState(
        chat: SampleChat,
        words: String?,
    ) = app.waitUntil {
        compose
            .onNode(hasText(chat.title) and isRow)
            .fetchSemanticsNode()
            .config
            .getOrNull(StateDescription) == words
    }

    private fun submit(words: String) {
        compose.onNode(hasSetTextAction()).performTextInput(words)
        compose.onNodeWithContentDescription("Send").performClick()
    }

    private fun send(words: String) {
        submit(words)
        app.waitUntil { isSaid(words) }
    }

    private fun checkQueued(words: String) {
        app.waitUntil { text("1 queued").isDisplayed() }
        tap("1 queued")
        compose.onNode(hasText(words) and hasStateDescription("1 of 1")).assertIsDisplayed()
    }

    private fun isSaid(words: String) =
        compose.onAllNodes(hasText(words) and !hasSetTextAction()).fetchSemanticsNodes().isNotEmpty()

    private fun undo() = compose.onNodeWithText("Undo", useUnmergedTree = true)

    /** The changes of chats that reached the server. */
    private val edits: List<SampleRequest> get() = app.cloud.requests.filter { it.path.endsWith("/edit") }

    private fun isStopAsked() = app.cloud.requests.any { it.path.endsWith("/prompts/stop") }

    private fun save(name: String) = Screenshots.save(compose.pictureWithDialogs(), "app-rooms-$name")

    // Looking.

    @Test
    fun sessionExtrasFindsWorkThatFinishedWhileTheAppWasClosed() {
        open()
        openMenu()
        tap(snapshots.title)
        waitForChat(snapshots.title)
        openMenu()
        tap(rows.title)
        waitForChat(rows.title)
        compose.mainClock.advanceTimeBy(5_000)
        app.resetPhone {
            app.cloud.say(snapshots, SampleMessages.person("Test the changes"), SampleMessages.agent("Tests passed"))
            app.cloud.git.endTurn(snapshots, SampleChanges.redesign)
            app.cloud.say(snapshots, SampleMessages.person("later", turn = "cancelled"))
        }
        waitForHome()
        enter()
        compose.mainClock.advanceTimeBy(5_000)
        openMenu()
        val state =
            compose
                .onNode(
                    hasText(snapshots.title) and isRow,
                ).fetchSemanticsNode()
                .config
                .getOrNull(StateDescription)
        assertEquals("Done", state)
        Screenshots.save(compose.pictureWithDialogs(), "session-137")
        tap(snapshots.title)
        waitForChat(snapshots.title)
        waitFor("Tests passed")
        openMenu()
        waitForState(snapshots, "On screen")
    }

    @Test
    fun theTitleLeadsToAnotherChatAndBack() {
        open()
        openMenu()
        app.cloud.status(rows, LiveState.Working)
        waitForState(rows, "On screen, Working")
        app.cloud.status(easing, LiveState.Working)
        waitForState(easing, "Working")
        app.cloud.status(easing, LiveState.Idle)
        waitForState(easing, "Done")
        app.cloud.status(snapshots, LiveState.Waiting)
        waitForState(snapshots, "Needs input")
        waitForState(note, null)
        compose.onNodeWithContentDescription("Back").assertDoesNotExist()
        save("menu")

        tap(easing.title)
        waitForChat(easing.title)
        openMenu()
        waitForState(easing, "On screen")
        tap(rows.title)
        waitForChat(rows.title)
        compose.pressBack()
        waitForHome()
    }

    @Test
    fun projectNamesCanBeChangedFromView() {
        app.start()
        waitForHome()
        compose.onNodeWithContentDescription("Filter workspaces").performClick()
        save("view-options")
        text("Project name").assertIsDisplayed()
        text("Show").assertDoesNotExist()
        text("Reset").assertDoesNotExist()
        tap("Project name")
        tap("Reset")
        text("Reset").assertDoesNotExist()
        compose.runOnIdle { app.fontScale = 2f }
        save("view-options-large")
    }

    @Test
    fun aDraftBeforeTheFirstSendLeadsEvenAWorkingChat() {
        val words = "Write a note about the change"
        open()
        tapMore("New chat")
        waitForNewChat()
        compose.onNode(hasSetTextAction()).performTextInput(words)
        app.waitUntil {
            app.drafts.unsent.value.values
                .any { it.words == words }
        }
        compose.onNodeWithContentDescription("Close").performClick()
        waitForChat(rows.title)
        openChatsWithActivity()
        save("first-draft")
        val draft = compose.onNode(hasText(words) and hasStateDescription("Unsent draft"))
        draft.assertIsDisplayed()
        assertTrue(draft.fetchSemanticsNode().boundsInRoot.top < text(rows.title).fetchSemanticsNode().boundsInRoot.top)
        text("New chat").assertDoesNotExist()
        compose.runOnIdle { app.fontScale = 2f }
        draft.assertIsDisplayed()
        save("first-draft-large")
        draft.performClick()
        waitForNewChat()
        compose.onNode(hasSetTextAction() and hasText(words)).assertIsDisplayed()
    }

    @Test
    fun aPendingPlanShowsWhatNeedsReview() {
        open()
        openAllChats()
        val plan =
            SampleMessage("review", "tool") { at ->
                buildJsonObject {
                    put("id", "review")
                    put("kind", "tool")
                    put("toolCallId", "review")
                    put("toolKind", "switch_mode")
                    put("title", "ExitPlanMode")
                    put("status", "pending")
                    put("createdAt", at)
                    putJsonObject("rawInput") { put("plan", "# Add a settings tab\nMove the filters.") }
                }
            }
        app.cloud.say(snapshots, SampleMessages.person("Make a plan", turn = "running"), plan)
        app.cloud.status(snapshots, LiveState.Waiting)
        waitFor("Add a settings tab")
        text("Make a plan").assertDoesNotExist()
        save("waiting-plan")
    }

    @Test
    fun workingAndFinishedChatsShowTheirStates() {
        open()
        openChatsWithActivity()
        save("all")
        text(LAST_OF_NOTE).assertDoesNotExist()
        compose.runOnIdle { app.fontScale = 2f }
        save("all-large")
    }

    private fun openChatsWithActivity() {
        openAllChats()
        waitFor(note.title)
        val question = pendingQuestion("Which screen first?")
        app.cloud.say(snapshots, question)
        app.cloud.status(rows, LiveState.Working)
        app.cloud.status(snapshots, LiveState.Waiting)
        waitForState(rows, "On screen, Working")
        app.cloud.status(easing, LiveState.Working)
        app.waitUntil { compose.onNode(hasText(easing.title) and hasStateDescription("Working")).isDisplayed() }
        app.cloud.status(easing, LiveState.Idle)
        app.waitUntil { compose.onNode(hasText(easing.title) and hasStateDescription("Done")).isDisplayed() }
        app.waitUntil { compose.onNode(hasText(snapshots.title) and hasStateDescription("Needs input")).isDisplayed() }
        waitFor("Which screen first?")
    }

    @Test
    fun allChatsLeadToEach() {
        open()
        openAllChats()
        waitFor(note.title)
        text(LAST_OF_NOTE).assertDoesNotExist()
        compose.onNodeWithContentDescription("More").assertDoesNotExist()
        text(workspace.name).assertIsDisplayed()
        tap(note.title)
        waitForChat(note.title)
        waitWithout(SEARCH)

        openAllChats()
        compose.onNode(hasText(note.title) and isRow).assertIsSelected()
        compose.pressBack()
        waitWithout(SEARCH)
        waitForChat(note.title)
        compose.pressBack()
        waitForHome()
        // The one that was looked at last.
        enter(chat = note)
    }

    @Test
    fun aHitOpensItsChat() {
        easing.isArchived = true
        open()
        openAllChats()
        compose.onNode(hasSetTextAction()).performTextInput("Each TILE")
        waitFor("Messages")
        // Every word counts, wherever it stands, and closed chats are searched too.
        app.waitUntil { isThere(easing.title) && isThere(rows.title) }
        text(note.title).assertDoesNotExist()
        save("search")
        tap(easing.title)
        waitForChat(easing.title)
        waitWithout(SEARCH)
        openAllChats()
        waitFor(note.title)
        assertEquals(emptyList<SampleRequest>(), edits)
    }

    @Test
    fun theWorkspaceOfAColleagueOffersOnlyWhatItCanDo() {
        val other = app.cloud.viewOnly
        open(other)
        waitFor("View only")
        text(other.name).assertHasNoClickAction()
        compose.onNodeWithContentDescription("More").performClick()
        listOf("Copy or share", "Workspace details").forEach { text(it).assertIsDisplayed() }
        listOf("New chat", "Changes", "Rename", "Mark as unread", "Close chat").forEach {
            text(it).assertDoesNotExist()
        }
        save("view-only")
    }

    // Changing.

    @Test
    fun aSuggestedTitleCannotReplaceANameFromAnotherDevice() {
        val route = "POST /v1/cloud-v2/workspaces/{id}/chats/{id}/edit"
        val edit = app.cloud.routes.getValue(route)
        app.cloud.routes[route] = { request ->
            workspace.chats.single { it.id == request.ids[1] }.title = "From another device"
            edit(request)
        }
        open()
        tapMore("New chat")
        waitForNewChat()
        send("Look at the loader")
        app.waitUntil { edits.isNotEmpty() }
        assertEquals("true", edits.single().body["onlyIfUntitled"].toString())
        waitForChat("From another device")
        assertEquals(1, edits.size)
    }

    @Test
    fun anOlderServerIsReadAgainBeforeNamingTheChat() {
        app.cloud.chats.supportsTitleGuard = false
        val route = "POST /v1/cloud-v2/workspaces/{id}/chats/{id}/edit"
        val edit = app.cloud.routes.getValue(route)
        app.cloud.routes[route] = { request ->
            workspace.chats.single { it.id == request.ids[1] }.title = "Already named"
            edit(request)
        }
        open()
        tapMore("New chat")
        waitForNewChat()
        send("Look at the loader")
        waitForChat("Already named")
        assertEquals("true", edits.single().body["onlyIfUntitled"].toString())
    }

    @Test
    fun anOlderServerCanStillNameANewChat() {
        app.cloud.chats.supportsTitleGuard = false
        open()
        tapMore("New chat")
        waitForNewChat()
        send("Look at the loader")
        app.waitUntil { edits.isNotEmpty() }
        assertEquals("true", edits.first().body["onlyIfUntitled"].toString())
        app.waitUntil { edits.size == 2 }
        assertEquals(false, "onlyIfUntitled" in edits.last().body)
        waitForChat("Loader on both phones")
    }

    @Test
    fun aNewNameStandsEverywhereAndStays() {
        open()
        tapMore("Rename")
        compose.onNode(hasSetTextAction()).performTextInput("  Rows that move ")
        save("rename")
        tap("Save")
        waitForChat("Rows that move")
        app.waitUntil { rows.title == "Rows that move" }
        assertEquals(false, "onlyIfUntitled" in edits.single().body)
        assertEquals("Rows that move", menu().first())
        compose.pressBack()
        waitForHome()
        // Another device tells nobody of a new name, so the list is read when it is looked at.
        note.title = "Release notes"
        enter()
        openAllChats()
        waitFor("Release notes")
        text("Rows that move").assertIsDisplayed()
        assertEquals(1, edits.size)
    }

    @Test
    fun aChatThatIsDeletedElsewhereTakesItsQuestionAlong() {
        open()
        tapMore("Rename")
        compose.onNode(hasSetTextAction()).performTextInput("Rows that move")
        app.cloud.chats.delete(rows)
        // The end of a turn is a reason to read the list again.
        app.cloud.status(easing, LiveState.Working)
        compose.mainClock.advanceTimeBy(A_MOMENT)
        app.cloud.status(easing, LiveState.Idle)
        // But not often.
        compose.mainClock.advanceTimeBy(A_WHILE)
        waitWithout("Rename chat")
        // One that finished comes before the others.
        waitForChat(easing.title)
        assertFalse(rows.title in menu())
        assertEquals(emptyList<SampleRequest>(), edits)
    }

    @Test
    fun theClosedListDatesTheCloseAndKeepsActivityOnAnOlderServer() {
        closedList(true)
    }

    @Test
    fun anOlderServerStillShowsTheLastActivity() {
        closedList(false)
    }

    private fun closedList(supported: Boolean) {
        app.cloud.chats.supportsClosedAt = supported
        val now = ZonedDateTime.now()
        val old = SampleChat("film", "First try with a film", now.minusDays(16).toInstant(), emptyList())
        old.isArchived = true
        old.closedAt = now.minusDays(5).toInstant().toEpochMilli()
        workspace.chats += old
        open()
        openAllChats()
        compose.onNodeWithContentDescription("1 closed chat").performSemanticsAction(SemanticsActions.Expand)
        waitFor(old.title)
        compose
            .onNode(
                hasText(old.title) and hasText(if (supported) "5 days ago" else "16 days ago"),
            ).assertIsDisplayed()
        if (supported) save("session-139-closed")
    }

    @Test
    fun aClosedChatComesBackWithUndo() {
        open()
        tapMore("Close chat")
        waitForChat(snapshots.title)
        text("Chat closed").assertIsDisplayed()
        save("closed")
        app.waitUntil { rows.isArchived }
        assertEquals(workspace.chats.map { it.title } - rows.title, menu())

        undo().performClick()
        waitForChat(rows.title)
        waitWithout("Chat closed")
        app.waitUntil { !rows.isArchived }
        assertEquals(workspace.chats.map { it.title }, menu())
    }

    @Test
    fun aClosedChatCanBeReadUntilSomebodyWritesInIt() {
        open()
        tapMore("Close chat")
        app.waitUntil { rows.isArchived }
        compose.mainClock.advanceTimeBy(A_WHILE)
        waitWithout("Chat closed")

        openAllChats()
        text(rows.title).assertDoesNotExist()
        // Without a finger, so its light doesn't stay on the picture.
        compose.onNodeWithContentDescription("1 closed chat").performSemanticsAction(SemanticsActions.Expand)
        waitFor(rows.title)
        save("all-closed")
        assertEquals(true, edits.single().hasFeature("chat-closed-at-v1"))
        val home = (app.home.place.value as AccountPlace.Inside).home
        val rooms = home.rooms.open(workspace.id)
        assertEquals(
            rows.closedAt,
            rooms.state.value
                .room(rows.id)
                ?.closedAt
                ?.toEpochMilli(),
        )
        tap(rows.title)
        waitForChat(rows.title)
        compose.onNodeWithContentDescription("More").performClick()
        text("Rename").assertIsDisplayed()
        text("Close chat").assertDoesNotExist()
        compose.pressBack()
        assertEquals(1, edits.size)

        // The message field does this with the first words that are sent.
        compose.runOnIdle {
            CoroutineScope(Dispatchers.Main.immediate).launch { rooms.reopen(rows.id) }
        }
        app.waitUntil { !rows.isArchived }
        assertEquals(false, edits.last().hasFeature("chat-closed-at-v1"))
        assertEquals(
            null,
            rooms.state.value
                .room(rows.id)
                ?.closedAt,
        )
        assertEquals(workspace.chats.map { it.title }, menu())
    }

    @Test
    fun theLastOneClosedLeavesANewOne() {
        listOf(snapshots, easing, note).forEach { it.isArchived = true }
        open()
        tapMore("Close chat")
        waitForUnnamedChat()
        app.waitUntil { rows.isArchived }
        undo().performClick()
        waitForChat(rows.title)
        assertEquals(listOf(rows.title), menu())
    }

    @Test
    fun anAgentAtWorkIsStoppedOnlyWithAYes() {
        open()
        app.cloud.status(rows, LiveState.Working)
        openMenu()
        waitForState(rows, "On screen, Working")
        compose.pressBack()
        tapMore("Close chat")
        text(QUESTION).assertIsDisplayed()
        save("question")
        tap("Cancel")
        waitWithout(QUESTION)
        assertEquals(LiveState.Working, rows.state)

        tapMore("Close chat")
        tap("Stop and close")
        waitForChat(snapshots.title)
        app.waitUntil { rows.isArchived }
        assertEquals(LiveState.Idle, rows.state)
        text("Chat closed").assertIsDisplayed()
        assertEquals(1, edits.size)
    }

    @Test
    fun whatWaitsDoesNotStartAnAgentThatIsStoppedToClose() {
        open()
        send("First")
        app.waitUntil { rows.state == LiveState.Working }
        submit("Second")
        checkQueued("Second")
        text("1 queued message").performSemanticsAction(SemanticsActions.OnClick)
        text("1 queued").assertIsDisplayed()
        text("Second").assertDoesNotExist()
        tapMore("Close chat")
        tap("Stop and close")
        waitForChat(snapshots.title)
        app.waitUntil { rows.isArchived }
        compose.mainClock.advanceTimeBy(A_WHILE)
        assertEquals(LiveState.Idle, rows.state)
        assertTrue(isStopAsked())
        assertEquals(1, app.cloud.prompts.sent.size)
        assertEquals(
            "First",
            app.cloud.prompts.sent
                .single()
                .text,
        )
    }

    @Test
    fun anAgentThatGoesOnKeepsItsChat() {
        app.cloud.chats.isStopHeard = false
        open()
        app.cloud.status(rows, LiveState.Working)
        openMenu()
        waitForState(rows, "On screen, Working")
        compose.pressBack()
        tapMore("Close chat")
        tap("Stop and close")
        waitForChat(snapshots.title)
        app.waitUntil { isStopAsked() }
        // The app gives it time to end by itself.
        compose.mainClock.advanceTimeBy(STOPPING)
        waitForChat(rows.title)
        waitFor("Couldn’t close the chat")
        assertFalse(rows.isArchived)
    }

    @Test
    fun aChangeThatTheServerRefusesIsPutBackAndSaysSo() {
        app.cloud.chats.refusal = SampleRefusal(409, "worker_update_required")
        open()
        tapMore("Rename")
        compose.onNode(hasSetTextAction()).performTextInput("Rows that move")
        tap("Save")
        waitFor("Couldn’t rename the chat")
        waitForChat(rows.title)
        save("refused")
        compose.mainClock.advanceTimeBy(A_WHILE)
        waitWithout("Couldn’t rename the chat")

        tapMore("Close chat")
        waitFor("Couldn’t close the chat")
        waitForChat(rows.title)
        text("Chat closed").assertDoesNotExist()
        assertEquals(workspace.chats.map { it.title }, menu())
    }

    @Test
    fun aLateRefusalIsSaidOverTheListToo() {
        val answer = CompletableDeferred<Unit>()
        val edit = app.cloud.routes.getValue(EDIT)
        app.cloud.routes[EDIT] = {
            answer.await()
            edit(it)
        }
        app.cloud.chats.refusal = SampleRefusal(409, "worker_update_required")
        open()
        tapMore("Rename")
        compose.onNode(hasSetTextAction()).performTextInput("Rows that move")
        tap("Save")
        waitForChat("Rows that move")
        openAllChats()
        text("Rows that move").assertIsDisplayed()
        answer.complete(Unit)
        waitFor("Couldn’t rename the chat")
        text(rows.title).assertIsDisplayed()
        compose.mainClock.advanceTimeBy(A_WHILE)
        waitWithout("Couldn’t rename the chat")
    }

    @Test
    fun unreadHoldsUntilTheChatIsShownAgain() {
        open()
        tapMore("Mark as unread")
        openMenu()
        waitForState(rows, "On screen, Done")
        tap(snapshots.title)
        waitForChat(snapshots.title)
        openMenu()
        waitForState(rows, "Done")
        tap(rows.title)
        waitForChat(rows.title)
        openMenu()
        waitForState(rows, "On screen")
    }

    @Test
    fun aNewChatIsGoneWithoutAWord() {
        open()
        tapMore("New chat")
        waitForNewChat()
        save("new")
        compose.onNodeWithContentDescription("Close").performClick()
        waitForChat(rows.title)
        assertEquals(workspace.chats.map { it.title }, menu())
        openAllChats()
        tap(easing.title)
        waitForChat(easing.title)
        assertEquals(workspace.chats.map { it.title }, menu())
        openAllChats()
        compose.onNodeWithContentDescription("New chat").performClick()
        waitForNewChat()
        waitWithout(SEARCH)
        assertEquals(emptyList<SampleRequest>(), edits)
    }

    @Test
    fun aClosedNewChatTakesItsWordsAlong() {
        open()
        compose.onNode(hasSetTextAction()).performTextInput("/clear")
        compose.onNodeWithContentDescription("Send").performClick()
        waitForUnnamedChat()
        compose.onNode(hasSetTextAction()).performTextInput("Look at the loader")
        val unsent = app.drafts.unsent
        app.waitUntil { unsent.value.any() }
        tapMore("Close chat")
        waitForChat(rows.title)
        undo().performClick()
        waitForUnnamedChat()
        waitFor("Look at the loader")
        tapMore("Close chat")
        waitForChat(rows.title)
        app.waitUntil { unsent.value.none() }
        assertEquals(workspace.chats.map { it.title }, menu())
        assertEquals(emptyList<SampleRequest>(), edits)
    }

    private fun closeUnsent() {
        tapMore("Close chat")
        waitFor(UNSENT)
        tap("Delete and close")
        waitForChat(rows.title)
    }

    @Test
    fun whatWaitsInANewChatIsDeletedOnlyWithAYes() {
        open()
        tapMore("New chat")
        waitForNewChat()
        app.cloud.isOnline = false
        send("Look at the loader")
        send("And at the rows")
        tapMore("Close chat")
        waitFor("2 messages aren’t sent yet. Delete them and close?")
        save("unsent")
        tap("Cancel")
        waitWithout("Delete and close")

        waitFor("Offline")
        // Neither another chat nor Home takes them away.
        openMenu()
        tap(rows.title)
        waitForChat(rows.title)
        compose.pressBack()
        waitForHome()
        compose.mainClock.advanceTimeBy(A_WHILE)
        enter()
        openMenu()
        compose.onNode(hasText("New chat") and isRow).performClick()
        waitForUnnamedChat()
        app.waitUntil { isSaid("Look at the loader") && isSaid("And at the rows") }
        compose.onNode(hasSetTextAction()).assertIsNotFocused()

        app.cloud.isOnline = true
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        compose.mainClock.advanceTimeBy(A_WHILE)
        assertEquals(
            "Look at the loader",
            app.cloud.prompts.sent
                .single()
                .text,
        )
        checkQueued("And at the rows")
    }

    @Test
    fun whatWaitedStaysDeletedAfterHome() {
        open()
        tapMore("New chat")
        waitForNewChat()
        app.cloud.isOnline = false
        send("Look at the loader")
        waitFor("Offline")
        closeUnsent()
        compose.pressBack()
        waitForHome()
        app.cloud.isOnline = true
        compose.mainClock.advanceTimeBy(A_WHILE)
        enter()
        assertEquals(workspace.chats.map { it.title }, menu())
        assertEquals(0, app.cloud.prompts.sent.size)
    }

    @Test
    fun aClosedNewChatNeverSendsWhatWaited() {
        open()
        tapMore("New chat")
        waitForNewChat()
        app.cloud.isOnline = false
        send("Look at the loader")
        waitFor("Offline")
        closeUnsent()
        undo().performClick()
        waitForUnnamedChat()
        app.waitUntil { isSaid("Look at the loader") }
        closeUnsent()
        compose.mainClock.advanceTimeBy(A_WHILE)
        waitWithout("Chat closed")

        app.cloud.isOnline = true
        waitWithout("Offline")
        compose.mainClock.advanceTimeBy(A_WHILE)
        assertEquals(workspace.chats.map { it.title }, menu())
        assertEquals(0, app.cloud.prompts.sent.size)
    }

    @Test
    fun aNewChatWhoseWordsArriveLateIsClosedToo() {
        val isAsked = CompletableDeferred<Unit>()
        val answer = CompletableDeferred<Unit>()
        val send = app.cloud.routes.getValue(PROMPTS)
        app.cloud.routes[PROMPTS] = {
            isAsked.complete(Unit)
            answer.await()
            send(it)
        }
        open()
        val names = workspace.chats.map { it.title }
        tapMore("New chat")
        waitForNewChat()
        send("Look at the loader")
        app.waitUntil { isAsked.isCompleted }
        closeUnsent()
        compose.mainClock.advanceTimeBy(A_WHILE)
        waitWithout("Chat closed")

        answer.complete(Unit)
        app.waitUntil { workspace.chats.size > names.size && workspace.chats.last().isArchived }
        assertEquals(1, app.cloud.prompts.sent.size)
        assertEquals(names, menu())
    }

    @Test
    fun aSearchWithTwoSpacesSaysThatNothingWasFound() {
        open()
        openAllChats()
        compose.onNode(hasSetTextAction()).performTextInput("no  such words ")
        waitFor("No results for “no such words”")
    }

    @Test
    fun withoutANetworkTheListStaysAndNothingChanges() {
        open()
        openAllChats()
        waitFor(note.title)
        app.cloud.isOnline = false
        waitFor("Offline")
        text(note.title).assertIsDisplayed()
        save("offline")
        compose.onNode(hasSetTextAction()).performTextInput("tile")
        waitFor("Messages can’t be searched offline")
        compose.pressBack()
        waitWithout(SEARCH)
        tapMore("Close chat")
        waitFor("Couldn’t close the chat")
        waitForChat(rows.title)

        easing.title = "Easing of the loader"
        app.cloud.isOnline = true
        openAllChats()
        waitFor(easing.title)
        waitWithout("Offline")
        assertFalse(rows.isArchived)
    }

    private companion object {
        const val EDIT = "POST /v1/cloud-v2/workspaces/{id}/chats/{id}/edit"
        const val PROMPTS = "POST /v1/cloud-v2/workspaces/{id}/prompts"
        const val SEARCH = "Chats and messages…"
        const val LAST_OF_NOTE = "Working rows now move with the run stream, as on the Mac."
        const val QUESTION = "An agent is still working. Stop it and close?"
        const val UNSENT = "1 message isn’t sent yet. Delete it and close?"

        /** In milliseconds, until the app surely heard what was said. */
        const val A_MOMENT = 1_000L

        /** In milliseconds, longer than a notice stays and than the list rests. */
        const val A_WHILE = 20_000L

        /** In milliseconds, nearly all of what an agent has to end its turn. */
        const val STOPPING = 25_000L
    }
}

internal fun pendingQuestion(words: String) =
    SampleMessage("choice", "tool") { at ->
        buildJsonObject {
            put("id", "choice")
            put("kind", "tool")
            put("toolCallId", "choice")
            put("toolKind", "question")
            put("title", "User input")
            put("status", "in_progress")
            put("createdAt", at)
            putJsonObject("rawInput") {
                putJsonArray("questions") {
                    addJsonObject {
                        put("prompt", words)
                        put("question", words)
                    }
                }
            }
        }
    }
