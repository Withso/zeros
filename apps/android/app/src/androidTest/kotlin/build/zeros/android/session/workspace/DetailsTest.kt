package build.zeros.android.session.workspace

import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.os.Build
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteractionCollection
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTouchHeightIsEqualTo
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isHeading
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.compose.ui.unit.width
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.pressBack
import build.zeros.android.session.above.HUGE_WORD
import build.zeros.android.session.above.assertHugeWordIsBroken
import build.zeros.android.session.above.assertNoWordIsHuge
import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspacePullRequest
import build.zeros.core.WorkspaceRepository
import build.zeros.core.WorkspaceState
import build.zeros.core.home.Connection
import build.zeros.core.rooms.ClosedRoom
import build.zeros.core.rooms.DetailsChange
import build.zeros.core.rooms.DetailsProblem
import build.zeros.core.rooms.DetailsProgress
import build.zeros.core.rooms.DetailsState
import build.zeros.core.rooms.RoomEdit
import build.zeros.core.rooms.RoomRefusal
import build.zeros.core.rooms.RoomsState
import build.zeros.core.rooms.SessionNotice
import build.zeros.core.rooms.SessionNotices
import build.zeros.core.rooms.SessionRights
import build.zeros.core.rooms.SetupOutput
import build.zeros.core.rooms.SetupRun
import build.zeros.core.rooms.SetupState
import build.zeros.core.rooms.WrittenMessage
import build.zeros.core.rooms.WrittenMessages
import build.zeros.core.transcripts.TranscriptText
import build.zeros.design.ZerosMenu
import build.zeros.session.workspace.DetailsActions
import build.zeros.session.workspace.DetailsSheet
import build.zeros.session.workspace.SessionNoticeActions
import build.zeros.session.workspace.SetupCard
import build.zeros.session.workspace.SetupOutputActions
import build.zeros.session.workspace.SetupOutputSheet
import build.zeros.session.workspace.ShareMenu
import build.zeros.session.workspace.YourMessagesSheet
import build.zeros.session.workspace.copyText
import build.zeros.session.workspace.noticeTime
import build.zeros.session.workspace.sessionNotice
import build.zeros.session.workspace.shareMenuName
import build.zeros.session.workspace.shareText
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.runner.RunWith
import java.time.Instant

