package build.zeros.android.session.above

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.height
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.TouchInjectionScope
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.click
import androidx.compose.ui.test.filter
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.compose.ui.unit.width
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.session.SessionSamples
import build.zeros.core.AgentId
import build.zeros.core.send.AttachmentKind
import build.zeros.core.send.MessageContent
import build.zeros.core.send.PromptAttachment
import build.zeros.core.send.PromptBubble
import build.zeros.core.send.PromptPart
import build.zeros.core.send.QueueRow
import build.zeros.core.send.QueuedMessage
import build.zeros.core.send.QueuedMessage.State
import build.zeros.core.send.SendOptions
import build.zeros.core.send.SendProblem
import build.zeros.core.send.SendState
import build.zeros.core.send.WaitReason
import build.zeros.design.ZerosPill
import build.zeros.session.above.AboveMenu
import build.zeros.session.above.AboveNotice
import build.zeros.session.above.DeletedMessage
import build.zeros.session.above.QueueActions
import build.zeros.session.above.QueueCard
import build.zeros.session.above.QueueNames
import build.zeros.session.above.WaitingButton
import build.zeros.session.above.WaitingCard
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The messages that wait, as the drawings show them under their numbers, and what the drawings leave open. */
@RunWith(AndroidJUnit4::class)
class QueueCardTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val stage by lazy { AboveStage(compose) }
    private val done = mutableListOf<String>()
    private var state by mutableStateOf(SendState())
    private var isOpen by mutableStateOf(false)

    /** Takes a move at once, as the queue of a session does. */
    private var takesMoves = true

    private val felt = mutableListOf<HapticFeedbackType>()
    private val haptics =
        object : HapticFeedback {
            override fun performHapticFeedback(hapticFeedbackType: HapticFeedbackType) {
                felt += hapticFeedbackType
            }
        }

    @Before
    fun open() = stage.open()

    private val actions =
        object : QueueActions {
            override fun sendNow(id: String) = did("send now $id")

            override fun edit(id: String) = did("edit $id")

            override fun copy(text: String) = did("copy $text")

            override fun delete(id: String) {
                did("delete $id")
                rows(state.rows.filter { it.message.id != id })
            }

            override fun move(
                id: String,
                before: String?,
            ) {
                did("move $id before $before")
                if (!takesMoves) return
                val row = state.rows.first { it.message.id == id }
                val others = state.rows - row
                val place = others.indexOfFirst { it.message.id == before }.takeIf { it >= 0 } ?: others.size
                rows(others.take(place) + row + others.drop(place))
            }

            override fun resume() = did("resume")

            override fun retry(id: String) = did("retry $id")

            override fun check(id: String) = did("check $id")

            override fun chooseAgent(id: String) = did("choose agent $id")
        }

    private fun did(what: String) {
        done += what
    }

    private fun rows(rows: List<QueueRow>) {
        state = state.copy(rows = rows)
    }

    private fun show(
        vararg rows: QueueRow,
        isOpen: Boolean = false,
        isTyping: Boolean = false,
        words: String = "open a pull request when it is green",
        isNew: Boolean = false,
        notice: AboveNotice? = null,
        isOffline: Boolean = false,
        change: SendState.() -> SendState = { this },
    ) {
        done.clear()
        this.isOpen = isOpen
        state = SendState(isReady = true, rows = rows.toList()).change()
        val isAtWork = state.rows.any { it.reason == WaitReason.Agent || it.reason == WaitReason.Editing }
        stage.behind = if (isAtWork) SessionSamples.running else SessionSamples.finished
        val menu = AboveMenu()
        val card = @Composable {
            CompositionLocalProvider(LocalHapticFeedback provides haptics) {
                QueueCard(
                    state,
                    isTyping,
                    this.isOpen,
                    { this.isOpen = it },
                    actions,
                    QueueNames("Maya", organization = "Zeros"),
                    menu,
                )
            }
        }
        stage.show(
            isNew = isNew,
            menu = menu,
            words = words.takeIf { isTyping },
            isChanging = state.editing != null,
            isFull = state.isFull,
            // Without a network the session says that below its title.
            notice = if (isOffline) ({ ZerosPill("Offline") }) else notice?.let { { ZerosPill(it.words) } },
        ) { card() }
    }

    private fun seen(vararg words: String) = words.forEach { compose.onNodeWithText(it).assertIsDisplayed() }

    private fun gone(vararg words: String) = words.forEach { compose.onNodeWithText(it).assertDoesNotExist() }

    /** Everything in the menu that is open, from the top. */
    private fun choices(): List<String> =
        listOf("Send now", "Try again", "Edit", "Check, Not sure if it arrived", "Copy", "Delete")
            .flatMap { word ->
                compose
                    .onAllNodesWithText(word)
                    .fetchSemanticsNodes()
                    .map { it.boundsInRoot.top to word }
            }.sortedBy { it.first }
            .map { it.second }

    private fun openMenu(row: Int = 0) {
        if (isOpen || state.rows.single().reason == WaitReason.Agent) {
            icons("More for this message")[row].performClick()
        } else {
            val card = SemanticsMatcher.keyIsDefined(SemanticsActions.OnLongClick) and stage.isInCards
            compose.onNode(card).performTouchInput { longClick() }
        }
        compose.waitForIdle()
    }

    /** The phone of the drawings lies on another one. */
    private fun screen() = compose.onAllNodes(isRoot()).onLast()

    private fun icons(name: String) = stage.buttons().filter(hasContentDescription(name))

    private fun closeMenu() {
        screen().performTouchInput { click(Offset(centerX, 200f)) }
        compose.waitForIdle()
    }

    @Test
    fun aWaitingCardCanShowTilesWithoutAQueue() {
        stage.show {
            WaitingCard(
                words = "Check the layout",
                line = "Preparing files",
                running = false,
                button = WaitingButton("Cancel") { did("cancel") },
                onHold = { did("hold") },
                content = { Text("notes.txt") },
            )
        }
        seen("Check the layout", "Preparing files", "notes.txt")
        compose.onNodeWithText("Check the layout").performTouchInput { longClick() }
        stage.press("Cancel")
        assertEquals(listOf("hold", "cancel"), done)
    }

    // The drawings

    @Test
    fun theWorkspaceStarts() {
        show(waits("1", TASK, WaitReason.Workspace, State.Delivered))
        seen(TASK, "Waiting for the workspace")
        stage.screenshot("session-087")
        openMenu()
        assertEquals(listOf("Edit", "Copy", "Delete"), choices())
        stage.press("Edit")
        assertEquals(listOf("edit 1"), done)
        gone("Delete")
    }

    @Test
    fun theWorkspaceIsStillBeingMade() {
        val words = "Give the rows on Home the run stream, and match the easing of the desktop"
        show(waits("1", words, WaitReason.Workspace, State.Sending))
        seen(words, "Waiting for the workspace")
        stage.screenshot("session-088")
        openMenu()
        assertEquals("nothing else is possible while it is on its way", listOf("Copy"), choices())
        stage.press("Copy")
        assertEquals(listOf("copy $words"), done)
    }

    @Test
    fun sendingWhileOffline() {
        show(waits("1", GALLERY, WaitReason.Connection), waits("2", FILM, WaitReason.Connection), isOffline = true)
        seen(GALLERY, FILM, "Waiting for connection")
        stage.screenshot("session-089")
        stage.press(GALLERY)
        assertTrue(isOpen)
        seen(GALLERY, FILM, "Waiting for connection")
        icons("Send now").assertCountEquals(0)
        stage.screenshot("session-089-opened")
    }

    @Test
    fun oneMessageWaits() {
        show(waits("1", GALLERY))
        seen(GALLERY, "Sends when the agent is done")
        stage.screenshot("session-090")
        for ((word, call) in listOf("Send now" to "send now 1", "Edit" to "edit 1", "Copy" to "copy $GALLERY")) {
            openMenu()
            assertEquals(listOf("Send now", "Edit", "Copy", "Delete"), choices())
            stage.press(word)
            assertEquals(call, done.last())
        }
        openMenu()
        stage.screenshot("session-090-more")
        stage.press("Delete")
        assertEquals(4, done.size)
        assertEquals("delete 1", done.last())
        gone(GALLERY, "Delete")
    }

    @Test
    fun theOpenList() {
        show(*THREE)
        seen("3 queued messages", "Sends when the agent is done")
        stage.press("3 queued messages")
        seen(GALLERY, FILM, REQUEST)
        gone("Sends when the agent is done")
        stage.letStand()
        stage.screenshot("session-091")
        icons("Send now").assertCountEquals(0)
        openMenu(1)
        stage.press("Send now")
        assertEquals(listOf("send now 2"), done)
        stage.press("3 queued messages")
        compose.waitForIdle()
        assertEquals(false, isOpen)
        gone(GALLERY)
    }

    @Test
    fun theMenuOfARow() {
        show(*THREE, isOpen = true)
        openMenu(1)
        assertEquals(listOf("Send now", "Edit", "Copy", "Delete"), choices())
        stage.screenshot("session-092")
        stage.press("Delete")
        assertEquals(listOf("delete 2"), done)
        gone(FILM, "Delete")
        seen("2 queued messages", GALLERY, REQUEST)

        stage.letStand()
        openMenu(1)
        stage.press("Edit")
        assertEquals("edit 3", done.last())
    }

    @Test
    fun aWaitingMessageIsBeingChanged() {
        val rows = THREE.map { if (it.message.id == "2") it.copy(reason = WaitReason.Editing) else it }.toTypedArray()
        show(*rows, isTyping = true, words = FILM_NEW) { copy(editing = "2") }
        seen(GALLERY, FILM, REQUEST, "One is being changed")
        stage.screenshot("session-093")

        show(*rows, isOpen = true) { copy(editing = "2") }
        seen(FILM, "One is being changed")
        icons("Send now").assertCountEquals(0)
        stage.screenshot("session-093-opened")
        openMenu(1)
        assertEquals(listOf("Copy", "Delete"), choices())

        // What was wrong with it doesn't matter while it is being changed.
        show(wrong(SendProblem.TooLarge), isTyping = true) { copy(editing = "1") }
        seen("Being changed")
        gone("Too large to send")

        show(wrong(SendProblem.HistoryChanged), isTyping = true) { copy(editing = "1") }
        seen("Chat changed since editing began")
        gone("Edit")
    }

    @Test
    fun theOrderIsChangedByHoldingTheRow() {
        show(*THREE, isOpen = true)
        compose.mainClock.autoAdvance = false
        val finger = fingerOn(REQUEST)
        screen().performTouchInput {
            down(finger)
            advanceEventTime(viewConfiguration.longPressTimeoutMillis + 1)
            move()
        }
        frames(5)
        assertEquals("it lifts", listOf(HapticFeedbackType.GestureThresholdActivate), felt)
        screen().performTouchInput { moveBy(Offset(0f, -49.dp.toPx())) }
        frames(20)
        assertEquals(listOf(GALLERY, REQUEST, FILM), order())
        stage.screenshot("session-094")
        assertEquals("one tick for the one it passed", HapticFeedbackType.SegmentTick, felt.drop(1).single())
        assertEquals("nothing is said before the finger lets go", emptyList<String>(), done)
        screen().performTouchInput { up() }
        compose.mainClock.autoAdvance = true
        compose.waitForIdle()
        assertEquals(listOf("move 3 before 2"), done)
        assertEquals(listOf(GALLERY, REQUEST, FILM), order())
        stage.screenshot("session-094-dropped")
    }

    @Test
    fun notSureIfItArrived() {
        show(waits("1", TASK, WaitReason.Unsure, State.Unsure))
        frame("session-095", TASK, "Not sure if it arrived", "Check", "check 1", listOf("Copy"))
    }

    @Test
    fun itCouldNotBeSent() {
        show(wrong(SendProblem.NotReceived))
        val more = listOf("Edit", "Copy", "Delete")
        frame("session-096", TASK, "Couldn’t be sent", "Try again", "retry 1", more)
    }

    @Test
    fun theAgentIsNotSetUp() {
        show(wrong(SendProblem.AgentNotSetUp, AgentId.Cursor))
        val more = listOf("Try again", "Edit", "Copy", "Delete")
        frame("session-097", TASK, "Cursor isn’t set up", "Choose an agent", "choose agent 1", more)
    }

    @Test
    fun tooManyWait() {
        show(*many(20), isTyping = true) { copy(isFull = true) }
        seen("17 more", "Send or delete one before you add more")
        stage.screenshot("session-098")
        stage.press("17 more")
        seen("Send or delete one before you add more")

        val paused = many(20).map { it.copy(reason = WaitReason.Paused) }.toTypedArray()
        show(*paused, isTyping = true) { copy(isFull = true, isPaused = true) }
        seen("Send or delete one before you add more")
        stage.press("Resume")
        assertEquals(listOf("resume"), done)
    }

    @Test
    fun zerosIsBeingUpdated() {
        show(waits("1", TASK, WaitReason.Update), notice = AboveNotice.IsUpdating)
        seen("Zeros is being updated", TASK, "Waiting for Zeros")
        stage.screenshot("session-099")
    }

    @Test
    fun theyWaitAfterAStop() {
        val rows = arrayOf(waits("1", GALLERY, WaitReason.Paused), waits("2", FILM, WaitReason.Paused))
        show(*rows) { copy(isPaused = true) }
        seen(GALLERY, FILM, "Paused after Stop")
        stage.screenshot("session-103")
        stage.press("Resume")
        assertEquals(listOf("resume"), done)
        assertEquals("the button doesn't open the list", false, isOpen)

        show(rows[0]) { copy(isPaused = true) }
        seen(GALLERY, "Paused after Stop")
        stage.press("Resume")
        assertEquals(listOf("resume"), done)
        openMenu()
        assertEquals(listOf("Send now", "Edit", "Copy", "Delete"), choices())
    }

    @Test
    fun theWorkspaceDidNotStart() {
        show(wrong(SendProblem.WorkspaceDidNotStart, state = State.Delivered))
        val more = listOf("Edit", "Copy", "Delete")
        frame("session-125", TASK, "The workspace didn’t start", "Try again", "retry 1", more)
    }

    @Test
    fun theCreatorHasToConnectTheAgent() {
        show(wrong(SendProblem.CreatorNotSetUp, AgentId.Claude))
        seen(TASK, "Maya has to connect Claude Code")
        stage.screenshot("session-148")
        stage.buttons().assertCountEquals(0)
        openMenu()
        assertEquals(listOf("Try again", "Edit", "Copy", "Delete"), choices())
        stage.press("Try again")
        assertEquals(listOf("retry 1"), done)
    }

    @Test
    fun theyWaitInOneLineWhileYouWrite() {
        show(waits("1", "also update the gallery"), waits("2", FILM), isTyping = true)
        seen("2 queued messages", "Next: also update the gallery")
        gone("Sends when the agent is done")
        stage.screenshot("composer-082")
        stage.press("2 queued messages")
        assertTrue(isOpen)

        show(waits("1", GALLERY), isTyping = true)
        seen(GALLERY)
        gone("Sends when the agent is done")
        stage.screenshot("composer-082-one")
        openMenu()
        assertEquals(listOf("Send now", "Edit", "Copy", "Delete"), choices())
    }

    /** One message with something wrong, its [button] and its menu. */
    private fun frame(
        name: String,
        words: String,
        reason: String,
        button: String,
        call: String,
        more: List<String>,
    ) {
        seen(words, reason)
        stage.screenshot(name)
        stage.press(button)
        assertEquals(listOf(call), done)
        gone("Delete")
        openMenu()
        assertEquals(more, choices())
        closeMenu()
    }

    // What the drawings leave open

    @Test
    fun everyProblemHasWords() {
        val expected =
            mapOf(
                SendProblem.NotReceived to Triple("Couldn’t be sent", "One couldn’t be sent", "Try again"),
                SendProblem.NotDelivered to
                    Triple("Couldn’t be delivered", "One couldn’t be delivered", "Try again"),
                SendProblem.WorkspaceDidNotStart to same("The workspace didn’t start", "Try again"),
                SendProblem.AgentNotSetUp to same("Codex isn’t set up", "Choose an agent"),
                SendProblem.CreatorNotSetUp to same("Maya has to connect Codex", null),
                SendProblem.CreatorMissing to same("An admin has to choose a new creator", null),
                SendProblem.OtherAgent to same("This chat has another agent", "Choose an agent"),
                SendProblem.SessionDeleted to same("This chat was deleted", null),
                SendProblem.NoAccess to same("You have no access", null),
                SendProblem.OnHold to same("You’re on hold in Zeros. Ask an owner to free a seat.", null),
                SendProblem.Archived to same("Workspace archived", null),
                SendProblem.HistoryChanged to same("Chat changed since editing began", "Edit"),
                SendProblem.TooLarge to Triple("Too large to send", "One is too large to send", "Edit"),
                SendProblem.FilesFailed to same("Couldn’t upload the files", "Try again"),
                SendProblem.EarlierVersionArrived to
                    Triple("An earlier version arrived", "An earlier version of one arrived", "Send anyway"),
                SendProblem.FastUnavailable to
                    Triple("Fast isn’t available right now", "Fast isn’t available right now", "Try again"),
                SendProblem.Refused to Triple("Couldn’t be sent", "One couldn’t be sent", "Try again"),
            )
        assertEquals(SendProblem.entries.toSet(), expected.keys)
        for ((problem, words) in expected) {
            val (one, several, button) = words
            show(wrong(problem, AgentId.Codex))
            seen(TASK, one)
            stage.buttons().assertCountEquals(if (button == null) 0 else 1)
            if (button != null) stage.press(button)
            assertEquals(problem.name, if (button == null) 0 else 1, done.size)
            stage.screenshot("queue-${problem.name.lowercase()}")

            show(waits("0", GALLERY), wrong(problem, AgentId.Codex))
            seen(GALLERY, TASK, several)
            if (button != null) gone(button)
            assertTrue(done.isEmpty())
        }
    }

    @Test
    fun recoveryForAHiddenMessageRequiresChoosingItsRow() {
        val failed = wrong(SendProblem.NotReceived)
        val others = (2..5).map { waits("$it", "Waiting $it", WaitReason.Connection) }
        show(*others.toTypedArray(), failed)
        seen("Waiting 2", "Waiting 3", "Waiting 4", "2 more", "One couldn’t be sent")
        gone(TASK, "Try again")
        stage.press("2 more")
        stage.letStand()
        gone("Try again")
        assertEquals(others.map { it.message.content.text } + TASK, order())
        assertEquals("5 of 5, Couldn’t be sent", place(TASK))
        openMenu(4)
        seen("Try again, Couldn’t be sent")
        stage.screenshot("waiting-recovery-menu")
        stage.press("Try again, Couldn’t be sent")
        assertEquals(listOf("retry 1"), done)
    }

    @Test
    fun aListWithSomethingWrongExplainsEachSelectedMessage() {
        val creator = WaitReason.Problem(SendProblem.CreatorMissing, null)
        val access = WaitReason.Problem(SendProblem.NoAccess, null)
        show(
            wrong(SendProblem.NotReceived),
            waits("2", GALLERY, creator, State.NotSent),
            waits("3", FILM, access, State.NotSent),
            isOpen = true,
        )
        seen("One couldn’t be sent")
        gone("An admin has to choose a new creator", "You have no access")
        openMenu(1)
        val retry = "Try again, An admin has to choose a new creator"
        seen(retry)
        stage.screenshot("waiting-creator-menu")
        stage.press(retry)
        assertEquals(listOf("retry 2"), done)
        openMenu(2)
        compose.onNodeWithText("You have no access").assertIsDisplayed().assertHasNoClickAction()
        gone(retry, "Try again")
        stage.screenshot("waiting-access-menu")
        stage.press("Edit")
        assertEquals(listOf("retry 2", "edit 3"), done)
    }

    @Test
    fun aListWithSomethingWrong() {
        val rows =
            arrayOf(
                wrong(SendProblem.AgentNotSetUp, AgentId.Cursor),
                waits("2", GALLERY, WaitReason.Agent),
                waits("3", FILM, WaitReason.Unsure, State.Unsure),
                waits("4", REQUEST, WaitReason.Agent),
            )
        show(*rows)
        seen("1 more", "Cursor isn’t set up")
        stage.screenshot("queue-wrong")
        stage.press("1 more")
        stage.letStand()
        seen(TASK, "Cursor isn’t set up")
        gone("Not sure if it arrived")
        stage.screenshot("queue-wrong-opened")
        openMenu(0)
        stage.press("Choose an agent, Cursor isn’t set up")
        openMenu(2)
        stage.press("Check, Not sure if it arrived")
        assertEquals(listOf("choose agent 1", "check 3"), done)
        icons("Send now").assertCountEquals(0)
        openMenu(2)
        assertEquals("it may have arrived", listOf("Check, Not sure if it arrived", "Copy"), choices())
    }

    @Test
    fun aMessageOfFilesSaysWhatItHas() {
        val pictures = PromptBubble(attachments = listOf(picture("a.png"), picture("b.png")))
        val document = PromptBubble(attachments = listOf(file("plan.pdf")))
        val both = PromptBubble(attachments = pictures.attachments.orEmpty() + file("a.md") + file("b.md"))
        val link = PromptPart.Link("file:///work/plan.pdf", "plan.pdf")
        val image = PromptPart.Image("", "image/png")
        val expected =
            listOf(
                MessageContent("", bubble = pictures) to "2 pictures",
                MessageContent(" ", bubble = document) to "plan.pdf",
                MessageContent("", bubble = both) to "2 pictures, 2 files",
                MessageContent("", parts = listOf(image, link)) to "1 picture, plan.pdf",
                MessageContent("", waitsForFiles = true) to "Message",
                MessageContent("one\n\n  two", bubble = pictures) to "one two",
                MessageContent("for the agent", bubble = PromptBubble(displayText = "Continue")) to "Continue",
            )
        for ((content, words) in expected) {
            show(waits("1", "").let { it.copy(message = it.message.copy(content = content)) })
            seen(words)
            openMenu()
            assertEquals(content.text.isNotBlank(), "Copy" in choices())
        }
        show(waits("1", "").let { it.copy(message = it.message.copy(content = expected[0].first)) })
        stage.screenshot("queue-pictures")
    }

    @Test
    fun aVeryLongMessageTakesOneLine() {
        show(waits("1", "Look at every row of the list again. ".repeat(4_000)), waits("2", GALLERY), isOpen = true)
        val row = compose.onNodeWithText("Look at every row", substring = true).fetchSemanticsNode()
        assertTrue(with(row.layoutInfo.density) { row.size.height.toDp() } < 40.dp)
        stage.screenshot("queue-long")
    }

    @Test
    fun theListLeavesHalfOfTheScreen() {
        show(*many(20), isOpen = true)
        val card = compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.PaneTitle)).fetchSemanticsNode()
        val screen = screen().fetchSemanticsNode().size.height
        // Each part is rounded to a whole point of the screen.
        assertTrue(card.size.height <= screen / 2 + 1)
        stage.screenshot("queue-many")
        gone("message 20")
        seen("20 queued messages", "message 1")
    }

    @Test
    fun aRowMovesOnlyAfterAHold() {
        show(*THREE, isOpen = true)
        val start = fingerOn(GALLERY)
        screen().performTouchInput {
            down(start)
            moveBy(Offset(0f, 60.dp.toPx()), viewConfiguration.longPressTimeoutMillis / 2)
            up()
        }
        assertEquals(emptyList<String>(), done)
        assertEquals(listOf(GALLERY, FILM, REQUEST), order())
        assertTrue(felt.isEmpty())
        drag(GALLERY, 60.dp)
        assertEquals(listOf("move 1 before 3"), done)
        assertEquals(listOf(FILM, GALLERY, REQUEST), order())
        done.clear()
        drag(GALLERY, 300.dp)
        assertEquals("to the end", listOf("move 1 before null"), done)
        assertEquals(listOf(FILM, REQUEST, GALLERY), order())
        done.clear()
        drag(GALLERY, (-20).dp)
        assertEquals("back where it was", emptyList<String>(), done)
        assertEquals(listOf(FILM, REQUEST, GALLERY), order())
        val finger = fingerOn(GALLERY)
        screen().performTouchInput { click(finger) }
        assertEquals("a tap on the row does nothing", emptyList<String>(), done)
    }

    @Test
    fun aRowCanBeDraggedFarBeyondTheCard() {
        show(*many(20), isOpen = true)
        compose.mainClock.autoAdvance = false
        val finger = fingerOn("message 1")
        screen().performTouchInput {
            down(finger)
            advanceEventTime(viewConfiguration.longPressTimeoutMillis + 1)
            move()
            repeat(20) { moveBy(Offset(0f, 25.dp.toPx())) }
        }
        frames(150)
        seen("message 1", "message 20")
        stage.screenshot("queue-many-dragged")
        screen().performTouchInput { up() }
        compose.mainClock.autoAdvance = true
        compose.waitForIdle()
        assertEquals(listOf("move 1 before null"), done)
        assertEquals("message 1", order().last())
    }

    @Test
    fun whatTheServerHasStaysInFront() {
        val sent = waits("1", GALLERY, WaitReason.Workspace, State.Delivered)
        val sending = waits("2", FILM, WaitReason.Workspace, State.Sending)
        show(sent, sending, waits("3", REQUEST), waits("4", TASK), isOpen = true)
        assertEquals(emptyList<String>(), steps(GALLERY))
        assertEquals(emptyList<String>(), steps(FILM))
        assertEquals(listOf("Move down"), steps(REQUEST))
        assertEquals(listOf("Move up"), steps(TASK))
        drag(TASK, (-200).dp)
        assertEquals("not before what is on its way", listOf("move 4 before 3"), done)
        assertEquals(listOf(GALLERY, FILM, TASK, REQUEST), order())
        done.clear()
        drag(GALLERY, 100.dp)
        assertEquals(emptyList<String>(), done)

        show(sent, waits("3", REQUEST), isOpen = true)
        assertEquals("nothing to pass", emptyList<String>(), steps(REQUEST))
    }

    @Test
    fun theOrderIsChangedWithoutDragging() {
        show(*THREE, isOpen = true)
        assertEquals(listOf("Move down"), steps(GALLERY))
        assertEquals(listOf("Move up", "Move down"), steps(FILM))
        assertEquals("1 of 3", place(GALLERY))
        step(GALLERY, "Move down")
        step(GALLERY, "Move down")
        assertEquals(listOf("move 1 before 3", "move 1 before null"), done)
        assertEquals("3 of 3", place(GALLERY))
        assertEquals(listOf("Move up"), steps(GALLERY))
        step(GALLERY, "Move up")
        assertEquals("move 1 before 3", done.last())
        assertEquals(listOf(FILM, GALLERY, REQUEST), order())
    }

    // The list changes under a finger

    /** Lifts [words], lets something happen, moves by [then] and lets go. */
    private fun changeWhileHeld(
        words: String,
        by: Dp,
        then: Dp = 0.dp,
        change: () -> Unit,
    ) {
        compose.mainClock.autoAdvance = false
        val finger = fingerOn(words)
        screen().performTouchInput {
            down(finger)
            advanceEventTime(viewConfiguration.longPressTimeoutMillis + 1)
            move()
            moveBy(Offset(0f, by.toPx()))
        }
        frames(10)
        change()
        frames(10)
        if (then != 0.dp) screen().performTouchInput { moveBy(Offset(0f, then.toPx())) }
        frames(10)
        screen().performTouchInput { up() }
        compose.mainClock.autoAdvance = true
        compose.waitForIdle()
    }

    @Test
    fun aRowGoesWhileAnotherIsHeld() {
        show(*many(4), isOpen = true)
        // The finger holds the third one between the first two, and the first one goes. The rest stays where it was.
        changeWhileHeld("message 3", (-44).dp) { rows(state.rows.drop(1)) }
        assertEquals(listOf("move 3 before 2"), done)
        assertEquals(listOf("message 3", "message 2", "message 4"), order())

        show(*many(4), isOpen = true)
        // The one that it stands before goes.
        changeWhileHeld("message 4", (-88).dp) { rows(state.rows.filter { it.message.id != "2" }) }
        assertEquals(listOf("move 4 before 3"), done)
        assertEquals(listOf("message 1", "message 4", "message 3"), order())
    }

    @Test
    fun aRowComesWhileAnotherIsHeld() {
        show(*many(3), isOpen = true)
        changeWhileHeld("message 1", 44.dp) { rows(state.rows + waits("4", "message 4")) }
        assertEquals(listOf("move 1 before 3"), done)
        assertEquals(listOf("message 2", "message 1", "message 3", "message 4"), order())

        show(*many(3), isOpen = true)
        changeWhileHeld("message 1", 88.dp) { rows(state.rows + waits("4", "message 4")) }
        assertEquals("at the end it stays behind the new one", listOf("move 1 before null"), done)
        assertEquals(listOf("message 2", "message 3", "message 4", "message 1"), order())
    }

    @Test
    fun theHeldRowGoes() {
        show(*many(4), isOpen = true)
        changeWhileHeld("message 2", 44.dp, then = 44.dp) { rows(state.rows.filter { it.message.id != "2" }) }
        assertEquals(emptyList<String>(), done)
        assertEquals(listOf("message 1", "message 3", "message 4"), order())

        show(*many(4), isOpen = true)
        // It is on its way now, so it can't be moved any more.
        changeWhileHeld("message 1", 88.dp, then = 10.dp) {
            rows(listOf(waits("1", "message 1", state = State.Sending)) + state.rows.drop(1))
        }
        assertEquals(emptyList<String>(), done)
        assertEquals((1..4).map { "message $it" }, order())
        drag("message 4", (-60).dp)
        assertEquals("the next one can be taken", listOf("move 4 before 3"), done)
    }

    @Test
    fun onlyOneIsLeftWhileItIsHeld() {
        show(*many(2), isOpen = true)
        changeWhileHeld("message 2", (-20).dp, then = (-20).dp) { rows(state.rows.drop(1)) }
        assertEquals(HapticFeedbackType.GestureThresholdActivate, felt.first())
        assertEquals(emptyList<String>(), done)
        assertTrue(isOpen)
        seen("1 queued message", "message 2")
        assertEquals("1 of 1", place("message 2"))
        assertEquals(emptyList<String>(), steps("message 2"))
        stage.letStand()
        stage.press("1 queued message")
        assertEquals(false, isOpen)
        seen("message 2", "Sends when the agent is done")
    }

    @Test
    fun aMoveThatTheQueueDoesNotTakeGoesBack() {
        takesMoves = false
        show(*THREE, isOpen = true)
        compose.mainClock.autoAdvance = false
        val finger = fingerOn(GALLERY)
        screen().performTouchInput {
            down(finger)
            advanceEventTime(viewConfiguration.longPressTimeoutMillis + 1)
            move()
            repeat(10) { moveBy(Offset(0f, 6.dp.toPx())) }
            up()
        }
        frames(20)
        assertEquals(listOf(FILM, GALLERY, REQUEST), order())
        compose.mainClock.advanceTimeBy(3_000)
        compose.waitForIdle()
        assertEquals(listOf(GALLERY, FILM, REQUEST), order())
        assertEquals(1, done.size)
    }

    // A finger that is too fast

    @Test
    fun theSecondTapHitsNoOtherMessage() {
        show(*THREE, isOpen = true)
        // The card gets lower, so another row comes to stand where this one was.
        val button = icons("More for this message")[1]
        val place = button.fetchSemanticsNode().boundsInRoot.center
        screen().performTouchInput { click(place) }
        stage.press("Send now")
        rows(state.rows.filter { it.message.id != "2" })
        compose.waitForIdle()
        screen().performTouchInput { click(place) }
        gone("Send now")
        compose.waitForIdle()
        assertEquals(listOf("send now 2"), done)
        stage.letStand()
        screen().performTouchInput { click(place) }
        stage.press("Send now")
        assertEquals(listOf("send now 2", "send now 1"), done)
    }

    @Test
    fun aCardThatJustCameTakesNoTap() {
        show(wrong(SendProblem.NotReceived), isNew = true)
        stage.press("Try again")
        assertEquals(emptyList<String>(), done)
        stage.letStand()
        stage.press("Try again")
        assertEquals(listOf("retry 1"), done)

        show(*THREE)
        val preview = compose.onNodeWithText("3 queued messages").fetchSemanticsNode().boundsInRoot
        screen().performTouchInput {
            repeat(2) { click(Offset(preview.right - 20.dp.toPx(), preview.center.y)) }
        }
        compose.waitForIdle()
        assertTrue(isOpen)
        assertEquals(emptyList<String>(), done)
        assertEquals(emptyList<String>(), choices())
    }

    @Test
    fun theLastTwoGo() {
        show(*many(2), isOpen = true)
        rows(state.rows.drop(1))
        compose.waitForIdle()
        assertTrue(isOpen)
        seen("1 queued message", "message 2")
        gone("message 1", "2 queued messages")
        val announcement = "1 queued message, Sends when the agent is done"
        compose.onNode(SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, announcement)).assertIsDisplayed()
        icons("More for this message").assertCountEquals(1)
        rows(emptyList())
        compose.waitForIdle()
        assertEquals(false, isOpen)
        gone("1 queued message", "message 2")
        stage.buttons().assertCountEquals(0)
    }

    @Test
    fun aChangedMenuTakesNeitherTheHeldTouchNorTheNextTapBelowIt() {
        val checking = waits("1", TASK, WaitReason.Unsure, State.Unsure)
        val next = waits("2", GALLERY)
        show(checking, next, isOpen = true)
        val dots = icons("More for this message")[0].fetchSemanticsNode().boundsInRoot.center
        openMenu()
        val copy = fingerOn("Copy")
        screen().performTouchInput { down(copy) }
        rows(listOf(wrong(SendProblem.NotReceived), next))
        compose.waitForIdle()
        screen().performTouchInput {
            up()
            click(dots)
        }
        compose.waitForIdle()
        gone("Delete", "Copy")
        assertTrue(done.isEmpty())
        stage.letStand()
        screen().performTouchInput { click(dots) }
        stage.press("Try again, Couldn’t be sent")
        assertEquals(listOf("retry 1"), done)
    }

    @Test
    fun aMenuCannotDeleteAReplacementWithTheSameChoices() {
        show(waits("1", TASK))
        openMenu()
        val delete = compose.onNodeWithText("Delete").fetchSemanticsNode().config[SemanticsActions.OnClick]
        rows(listOf(waits("2", GALLERY)))
        compose.waitForIdle()
        compose.runOnIdle { checkNotNull(delete.action).invoke() }
        compose.waitForIdle()
        assertTrue(done.isEmpty())
        gone("Delete")
        stage.letStand()
        openMenu()
        stage.press("Delete")
        assertEquals(listOf("delete 2"), done)
    }

    @Test
    fun theMenuGoesWithItsMessage() {
        show(*THREE, isOpen = true)
        openMenu(1)
        rows(state.rows.filter { it.message.id != "2" })
        compose.waitForIdle()
        gone("Delete")
        show(waits("1", GALLERY))
        openMenu()
        rows(emptyList())
        compose.waitForIdle()
        gone("Delete")
    }

    @Test
    fun theNoticeAfterDelete() {
        stage.show { Text("${DeletedMessage.words}, ${DeletedMessage.undo}") }
        seen("Message deleted, Undo")
    }

    /** Only what people wrote is cut, and every button is large enough for a finger. */
    @Test
    fun largeType() {
        stage.fontScale = 2f
        show(wrong(SendProblem.CreatorNotSetUp, AgentId.Claude))
        seen("Maya has to connect Claude Code")
        stage.screenshot("session-148-large")
        show(wrong(SendProblem.AgentNotSetUp, AgentId.Cursor))
        stage.screenshot("session-097-large")
        stage.press("Choose an agent")
        show(waits("1", GALLERY), waits("2", FILM), isTyping = true)
        stage.screenshot("composer-082-large")
        show(wrong(SendProblem.NotReceived), waits("2", GALLERY), waits("3", FILM), isOpen = true)
        seen("One couldn’t be sent")
        stage.screenshot("session-091-large")
        drag(GALLERY, 70.dp)
        assertEquals(listOf("move 2 before null"), done)
        val button = icons("More for this message")[0].fetchSemanticsNode()
        with(button.layoutInfo.density) {
            assertTrue(button.touchBoundsInRoot.width.toDp() >= 44.dp)
            assertTrue(button.touchBoundsInRoot.height.toDp() >= 48.dp)
        }
    }

    // Helpers for the list

    private fun frames(count: Int) =
        repeat(count) {
            compose.mainClock.advanceTimeByFrame()
            compose.waitForIdle()
        }

    private fun fingerOn(words: String): Offset =
        compose
            .onNodeWithText(words)
            .fetchSemanticsNode()
            .boundsInRoot.center

    private fun drag(
        words: String,
        by: Dp,
    ) {
        val finger = fingerOn(words)
        screen().performTouchInput {
            down(finger)
            advanceEventTime(viewConfiguration.longPressTimeoutMillis + 1)
            move()
            pull(by)
            up()
        }
        compose.waitForIdle()
    }

    /** In small steps, as a finger goes. */
    private fun TouchInjectionScope.pull(by: Dp) = repeat(10) { moveBy(Offset(0f, by.toPx() / 10)) }

    /** The rows from the top. */
    private fun order(): List<String> =
        compose
            .onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.StateDescription) and stage.isInCards)
            .fetchSemanticsNodes()
            .sortedBy { it.boundsInRoot.top }
            .map { it.config[SemanticsProperties.Text].first().text }

    private fun place(words: String): String? =
        compose
            .onNodeWithText(words)
            .fetchSemanticsNode()
            .config
            .getOrNull(SemanticsProperties.StateDescription)

    private fun steps(words: String): List<String> =
        compose
            .onNodeWithText(words)
            .fetchSemanticsNode()
            .config
            .getOrNull(SemanticsActions.CustomActions)
            .orEmpty()
            .map { it.label }

    private fun step(
        words: String,
        label: String,
    ) {
        val actions = compose.onNodeWithText(words).fetchSemanticsNode().config[SemanticsActions.CustomActions]
        compose.runOnUiThread { actions.first { it.label == label }.action() }
        compose.waitForIdle()
    }

    private companion object {
        const val TASK = "Run the parity tests again and fix what fails"
        const val GALLERY = "also update the design gallery"
        const val FILM = "then make a film of four rows"
        const val FILM_NEW = "then make a film of four working rows, one of them with reduced motion"
        const val REQUEST = "open a pull request"
        val THREE = arrayOf(waits("1", GALLERY), waits("2", FILM), waits("3", REQUEST))

        fun waits(
            id: String,
            text: String,
            reason: WaitReason = WaitReason.Agent,
            state: State = State.Waiting,
        ) = QueueRow(
            QueuedMessage(id, MessageContent(text), SendOptions(AgentId.Claude), createdAt = 0, state = state),
            reason,
            isOnServer = state == State.Delivered,
        )

        fun wrong(
            problem: SendProblem,
            agent: AgentId? = null,
            state: State = State.NotSent,
        ) = waits("1", TASK, WaitReason.Problem(problem, agent), state)

        fun many(count: Int) = Array(count) { waits("${it + 1}", "message ${it + 1}") }

        fun same(
            words: String,
            button: String?,
        ) = Triple(words, words, button)

        fun picture(name: String) = PromptAttachment(name, "image/png", AttachmentKind.Image)

        fun file(name: String) = PromptAttachment(name, "text/plain", AttachmentKind.File)
    }
}