/** What the notices, the setup, the details, the messages and the share menu do and say. */
@RunWith(AndroidJUnit4::class)
class DetailsTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val language = DetailsLanguage(compose)

    @get:Rule
    val rules: RuleChain = RuleChain.outerRule(compose).around(language)

    private val stage by lazy { WorkspaceStage(compose) }

    /** What the person did, in order. */
    private val done = mutableListOf<String>()

    private fun text(text: String) = compose.onNodeWithText(text)

    private fun tap(text: String) = text(text).performClick()

    private fun press(label: String) = compose.onNodeWithContentDescription(label).performClick()

    private fun assertMissing(text: String) = compose.onAllNodesWithText(text).assertNone(text)

    private fun SemanticsNodeInteractionCollection.assertNone(text: String) =
        assertEquals(text, 0, fetchSemanticsNodes().size)

    private fun assertDone(vararg expected: String) = compose.runOnIdle { assertEquals(expected.toList(), done) }

    private var fontScale by mutableFloatStateOf(DRAWN_TEXT)

    private fun useLargeText() {
        fontScale = 2f
        language.use(fontScale = 2f)
    }

    private fun showOver(content: @Composable () -> Unit) =
        stage.show { DetailsSession(fontScale = fontScale, isCovered = true, over = content) }

    // The notice

    private var rooms by mutableStateOf(RoomsState())
    private var connection by mutableStateOf(Connection.Live)
    private var isMissed by mutableStateOf(false)
    private var rights by mutableStateOf<SessionRights?>(DetailsSamples.rights)
    private lateinit var notices: SessionNotices

    private fun showNotice() {
        val actions =
            SessionNoticeActions(
                onTryAgain = { done += "again" },
                onUndo = { done += "undo" },
                onForgetClosed = {
                    done += "forget ${it.id}"
                    if (rooms.justClosed == it) rooms = rooms.copy(justClosed = null)
                },
                onForgetRefusal = {
                    done += "forget refusal"
                    rooms = rooms.copy(refusal = null)
                },
            )
        stage.show {
            val scope = rememberCoroutineScope()
            notices = remember { SessionNotices(scope) }
            val notice = sessionNotice(notices, rooms, connection, isMissed, rights, actions)
            val shown: (@Composable () -> Unit)? =
                notice?.let {
                    {
                        val density = Density(pixels ?: LocalDensity.current.density, fontScale)
                        CompositionLocalProvider(LocalDensity provides density, content = it)
                    }
                }
            DetailsSession(fontScale = fontScale, notice = shown)
        }
    }

    /** How many of them one dp has, as on other phones. */
    private var pixels by mutableStateOf<Float?>(null)

    private fun close(
        id: String,
        name: String? = null,
    ) {
        rooms = rooms.copy(justClosed = ClosedRoom(id, name))
    }

    /** The words of the only pill, which a screen reader reads when it comes. */
    private fun assertSays(words: String?) {
        compose.waitForIdle()
        val panes = compose.onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.PaneTitle))
        val said = panes.fetchSemanticsNodes().map { it.config[SemanticsProperties.PaneTitle] }
        assertEquals(listOfNotNull(words), said)
    }

    @Test
    fun whatLastsIsSaidInItsOrderAndOnlyNotUpToDateCanBeTapped() {
        connection = Connection.Offline
        isMissed = true
        rights = DetailsSamples.rights.copy(isArchived = true, isViewOnly = true)
        showNotice()
        assertSays("Offline")
        text("Offline").assertHasNoClickAction()
        connection = Connection.Reconnecting
        assertSays("Reconnecting…")
        connection = Connection.Live
        assertSays("Not up to date")
        text("Not up to date").assertTouchHeightIsEqualTo(48.dp).performClick()
        assertDone("again")

        isMissed = false
        assertSays("Archived")
        rights = rights?.copy(isArchived = false)
        assertSays("View only")
        text("View only").assertHasNoClickAction()
        rights = DetailsSamples.rights
        assertSays(null)
    }

    @Test
    fun aClosedChatComesBackWhileThereIsTime() {
        connection = Connection.Offline
        showNotice()
        close("one")
        assertSays("Chat closed")
        text("Undo").assertTouchHeightIsEqualTo(48.dp).performClick()
        assertDone("undo")

        compose.mainClock.advanceTimeBy(5_900)
        assertSays("Chat closed")
        compose.mainClock.advanceTimeBy(200)
        assertDone("undo", "forget one")
        assertSays("Offline")
    }

    @Test
    fun theNextChatHasItsWholeTime() {
        showNotice()
        close("one", "Easing")
        assertSays("“Easing” closed")
        compose.mainClock.advanceTimeBy(4_000)
        close("two", "Icons")
        assertSays("“Icons” closed")
        compose.mainClock.advanceTimeBy(5_000)
        assertSays("“Icons” closed")
        compose.mainClock.advanceTimeBy(1_100)
        assertDone("forget two")
        assertSays(null)
    }

    @Test
    fun ofTwoAtOnceTheLastOneIsSaidFirst() {
        showNotice()
        close("one")
        assertSays("Chat closed")
        compose.runOnIdle { notices.say(SessionNotice.Copied) }
        assertSays("Copied")
        compose.mainClock.advanceTimeBy(2_100)
        // It still can be undone.
        assertSays("Chat closed")

        compose.runOnIdle { notices.say(SessionNotice.TooLong) }
        assertSays("Too long to copy or share")
        close("two", "Icons")
        assertSays("“Icons” closed")
        tap("Undo")
        rooms = rooms.copy(justClosed = null)
        assertSays("Too long to copy or share")
        compose.mainClock.advanceTimeBy(4_100)
        assertSays(null)
        assertDone("undo")
    }

    @Test
    fun aChatThatDidntCloseSaysSo() {
        showNotice()
        close("one")
        assertSays("Chat closed")
        val refusal = RoomRefusal(RoomEdit.Close, "one", DetailsSamples.unreachable)
        rooms = RoomsState(refusal = refusal)
        assertSays("Couldn’t close the chat")
        rooms = RoomsState(refusal = refusal.copy(edit = RoomEdit.Rename))
        assertSays("Couldn’t rename the chat")
        compose.mainClock.advanceTimeBy(4_100)
        assertDone("forget refusal")
        assertSays(null)
    }

    private fun part(text: String) = compose.onNodeWithText(text, useUnmergedTree = true)

    /** A name with spaces is never cut behind one. */
    private fun assertCut(name: String) {
        val said =
            compose
                .onNodeWithText("” closed", substring = true, useUnmergedTree = true)
                .fetchSemanticsNode()
                .config[SemanticsProperties.Text]
                .joinToString("") { it.text }
        val shown = said.removeSurrounding("“", "…” closed")
        assertTrue(said, shown != said && name.startsWith(shown) && shown == shown.trimEnd() && shown.length > 10)
        // Of a huge one a screen reader hears the beginning too.
        assertSays("“${name.take(300)}” closed")
    }

    @Test
    fun theCutNameLeavesRoomForWhatHappened() {
        showNotice()
        for (density in listOf(2.5f, 3.5f)) {
            pixels = density
            for (first in 0..<60) {
                close("one", "$first ${DetailsSamples.LONG_NAME.drop(first / 2)} and all of the rest of it")
                compose.waitForIdle()
                val layouts = mutableListOf<TextLayoutResult>()
                compose
                    .onNodeWithText("“$first ", substring = true, useUnmergedTree = true)
                    .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { check(it(layouts)) }
                val words = layouts.single()
                assertFalse("${words.layoutInput.text} at $density", words.isLineEllipsized(0))
            }
        }
    }

    @Test
    fun aSignOfTwoLettersIsNeverCutInTwo() {
        showNotice()
        for (first in listOf("", "a")) {
            close("one", first + "🙂".repeat(60))
            compose.waitForIdle()
            val words = compose.onNodeWithText("” closed", substring = true, useUnmergedTree = true)
            val said = words.fetchSemanticsNode().config[SemanticsProperties.Text].joinToString("") { it.text }
            assertTrue(said, said.endsWith("🙂…” closed"))
        }
    }

    @Test
    fun ofAHugeNameOnlyTheBeginningIsSaid() {
        showNotice()
        close("chat-1", HUGE_WORD)
        compose.waitForIdle()
        assertCut(HUGE_WORD)
        compose.assertNoWordIsHuge()
        useLargeText()
        compose.waitForIdle()
        assertCut(HUGE_WORD)
        compose.assertNoWordIsHuge()
    }

    @Test
    fun onlyALongNameIsCut() {
        showNotice()
        close("one", DetailsSamples.LONG_NAME)
        compose.waitForIdle()
        assertCut(DetailsSamples.LONG_NAME)
        val words = compose.onNodeWithText("” closed", substring = true, useUnmergedTree = true)
        val undo = part("Undo").assertIsDisplayed().getUnclippedBoundsInRoot()
        assertTrue(words.getUnclippedBoundsInRoot().height < 24.dp)
        assertTrue(undo.right <= SCREEN_WIDTH - 35.dp + 1.dp)
        close("two", "Easing on the desktop")
        assertSays("“Easing on the desktop” closed")
    }

    @Test
    fun withLargeTextALongNameTakesTwoLines() {
        useLargeText()
        showNotice()
        close("one", DetailsSamples.LONG_NAME)
        compose.waitForIdle()
        assertCut(DetailsSamples.LONG_NAME)
        val words = compose.onNodeWithText("” closed", substring = true, useUnmergedTree = true)
        val undo = part("Undo").assertIsDisplayed().getUnclippedBoundsInRoot()
        assertTrue(words.getUnclippedBoundsInRoot().height in undo.height * 1.5f..undo.height * 2.5f)
        assertTrue(undo.right < SCREEN_WIDTH)
        tap("Undo")
        assertDone("undo")
        stage.save("153-large")
    }

    @Test
    fun aNoticeStaysAtLeastItsTime() {
        for (notice in listOf(SessionNotice.Copied, SessionNotice.ChatClosed("one"))) {
            assertTrue(noticeTime(compose.activity, notice) >= notice.time)
        }
    }

    // The setup

    private var setup by mutableStateOf(SetupState())

    private fun showCard(first: SetupState) {
        setup = first
        stage.show {
            DetailsSession(fontScale = fontScale, above = {
                SetupCard(
                    setup,
                    { done += "show" },
                    { done += "repair" },
                    DetailsSamples.Above,
                    DetailsSamples.CLOCK,
                )
            })
        }
    }

    private fun readOnly(state: SetupState) =
        state.copy(isReadable = false, rights = state.rights?.copy(mayWrite = false, isViewOnly = true))

    @Test
    fun whatRunsOpensItsOutputAndGoesAwayInTheEnd() {
        showCard(DetailsSamples.setupState(SetupRun.State.Running))
        text("Setting up").assertHasClickAction().assertTouchHeightIsEqualTo(48.dp).performClick()
        assertDone("show")
        text("Setting up").assert(hasText("pnpm install · 0:48"))

        setup = DetailsSamples.setupState(SetupRun.State.Succeeded)
        assertMissing("Setting up")
    }

    @Test
    fun withoutTheCommandTheLineStillStands() {
        showCard(DetailsSamples.setupState(SetupRun.State.Running, command = null))
        text("Setting up").assert(hasText("0:48"))
        setup = DetailsSamples.setupState(SetupRun.State.Failed, command = null)
        text("The setup failed").assert(hasStateDescription("Exit 1"))
    }

    @Test
    fun aFailedSetupIsShownOrGivenToTheAgent() {
        showCard(DetailsSamples.setupState(SetupRun.State.Failed))
        text("Show").assertTouchHeightIsEqualTo(48.dp).performClick()
        text("Try again").assertTouchHeightIsEqualTo(48.dp).performClick()
        assertDone("show", "repair")

        setup = setup.copy(repair = SetupState.Repair.Sending)
        text("Try again").assertIsNotEnabled()
        setup = setup.copy(repair = SetupState.Repair.Failed)
        text("The setup failed").assert(hasText("Couldn’t give it to the agent"))
        tap("Try again")
        setup = setup.copy(repair = SetupState.Repair.Given)
        text("The setup failed").assertIsDisplayed()
        text("Try again").assertIsEnabled()
        assertDone("show", "repair", "repair")
    }

    @Test
    fun everyEndOfASetupHasItsWords() {
        showCard(DetailsSamples.setupState(SetupRun.State.Failed))
        val run = checkNotNull(setup.run).copy(exitCode = null)

        fun assertSays(
            run: SetupRun,
            title: String,
            note: String,
        ) {
            setup = setup.copy(run = run)
            text(title).assert(hasText(note))
        }
        assertSays(run.copy(reason = SetupRun.Reason.TimedOut), "The setup failed", "pnpm install, timed out")
        assertSays(run.copy(reason = SetupRun.Reason.ScriptRefused), "The setup failed", "Its script couldn’t be read")
        assertSays(run.copy(reason = SetupRun.Reason.SourceChanged), "The setup failed", "The checkout changed")
        setup = setup.copy(run = run)
        text("The setup failed").assert(hasStateDescription("pnpm install"))
        assertSays(run.copy(state = SetupRun.State.Interrupted), "The setup stopped", "pnpm install")
    }

    @Test
    fun whoCantWriteReadsTheCardOnly() {
        showCard(readOnly(DetailsSamples.setupState(SetupRun.State.Failed)))
        text("The setup failed").assertIsDisplayed()
        assertMissing("Show")
        assertMissing("Try again")
        setup = readOnly(DetailsSamples.setupState(SetupRun.State.Running))
        text("Setting up").assertHasNoClickAction()
    }

    @Test
    fun aLongCommandLeavesRoomForTheRest() {
        val command = "pnpm install --frozen-lockfile &&\n  pnpm build --filter everything --and-more"
        showCard(DetailsSamples.setupState(SetupRun.State.Failed, command = command))
        val note = "pnpm install --frozen-lockfile && pnpm build --filter everything --and-more, exit 1"
        text("The setup failed").assert(hasStateDescription(note))
        text("Show").assertIsDisplayed()
        stage.save("136-long")
        setup = DetailsSamples.setupState(SetupRun.State.Running, command = command)
        stage.save("135-long")
    }

    @Test
    fun withLargeTextTheCardStandsOnSeveralLines() {
        useLargeText()
        showCard(DetailsSamples.setupState(SetupRun.State.Failed))
        text("Show").assertIsDisplayed()
        tap("Try again")
        assertDone("repair")
        stage.save("136-large")
        setup = DetailsSamples.setupState(SetupRun.State.Running)
        text("Setting up").assertIsDisplayed()
        stage.save("135-large")
    }

    @Test
    fun aCardThatDoesntFitWaitsInsteadOfCoveringTheField() {
        setup = DetailsSamples.setupState(SetupRun.State.Failed)
        var asked by mutableStateOf(300.dp)
        stage.show {
            Column(Modifier.height(400.dp)) {
                SetupCard(setup, {}, {}, DetailsSamples.Above, DetailsSamples.CLOCK, Modifier.weight(1f, fill = false))
                Spacer(Modifier.height(asked))
                Text("Send follow up")
            }
        }
        text("The setup failed").assertIsDisplayed()
        asked = 370.dp
        text("The setup failed").assertIsNotDisplayed()
        text("Send follow up").assertIsDisplayed()
        asked = 0.dp
        text("The setup failed").assertIsDisplayed()
    }

    @Test
    fun aHugeCommandInTheCardIsBroken() {
        val failed = DetailsSamples.setupState(SetupRun.State.Failed, command = HUGE_WORD)
        showCard(failed)
        text("The setup failed").assert(hasStateDescription("$HUGE_WORD, exit 1"))
        compose.assertNoWordIsHuge()
        setup = readOnly(failed)
        compose.waitForIdle()
        compose.assertHugeWordIsBroken()
        setup = DetailsSamples.setupState(SetupRun.State.Running, command = HUGE_WORD)
        compose.waitForIdle()
        compose.assertHugeWordIsBroken()
    }

    // The output of the setup

    private fun showOutput(first: SetupState) {
        setup = first
        var isOpen by mutableStateOf(true)
        showOver {
            SetupOutputSheet(
                setup.takeIf { isOpen },
                SetupOutputActions(
                    onReadAgain = { done += "again" },
                    onRepair = { done += "repair" },
                    onStart = { done += "start" },
                ),
                onClose = {
                    done += "close"
                    isOpen = false
                },
                clock = DetailsSamples.CLOCK,
            )
        }
    }

    private fun lines(range: IntRange) = SetupOutput(range.map { "line $it" }, before = range.first - 1)

    @Test
    fun theOutputStaysAtItsEndUntilThePersonScrollsAway() {
        showOutput(DetailsSamples.setupState(SetupRun.State.Running, output = lines(1..100)))
        text("line 100").assertIsDisplayed()
        setup = setup.copy(output = lines(1..150))
        text("line 150").assertIsDisplayed()

        compose.onNode(hasScrollToIndexAction()).performScrollToIndex(20)
        text("line 21").assertIsDisplayed()
        // The first ones fall out at the top, and the ones on screen stay where they are.
        setup = setup.copy(output = lines(11..210))
        text("line 21").assertIsDisplayed()
        assertMissing("line 210")
        assertMissing("Let the agent fix it")
    }

    private fun assertCopied(text: String) {
        compose.waitForIdle()
        val clipboard = compose.activity.getSystemService(ClipboardManager::class.java)
        val copied =
            compose.runOnUiThread {
                clipboard.primaryClip
                    ?.getItemAt(0)
                    ?.text
                    ?.toString()
            }
        assertEquals(text, copied)
    }

    @Test
    fun aHugeWordInTheOutputIsBrokenButNotInItsCopy() {
        val output = SetupOutput(listOf(HUGE_WORD))
        showOutput(DetailsSamples.setupState(SetupRun.State.Failed, command = HUGE_WORD, output = output))
        compose.waitForIdle()
        compose.assertHugeWordIsBroken()
        press("Copy, Output")
        assertCopied(HUGE_WORD)
    }

    @Test
    fun theOutputIsCopiedAndGivenToTheAgent() {
        val output = SetupOutput(listOf("one", "two"), isCut = true)
        showOutput(DetailsSamples.setupState(SetupRun.State.Failed, output = output))
        text("It printed too much to keep, so the end is missing").assertIsDisplayed()
        press("Copy, Output")
        assertCopied("one\ntwo")
        tap("Let the agent fix it")
        assertDone("repair")

        setup = setup.copy(repair = SetupState.Repair.Sending)
        compose.waitForIdle()
        setup = setup.copy(repair = SetupState.Repair.Given)
        assertDone("repair", "close")
    }

    @Test
    fun aJobThatDidntArriveKeepsTheOutputOpen() {
        showOutput(DetailsSamples.setupState(SetupRun.State.Failed, output = DetailsSamples.failedOutput))
        setup = setup.copy(repair = SetupState.Repair.Sending)
        compose.waitForIdle()
        setup = setup.copy(repair = SetupState.Repair.Failed)
        text("Couldn’t give it to the agent").assertIsDisplayed()
        assertDone()
    }

    @Test
    fun aSleepingWorkspaceIsWokenOnlyByATap() {
        val asleep = DetailsSamples.setupState(SetupRun.State.Failed, workspace = DetailsState.Asleep)
        showOutput(asleep.copy(rights = asleep.rights?.copy(mayStart = true)))
        text("The workspace is asleep").assertIsDisplayed()
        tap("Start")
        assertDone("start")

        setup = asleep.copy(workspace = DetailsState.Starting)
        compose.onNodeWithContentDescription("Loading").assertIsDisplayed()
        assertMissing("The workspace is asleep")
    }

    @Test
    fun whyThereAreNoLinesIsAlwaysSaid() {
        val running = DetailsSamples.setupState(SetupRun.State.Running)
        showOutput(running)
        compose.onNodeWithContentDescription("Loading").assertIsDisplayed()
        setup = running.copy(output = SetupOutput(emptyList()))
        text("Nothing printed yet").assertIsDisplayed()
        setup = DetailsSamples.setupState(SetupRun.State.Failed, output = SetupOutput(emptyList()))
        text("It printed nothing").assertIsDisplayed()

        setup = running.copy(failure = DetailsSamples.unreachable)
        text("Couldn’t read the output").assertIsDisplayed()
        tap("Try again")
        setup = running.copy(output = lines(1..3), failure = DetailsSamples.unreachable)
        text("line 3").assertIsDisplayed()
        tap("Try again")
        assertDone("again", "again")
    }

    // The details

    private var workspace by mutableStateOf(DetailsSamples.workspace())
    private var progress by mutableStateOf(DetailsProgress())
    private var isWorking by mutableStateOf(false)
    private var maker by mutableStateOf<String?>(null)
    private var succeeds = true

    private fun showDetails(
        first: Workspace,
        onCopyLink: (() -> Unit)? = { done += "link" },
    ) {
        workspace = first
        var isOpen by mutableStateOf(true)
        val actions =
            DetailsActions(
                onCopyBranch = { done += "branch $it" },
                onPullRequest = { done += "pull request ${it.pullRequest?.number}" },
                onSetup = { done += "setup" },
                onCopyLink = onCopyLink,
                onChange = {
                    done += "$it"
                    succeeds
                },
            )
        showOver {
            DetailsSheet(
                DetailsSamples.details(workspace).takeIf { isOpen },
                maker,
                isWorking,
                progress,
                actions,
                onClose = {
                    done += "close"
                    isOpen = false
                },
                clock = DetailsSamples.CLOCK,
            )
        }
    }

    @Test
    fun theRowsCopyAndLeadOn() {
        showDetails(DetailsSamples.workspace())
        press("Copy the name")
        tap("Copy link")
        assertDone("branch run-stream", "link")
        // Where a row leads somewhere, the sheet is gone first.
        tap("#412 · Open")
        assertDone("branch run-stream", "link", "close", "pull request 412")
    }

    @Test
    fun theSetupOpensItsOutput() {
        showDetails(DetailsSamples.workspace())
        tap("Setup finished")
        assertDone("close", "setup")
    }

    @Test
    fun closeAndBackCloseTheDetails() {
        showDetails(DetailsSamples.workspace())
        compose.pressBack()
        assertDone("close")
    }

    @Test
    fun theButtonClosesTheDetails() {
        showDetails(DetailsSamples.workspace())
        press("Close")
        assertDone("close")
    }

    @Test
    fun archivingAsksOnlyWhileAnAgentWorks() {
        isWorking = true
        showDetails(DetailsSamples.workspace())
        tap("Archive")
        text("An agent is still working. Stop it and archive?").assertIsDisplayed()
        text("Archiving “iOS native redesign” ends its current turn.").assertIsDisplayed()
        tap("Cancel")
        assertDone()
        tap("Archive")
        tap("Stop and archive")
        assertDone("Archive", "close")
    }

    @Test
    fun withoutAnAgentAtWorkItIsArchivedAtOnce() {
        showDetails(DetailsSamples.workspace())
        tap("Archive")
        assertDone("Archive", "close")
    }

    @Test
    fun whatWentWrongIsSaidAndTheSheetStays() {
        succeeds = false
        showDetails(DetailsSamples.workspace())
        tap("Archive")
        assertDone("Archive")
        progress = DetailsProgress(running = DetailsChange.Archive)
        compose.onNodeWithContentDescription("Loading", useUnmergedTree = true).assertIsDisplayed()
        text("Archive").assertHasNoClickAction()

        val sentences =
            mapOf(
                DetailsProblem.Unreachable to "Couldn’t reach Zeros",
                DetailsProblem.NotAllowed to "You can’t change this workspace",
                DetailsProblem.TooEarly to "This workspace can’t be archived yet",
                DetailsProblem.Other to "Couldn’t archive this workspace",
            )
        for ((problem, sentence) in sentences) {
            progress = DetailsProgress(failed = DetailsChange.Archive, problem = problem)
            text(sentence).performScrollTo().assertIsDisplayed()
        }
    }

    @Test
    fun anArchivedWorkspaceComesBackButItsOutputCantBeRead() {
        showDetails(DetailsSamples.workspace(WorkspaceState.Stopped).copy(archivedAt = "2025-12-11T10:00:00.000Z"))
        text("Archived").assertIsDisplayed()
        assertMissing("Archive")
        text("Setup finished").assertHasNoClickAction()
        tap("Unarchive")
        assertDone("Unarchive", "close")
    }

    @Test
    fun aFailedWorkspaceSaysWhyAndStartsAgain() {
        val failed = DetailsSamples.workspace(WorkspaceState.Failed)
        showDetails(failed.copy(errorCode = "worker_boot_timeout", recoverable = true))
        text("Failed").assertIsDisplayed()
        text(
            "The workspace computer did not start in time. The work is kept. Start it to try again.",
        ).assertIsDisplayed()
        tap("Start")
        // It stays open, because it shows how the start is getting on.
        assertDone("Start")

        workspace = failed.copy(errorCode = "worker_boot_timeout")
        text("The workspace computer did not start in time. Delete it and create a new one.").assertIsDisplayed()
        assertMissing("Start")
        workspace = failed.copy(errorCode = "something_new")
        text("This cloud workspace is unavailable.").assertIsDisplayed()
    }

    @Test
    fun aRefusedWakeExplainsWhatWasKeptAndHowToTryAgain() {
        val failed = DetailsSamples.workspace(WorkspaceState.Failed)
        showDetails(failed.copy(errorCode = "cloud_source_review_required"))
        text("This repository’s identity changed on GitHub. Create a new workspace from it.").assertIsDisplayed()
        assertMissing("Start")

        val wake = failed.copy(recoverable = true)
        val source = "Zeros can’t confirm that this is still the same GitHub repository. The work is kept."
        val setup = "Zeros can’t tell which setup script belongs to this workspace. The work is kept."
        val environment = "This workspace’s saved environment is missing. The work is kept."
        val access = "This workspace’s Creator no longer has cloud access. The work is kept."
        val limit = "More than 128 MCP servers are set up. The work is kept."
        val sentences =
            mapOf(
                "cloud_source_review_required" to "$source Start it to try again.",
                "mcp_repository_identity_required" to "$source Start it to try again.",
                "cloud_repository_setup_review_required" to "$setup Start it to try again.",
                "cloud_environment_not_found" to "$environment Start it to try again.",
                "mcp_limit" to "$limit Remove some in Customize → MCP, then start it again.",
                "worker_configuration_failed" to
                    "This workspace couldn’t start right now. The work is kept. Start it to try again.",
            )
        for ((code, sentence) in sentences) {
            workspace = wake.copy(errorCode = code)
            text(sentence).performScrollTo().assertIsDisplayed()
            text("Start").assertHasClickAction()
        }
        for (code in listOf("workspace_creator_required", "member_access_revoked")) {
            workspace = wake.copy(errorCode = code, canExecute = true)
            text("$access An admin can reassign it, then start it again.").performScrollTo().assertIsDisplayed()
            workspace = wake.copy(errorCode = code)
            text("$access Start it when they have access again.").performScrollTo().assertIsDisplayed()
        }
    }

    @Test
    fun hugeNamesInTheDetailsAreBrokenButNotInTheirCopy() {
        val huge = DetailsSamples.workspace().copy(title = HUGE_WORD, branch = HUGE_WORD)
        showDetails(huge)
        compose.waitForIdle()
        compose.assertHugeWordIsBroken()
        press("Copy the name")
        assertDone("branch $HUGE_WORD")
    }

    @Test
    fun severalRepositoriesAllHaveTheirRows() {
        fun repository(
            name: String,
            number: Int,
            state: String,
            branch: String,
        ) = WorkspaceRepository(name, WorkspacePullRequest(null, number, state, null, branch = branch))
        showDetails(
            DetailsSamples.workspace().copy(
                repositories =
                    listOf(
                        repository("withso/zeros", 412, "ready", "run-stream"),
                        repository("withso/site", 7, "draft", "site-stream"),
                        repository("example/site", 8, "merged", "other-stream"),
                    ),
            ),
        )
        // Two are called the same, so these two also have the name of their owner.
        for (row in listOf("zeros", "run-stream", "#412 · Open", "withso/site", "site-stream", "#7 · Draft")) {
            text(row).performScrollTo().assertIsDisplayed()
        }
        for (row in listOf("example/site", "other-stream", "#8 · Merged", "Archive")) {
            text(row).performScrollTo().assertIsDisplayed()
        }
        tap("#8 · Merged")
        assertDone("close", "pull request 8")
    }

    @Test
    fun onlyWhatIsKnownIsSaid() {
        val others =
            DetailsSamples.workspace().copy(
                creatorUserId = "maya",
                following = false,
                createdByUserId = "maya",
            )
        maker = "Maya"
        showDetails(
            others.copy(
                branch = "",
                github = null,
                setup = null,
                state = ServerValue.Unknown("restoring"),
                createdAt = "2024-12-09T10:00:00.000Z",
            ),
            onCopyLink = null,
        )
        text("Maya").assert(hasText("Made on 9 December 2024"))
        text("Cloud workspace").assertIsDisplayed()
        for (row in listOf("Branch", "Pull request", "You", "Setup finished", "Copy link", "Archive")) {
            assertMissing(row)
        }
        // Someone who left has no name.
        maker = null
        text("Made on 9 December 2024").assertIsDisplayed()
    }

    @Test
    fun theSetupSaysHowAndWhenItEnded() {
        val yesterday = Instant.parse("2025-12-11T09:01:12Z")
        showDetails(DetailsSamples.workspace())
        for ((setup, words) in listOf(
            DetailsSamples.setup("running") to ("Setting up" to "0:48"),
            DetailsSamples.setup("failed", exitCode = 1) to ("Setup failed" to "Exit 1, today at 12:00"),
            DetailsSamples.setup("failed", reason = "timed_out") to ("Setup failed" to "Timed out, today at 12:00"),
            DetailsSamples.setup("interrupted") to ("Setup stopped" to "Today at 12:00"),
            DetailsSamples.setup("succeeded", startedAt = yesterday) to ("Setup finished" to "48s, 11 December"),
        )) {
            workspace = DetailsSamples.workspace().copy(setup = setup)
            text(words.first).performScrollTo().assert(hasText(words.second))
        }
    }

    /** Everything that can be tapped is large enough for a finger and has a name for a screen reader. */
    private fun assertEveryButtonCanBeUsed(title: String) {
        compose.waitForIdle()
        compose.onNode(hasText(title) and isHeading()).assertIsDisplayed()
        val buttons = compose.onAllNodes(hasClickAction()).fetchSemanticsNodes()
        assertTrue(buttons.isNotEmpty())
        for (button in buttons) {
            val name =
                button.config.getOrNull(SemanticsProperties.ContentDescription)
                    ?: button.config.getOrNull(SemanticsProperties.Text)
            assertFalse("${button.config}", name.isNullOrEmpty())
            val height = with(button.layoutInfo.density) { button.touchBoundsInRoot.height.toDp() }
            assertTrue("$name is $height high", height >= 47.9.dp)
        }
    }

    @Test
    fun everythingInTheSheetsCanBeTappedAndHasAName() {
        var sheet by mutableIntStateOf(0)
        val now = DetailsSamples.CLOCK
        val failed = DetailsSamples.setupState(SetupRun.State.Failed, output = DetailsSamples.failedOutput)
        showOver {
            DetailsSheet(
                DetailsSamples.details().takeIf { sheet == 0 },
                null,
                false,
                DetailsProgress(),
                DetailsActions({}, {}, {}, {}, { true }),
                {},
                now,
            )
            YourMessagesSheet(DetailsSamples.written.takeIf { sheet == 1 }, {}, {}, {}, now)
            SetupOutputSheet(failed.takeIf { sheet == 2 }, SetupOutputActions({}, {}, {}), {}, now)
        }
        assertEveryButtonCanBeUsed("iOS native redesign")
        sheet = 1
        assertEveryButtonCanBeUsed("Your messages")
        sheet = 2
        assertEveryButtonCanBeUsed("The setup failed")
    }

    @Test
    fun withLargeTextTheOutputAndItsButtonsStayReadable() {
        useLargeText()
        showOutput(DetailsSamples.setupState(SetupRun.State.Failed, output = DetailsSamples.failedOutput))
        compose.onNodeWithContentDescription("Copy, Output").assertIsDisplayed()
        text("Let the agent fix it").assertIsDisplayed()
        stage.save("136-output-large")
    }

    @Test
    fun withLargeTextTheDetailsCanAllBeReached() {
        useLargeText()
        showDetails(DetailsSamples.workspace().copy(title = DetailsSamples.LONG_NAME))
        stage.save("143-large")
        text("Archive").performScrollTo().assertIsDisplayed()
        tap("Archive")
        assertDone("Archive", "close")
    }

    // The messages

    private var written by mutableStateOf(DetailsSamples.written)

    private fun showMessages(
        first: WrittenMessages,
        onLoadOlder: suspend () -> Unit = { done += "older" },
    ) {
        written = first
        var isOpen by mutableStateOf(true)
        showOver {
            YourMessagesSheet(
                written.takeIf { isOpen },
                { done += "message ${it.index}" },
                onLoadOlder,
                onClose = {
                    done += "close"
                    isOpen = false
                },
                clock = DetailsSamples.CLOCK,
            )
        }
    }

    private fun messages(range: IntRange): List<WrittenMessage> =
        range.map { DetailsSamples.message(it, "question $it") }

    @Test
    fun aTapLeadsToTheMessage() {
        showMessages(DetailsSamples.written)
        tap("and the archived ones?")
        assertDone("close", "message 25")
    }

    @Test
    fun itOpensAtTheNewestAndLoadsOlderOnesWhileTheyAreInSight() {
        showMessages(WrittenMessages(messages(100..200)))
        text("question 200").assertIsDisplayed()
        // Nobody asked for older ones yet.
        assertDone()

        compose.onNode(hasScrollToIndexAction()).performScrollToIndex(101)
        compose.waitUntil { done.isNotEmpty() }
        assertEquals("older", done.first())
        written = WrittenMessages(messages(0..200), isComplete = true)
        // What was in sight stays there.
        text("question 100").assertIsDisplayed()
        compose.onNode(hasScrollToIndexAction()).performScrollToIndex(200)
        text("question 0").assertIsDisplayed()
    }

    @Test
    fun aMessageWithoutWordsSaysWhatItCarries() {
        val day = Instant.parse("2025-12-09T09:12:00Z")
        val year = Instant.parse("2024-12-09T09:12:00Z")
        showMessages(
            WrittenMessages(
                listOf(
                    DetailsSamples.message(0, "", photos = 2),
                    DetailsSamples.message(1, "", photos = 1, files = 2),
                    DetailsSamples.message(2, "", files = 1),
                    DetailsSamples.message(3, "three days ago").copy(sentAt = day),
                    DetailsSamples.message(4, "last year").copy(sentAt = year),
                ),
                isComplete = true,
            ),
        )
        text("2 photos").assert(hasText("9:12"))
        text("1 photo, 2 files").assertIsDisplayed()
        text("1 file").assertIsDisplayed()
        text("three days ago").assert(hasText("9 Dec"))
        text("last year").assert(hasText("9 Dec 2024"))
    }

    @Test
    fun anEmptyChatSaysSo() {
        showMessages(WrittenMessages(emptyList(), isComplete = true))
        text("You wrote nothing in this chat yet").assertIsDisplayed()
        assertDone()
    }

    @Test
    fun whatDidntLoadCanBeAskedForAgain() {
        showMessages(WrittenMessages(failure = DetailsSamples.unreachable))
        text("Couldn’t load your messages").assertIsDisplayed()
        tap("Try again")
        assertDone("older")
        written = WrittenMessages(messages(1..3), failure = DetailsSamples.unreachable)
        text("Couldn’t load earlier ones").assertIsDisplayed()
        text("question 3").assertIsDisplayed()
        assertDone("older")
    }

    @Test
    fun withLargeTextAMessageStaysReadable() {
        useLargeText()
        showMessages(DetailsSamples.written)
        text("write the release note").assertIsDisplayed()
        stage.save("144-large")
    }

    // Copy and share

    private fun showShare(
        hasMessages: Boolean = true,
        hasLink: Boolean = true,
    ) = showOver {
        ZerosMenu(page = Unit, name = { shareMenuName() }, onPage = { done += "gone" }, hasChecks = { false }) {
            ShareMenu(
                onBack = { done += "back" },
                onCopyConcise = { done += "concise" },
                onCopyFull = { done += "full" },
                onCopyLink = { done += "link" }.takeIf { hasLink },
                onShare = { done += "share" },
                hasMessages = hasMessages,
            )
        }
    }

    @Test
    fun everyRowOfTheShareMenuDoesItsThing() {
        showShare()
        for (row in listOf("Copy or share", "Copy concise transcript", "Copy full transcript", "Copy link", "Share")) {
            tap(row)
        }
        assertDone("back", "concise", "full", "link", "share")
    }

    @Test
    fun withoutMessagesOnlyTheLinkIsLeft() {
        showShare(hasMessages = false)
        text("Copy concise transcript").assertIsNotEnabled()
        text("Copy full transcript").assertIsNotEnabled()
        text("Share").assertIsNotEnabled()
        tap("Copy link")
        assertDone("link")
    }

    @Test
    fun aChatWithoutALinkOffersNone() {
        showShare(hasLink = false)
        assertMissing("Copy link")
        text("Share").assertIsDisplayed()
    }

    @Test
    fun aCopyIsOnTheClipboardAndOnlyOldPhonesAreTold() {
        stage.show {}
        val said = compose.runOnIdle { copyText(compose.activity, "# Working rows") }
        val clipboard = compose.activity.getSystemService(ClipboardManager::class.java)
        val clip = compose.runOnIdle { clipboard.primaryClip }
        // An emulator doesn't always give the window the focus, and without it nobody may read the clipboard.
        if (clip != null) {
            assertEquals("# Working rows", clip.getItemAt(0).text.toString())
            val isSensitive = clip.description.extras?.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE, false)
            assertFalse(isSensitive == true)
        }
        assertEquals(SessionNotice.Copied.takeIf { Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU }, said)
    }

    @Test
    fun aTextThatIsTooLongIsNeitherCopiedNorShared() {
        val text = "x".repeat(400_000)
        val started = mutableListOf<Intent>()
        assertEquals(SessionNotice.TooLong, copyText(compose.activity, transcript(text)))
        assertEquals(SessionNotice.TooLong, shareText(starting(started), transcript(text), "Working rows"))
        assertEquals(SessionNotice.TooLong, shareText(starting(started), text, "Working rows"))
        assertTrue(started.isEmpty())
        assertNull(shareText(starting(started), transcript("# Working rows"), "Working rows"))
        assertEquals(1, started.size)
    }

    @Test
    fun sharingOpensAndroidsOwnSheetWithTheText() {
        val started = mutableListOf<Intent>()
        assertNull(shareText(starting(started), "# Working rows", "Working rows"))
        val chooser = started.single()
        assertEquals(Intent.ACTION_CHOOSER, chooser.action)

        @Suppress("DEPRECATION")
        val send = checkNotNull(chooser.getParcelableExtra<Intent>(Intent.EXTRA_INTENT))
        assertEquals(Intent.ACTION_SEND, send.action)
        assertEquals("text/plain", send.type)
        assertEquals("# Working rows", send.getStringExtra(Intent.EXTRA_TEXT))
        assertEquals("Working rows", send.getStringExtra(Intent.EXTRA_SUBJECT))
    }

    /** As `Transcripts` writes it. Only that can make one in the app. */
    private fun transcript(text: String): TranscriptText =
        TranscriptText::class.java.declaredConstructors
            .first()
            .newInstance(text, 1, 1, false) as TranscriptText

    /** Keeps what would be opened, so no other app comes up in the middle of the tests. */
    private fun starting(started: MutableList<Intent>): Context =
        object : ContextWrapper(compose.activity) {
            override fun startActivity(intent: Intent) {
                started += intent
            }
        }

    private companion object {
        val SCREEN_WIDTH = 412.dp
    }
}
