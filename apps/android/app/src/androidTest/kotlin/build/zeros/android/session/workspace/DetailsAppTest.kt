package build.zeros.android.session.workspace

import android.app.Activity
import android.app.Instrumentation.ActivityResult
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Build
import androidx.activity.ComponentActivity
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.runner.intent.IntentStubberRegistry
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleChat
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.SampleScenes
import build.zeros.android.cloud.SampleSetup
import build.zeros.android.cloud.SampleWorkspace
import build.zeros.android.cloud.text
import build.zeros.android.pressBack
import build.zeros.core.WorkspaceState
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.Words
import build.zeros.core.home.AccountPlace
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.time.Duration
import java.time.Instant
import kotlin.time.Duration.Companion.seconds

private const val MENU_ROW = "Workspace details"
private const val QUESTION = "An agent is still working. Stop it and archive?"

/** The details of a workspace, its setup, its archive and what can be copied, in the whole app on a server in memory. */
@RunWith(AndroidJUnit4::class)
class DetailsAppTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val running = app.cloud.running
    private val chat = running.chats.first()
    private val setup = app.cloud.setup
    private val prompts get() = app.cloud.prompts.sent
    private val scope = MainScope()
    private val scenes = SampleScenes(app.cloud, scope)

    @After
    fun end() {
        scope.cancel()
        IntentStubberRegistry.reset()
    }

    // The way of a person.

    private fun open(
        workspace: SampleWorkspace = running,
        place: String = "zeros · ${workspace.chats.first().title}",
    ) {
        app.start()
        enter(workspace, place)
    }

    private fun enter(
        workspace: SampleWorkspace = running,
        place: String = "zeros · ${workspace.chats.first().title}",
    ) {
        waitFor(workspace.name)
        tap(workspace.name)
        waitForSession(place)
    }

    /** All of the bar's title is one element for a screen reader. */
    private fun waitForSession(place: String = "zeros · Working rows") = app.waitUntil { text(place).isDisplayed() }

    private fun openMenu() {
        button("More").performClick()
        waitFor(MENU_ROW)
    }

    private fun openDetails() {
        openMenu()
        tap(MENU_ROW)
        waitFor("Copy link")
    }

    private fun openShare() {
        openMenu()
        tap("Copy or share")
        waitFor("Copy full transcript")
    }

    private fun text(text: String): SemanticsNodeInteraction = compose.onNodeWithText(text)

    private fun line(text: String): SemanticsNodeInteraction = compose.onNodeWithText(text, substring = true)

    private fun button(name: String): SemanticsNodeInteraction = compose.onNodeWithContentDescription(name)

    private fun isThere(
        text: String,
        isPart: Boolean = false,
    ) = compose.onAllNodes(hasText(text, substring = isPart)).fetchSemanticsNodes().isNotEmpty()

    private fun waitFor(text: String) = app.waitUntil { isThere(text) }

    private fun waitForButton(name: String) =
        app.waitUntil {
            compose
                .onAllNodes(hasContentDescription(name) and hasClickAction() and isEnabled())
                .fetchSemanticsNodes()
                .isNotEmpty()
        }

    private fun waitForLine(text: String) = app.waitUntil { isThere(text, isPart = true) }

    private fun waitWithout(text: String) = app.waitUntil { !isThere(text) }

    private fun tap(text: String) {
        text(text).performClick()
    }

    private fun count(end: String) = app.cloud.requests.count { it.path.endsWith(end) }

    /** The screen with the sheet over it, which is a window of its own. */
    private fun save(name: String) {
        compose.waitForIdle()
        val windows = compose.onAllNodes(isRoot())
        val pictures =
            windows.fetchSemanticsNodes().indices.map { windows[it].captureToImage().asAndroidBitmap() }
        val picture = pictures.first().copy(Bitmap.Config.ARGB_8888, true)
        val canvas = Canvas(picture)
        for (window in pictures.drop(1)) {
            val top = (picture.height - window.height) / 2f
            canvas.drawBitmap(
                window.copy(Bitmap.Config.ARGB_8888, false),
                (picture.width - window.width) / 2f,
                top,
                null,
            )
        }
        Screenshots.save(picture, "app-details-$name")
    }

    // The clipboard. An emulator doesn't always give the app the focus, and then nobody can read it.

    private val clipboard get() = compose.activity.getSystemService(ClipboardManager::class.java)

    private fun emptyClipboard() =
        compose.runOnIdle { clipboard.setPrimaryClip(ClipData.newPlainText(null, "nothing yet")) }

    private fun waitForCopy(isIt: (String) -> Boolean) =
        app.waitUntil {
            val clip = compose.runOnUiThread { clipboard.primaryClip }
            clip == null || isIt("${clip.getItemAt(0).text}")
        }

    /** Newer phones say it themselves. */
    private fun waitForCopied() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) waitFor("Copied")
        compose.mainClock.advanceTimeBy(A_NOTICE)
        waitWithout("Copied")
    }

    // The details.

    @Test
    fun connectedToolsAreForViewersButNotArchivedWorkspaces() {
        open()
        openDetails()
        tap("Archive")
        waitFor("Archived")
        openMenu()
        waitFor("Unarchive")
        text("Connected tools").assertDoesNotExist()
        compose.pressBack()
        waitWithout(MENU_ROW)
        compose.pressBack()

        enter(app.cloud.viewOnly, place = "zeros")
        waitFor("View only")
        openMenu()
        text("Connected tools").assertIsDisplayed()
    }

    @Test
    fun sessionExtrasKeepsKnownToolsWhenTheWorkspaceSleeps() {
        open()
        openMenu()
        tap("Connected tools")
        waitFor("Linear")
        app.cloud.sleep(app.cloud.running)
        compose.mainClock.advanceTimeBy(5_000)
        text("The workspace is asleep").assertIsDisplayed()
        text("Linear").assertIsDisplayed()
        save("session-151-tools")
        tap("Start")
        app.waitUntil { app.cloud.requests.any { it.path.endsWith("/start") } }
        app.cloud.wake(app.cloud.running)
        waitWithout("The workspace is asleep")
        assertEquals(1, app.cloud.requests.count { it.path.endsWith("/start") })
        assertEquals(0, app.cloud.prompts.sent.size)
    }

    @Test
    fun moreLeadsToTheDetailsAndBackHome() {
        open()
        openMenu()
        save("more")
        tap(MENU_ROW)
        waitFor("run-stream")
        text("#412 · Open").assertIsDisplayed()
        text("Awake").assertIsDisplayed()
        text("Setup finished").assertIsDisplayed()
        text("zeros · Working rows").assertDoesNotExist()
        text(MENU_ROW).assertDoesNotExist()
        save("sheet")

        compose.pressBack()
        waitForSession()
        waitWithout("run-stream")
        compose.pressBack()
        waitFor(app.cloud.asleep.name)
    }

    @Test
    fun theBranchAndTheLinkAreCopiedWhileTheDetailsStay() {
        emptyClipboard()
        open()
        openDetails()
        button("Copy the name").performClick()
        waitForCopy { it == "run-stream" }
        save("copied")
        tap("Copy link")
        waitForCopy { it.startsWith("https://") && it.endsWith("/zeros/w/41") }
        text("run-stream").assertIsDisplayed()

        button("Close").performClick()
        waitForSession()
        waitForCopied()
    }

    @Test
    fun aWorkspaceAtWorkIsArchivedOnlyAfterAQuestionAndComesBack() {
        app.cloud.status(running.chats[1], LiveState.Working)
        open(place = "zeros · Snapshots on both phones")
        openDetails()
        tap("Archive")
        waitFor(QUESTION)
        val question = compose.onNode(isDialog() and hasAnyDescendant(hasText(QUESTION)))
        Screenshots.save(question.captureToImage().asAndroidBitmap(), "app-details-question")
        tap("Cancel")
        waitWithout(QUESTION)
        assertEquals(0, count("/archive"))

        tap("Archive")
        waitFor(QUESTION)
        tap("Stop and archive")
        waitFor("Archived")
        waitForSession("zeros · Snapshots on both phones")
        assertTrue(running.isArchived)
        app.waitUntil { running.chats[1].state == LiveState.Idle && running.state == WorkspaceState.Stopped }
        waitWithout("Copy link")
        text("Archived").assertIsDisplayed()
        save("archived")

        openMenu()
        save("archived-more")
        tap("Unarchive")
        waitForSession("zeros · Snapshots on both phones")
        text("Archived").assertDoesNotExist()
        assertFalse(running.isArchived)
        app.waitUntil { running.state == WorkspaceState.Running && app.cloud.isConnected(running) }
    }

    @Test
    fun archivingAlsoAsksWhileAnAgentWaitsForAnAnswer() {
        open()
        ask()
        openDetails()
        tap("Archive")
        waitFor(QUESTION)
        assertEquals(0, count("/archive"))
        assertFalse(running.isArchived)
        tap("Stop and archive")
        waitFor("Archived")
        assertTrue(running.isArchived)
    }

    @Test
    fun aWorkspaceThatStillStopsComesBackAwake() {
        setup.stopTime = 60.seconds
        open()
        openDetails()
        tap("Archive")
        waitFor("Archived")
        openMenu()
        tap("Unarchive")
        waitWithout("Archived")
        assertEquals(WorkspaceState.Stopping, running.state)
        compose.mainClock.advanceTimeBy(60_000)
        app.waitUntil { running.state == WorkspaceState.Running && app.cloud.isConnected(running) }
        waitForSession()
        assertFalse(running.isArchived)
    }

    @Test
    fun whatTheServerRefusesIsSaidInTheDetails() {
        open()
        openDetails()
        setup.refusal = SampleRefusal(409, "workspace_unavailable")
        tap("Archive")
        waitFor("This workspace can’t be archived yet")
        save("refused")
        compose.pressBack()
        waitForSession()
        openDetails()
        text("This workspace can’t be archived yet").assertDoesNotExist()

        setup.refusal = null
        tap("Archive")
        waitFor("Archived")
        waitForSession()
        text("Archived").assertIsDisplayed()
        app.cloud.isOnline = false
        waitFor("Offline")
        text("Archived").assertDoesNotExist()
        app.cloud.isOnline = true
        waitFor("Archived")

        // The menu is gone by the time the answer comes.
        setup.refusal = SampleRefusal(409, "actor_changed")
        openMenu()
        tap("Unarchive")
        waitFor("Couldn’t unarchive this workspace")
        setup.refusal = null
        tap("Unarchive")
        waitForSession()
        assertFalse(running.isArchived)
    }

    @Test
    fun aTurnedPhoneStillSaysWhyAWorkspaceStaysArchived() {
        app.start()
        showArchived()
        enter()
        openDetails()
        tap("Archive")
        waitFor("Archived")
        setup.refusal = SampleRefusal(409, "actor_changed")
        var hold = CompletableDeferred<Unit>()
        val start = app.cloud.routes.getValue(START)
        app.cloud.routes[START] = { request -> hold.await().let { start(request) } }
        val before = count("/start")
        openMenu()
        tap("Unarchive")
        app.waitUntil { count("/start") > before }
        compose.activityRule.scenario.recreate()
        open()
        hold.complete(Unit)
        waitFor("Couldn’t unarchive this workspace")

        // It is said once.
        compose.pressBack()
        waitForSession()
        compose.activityRule.scenario.recreate()
        open()
        text("Couldn’t unarchive this workspace").assertDoesNotExist()

        // Somebody else brings it back before the person is here again.
        hold = CompletableDeferred()
        openMenu()
        tap("Unarchive")
        compose.pressBack()
        waitFor(app.cloud.asleep.name)
        hold.complete(Unit)
        running.fields["archivedAt"] = JsonNull
        app.cloud.change(running)
        enter(place = "zeros · Asleep")
        text("Couldn’t unarchive this workspace").assertDoesNotExist()
    }

    /** The list at Home leaves them out at first. */
    private fun showArchived() {
        waitFor(running.name)
        button("Filter workspaces").performClick()
        waitFor("Show archived")
        tap("Show archived")
        compose.pressBack()
        waitWithout("Show archived")
    }

    // The setup.

    @Test
    fun eachRepositoryHasItsOwnSetupOutputAndRepair() {
        val other = "withso/tools"
        running.repositories = mapOf(running.repository to "first", other to "second")
        setup.begin(running)
        setup.begin(running, "make", other)
        setup.print(running, "tools output", repository = other)
        open()
        waitFor("Setup")
        tap("Setup")
        waitForLine("zeros · pnpm install")
        waitForLine("tools · make")
        line("tools · make").assertIsDisplayed()
        save("session-135-several")
        line("tools · make").performClick()
        waitFor("tools output")
        setup.end(running, SampleSetup.State.Failed, exitCode = 1, repository = other)
        waitFor("The setup failed")
        waitFor("Let the agent fix it")
        tap("Let the agent fix it")
        waitForSession()
        app.waitUntil { prompts.isNotEmpty() }
        val job = prompts.single().text
        assertTrue(other in job && "tools output" in job && "pnpm install" !in job)
        setup.end(running, SampleSetup.State.Succeeded, exitCode = 0)
        waitWithout("Setting up")
        text("The setup failed").assertIsDisplayed()
        save("session-136-tools")
        text("Try again").assertIsEnabled()
        openDetails()
        tap("Setup failed")
        waitFor("tools output")
        reopen()
        waitFor("tools · make, exit 1")
        text("Try again").assertIsEnabled()
        assertEquals(1, prompts.size)
    }

    @Test
    fun theSameRepositoryNameFromTwoOwnersShowsWhoOwnsEach() {
        val other = "example/zeros"
        running.repositories = mapOf(running.repository to "first", other to "second")
        setup.begin(running)
        setup.begin(running, repository = other)
        setup.print(running, "second checkout", repository = other)
        open()
        waitFor("Setup")
        tap("Setup")
        waitForLine("$other · pnpm install")
        line("$other · ").assertIsDisplayed().performClick()
        waitFor("second checkout")
    }

    @Test
    fun theSetupIsFollowedUntilItIsDone() {
        open()
        text("Setup").assertDoesNotExist()
        setup.begin(running)
        waitFor("Setup")
        save("session-135-running")
        tap("Setup")
        waitFor("Nothing printed yet")
        setup.print(running, "Packages: +1284")
        waitFor("Packages: +1284")
        text("zeros · Working rows").assertDoesNotExist()
        save("setup-output")

        setup.print(running, "Done in 47.6s")
        setup.end(running, SampleSetup.State.Succeeded, exitCode = 0)
        waitFor("Setup finished")
        waitFor("Done in 47.6s")
        text("Let the agent fix it").assertDoesNotExist()
        compose.pressBack()
        waitForSession()
        waitWithout("Setup")
    }

    /** Our card is the upper one. */
    private fun showSetup() {
        compose.onAllNodes(hasText("Show")).onFirst().performClick()
    }

    private fun reopen() {
        app.resetPhone()
        enter()
    }

    private fun waitForFailedSetup() {
        val card = hasText("The setup failed") and hasStateDescription(OUR_CARD)
        app.waitUntil { compose.onNode(card).isDisplayed() }
    }

    private fun failSetup() {
        setup.begin(running)
        // In red, as the computer has it.
        setup.print(running, "\u001B[31m$ERROR\u001B[0m")
        setup.end(running, SampleSetup.State.Failed, exitCode = 1)
    }

    @Test
    fun aFailedSetupStaysAboveTheFieldAndItsOutputIsReadAgain() {
        emptyClipboard()
        failSetup()
        open()
        waitFor("The setup failed")
        waitForFailedSetup()
        save("session-136-failed")

        setup.readRefusal = SampleRefusal(500, "INTERNAL_ERROR")
        showSetup()
        waitFor("Couldn’t read the output")
        save("setup-not-read")
        setup.readRefusal = null
        tap("Try again")
        waitFor(ERROR)
        text("Couldn’t read the output").assertDoesNotExist()
        button("Copy, Output").performClick()
        waitForCopy { it == ERROR }
        save("setup-failed-output")

        button("Close").performClick()
        waitFor("The setup failed")
        // The details lead to the same output, and Back from there to the session.
        openDetails()
        tap("Setup failed")
        waitFor(ERROR)
        compose.pressBack()
        waitForSession()
        text("Copy link").assertDoesNotExist()
    }

    @Test
    fun theOutputComesOnceTheWorkspaceIsAwake() {
        val asleep = app.cloud.asleep
        setup.begin(asleep, command = "./setup.sh")
        setup.print(asleep, "no space left on device")
        setup.end(asleep, SampleSetup.State.Failed, reason = "timed_out")
        open(asleep, place = "0colors · Asleep")
        waitFor("Timed out")
        tap("Show")
        waitFor("The workspace is asleep")
        assertEquals(0, count("/start"))
        save("setup-asleep")

        tap("Start")
        waitFor("no space left on device")
        waitFor("./setup.sh, timed out")
        assertEquals(1, count("/start"))
    }

    @Test
    fun deletedWhileQueued() {
        app.cloud.status(chat, LiveState.Working)
        failSetup()
        open()
        waitForFailedSetup()
        tap("Try again")
        waitFor("1 message waits")
        app.cloud.routes["POST /v1/cloud-v2/workspaces/{id}/prompts"] = {
            throw SampleRefusal(409, "conversation_deleted")
        }
        compose.runOnIdle {
            app.cloud.chats.delete(chat)
            app.cloud.status(chat, LiveState.Idle)
        }
        compose.mainClock.advanceTimeBy(20_000)
        text("zeros · Working rows").assertDoesNotExist()
        assertTrue(prompts.isEmpty())
        text("Try again").assertIsEnabled()
    }

    @Test
    fun remoteClose() {
        failSetup()
        open()
        waitForFailedSetup()
        compose.runOnIdle { chat.isArchived = true }
        tap("Try again")
        compose.mainClock.advanceTimeBy(A_NOTICE)
        assertTrue(chat.isArchived)
        assertTrue(prompts.isEmpty())
        text("This chat was deleted").assertDoesNotExist()
        text("Chat closed").assertIsDisplayed()
        text("Try again").assertIsEnabled()
    }

    @Test
    fun reviewDeletedChatGetsNoRepair() {
        failSetup()
        open()
        waitForFailedSetup()
        // Let the chat list finish resting so deletion is known while the log is still pending.
        compose.mainClock.advanceTimeBy(20_000)
        val operate = app.cloud.answers.getValue("WORKSPACE_REQUEST")
        app.cloud.answers["WORKSPACE_REQUEST"] = { if (it.text("op") != "workspace.setupInfo") operate(it) }
        tap("Try again")
        val other = running.chats[2]
        compose.runOnIdle {
            app.cloud.chats.delete(chat)
            app.cloud.status(other, LiveState.Working)
        }
        compose.mainClock.advanceTimeBy(1_000)
        compose.runOnIdle { app.cloud.status(other, LiveState.Idle) }
        compose.mainClock.advanceTimeBy(2_000)
        text("zeros · Working rows").assertDoesNotExist()
        compose.mainClock.advanceTimeBy(A_NOTICE)
        assertEquals(0, prompts.size)
        text("This chat was deleted").assertIsDisplayed()
        text("Try again").assertIsEnabled()
    }

    @Test
    fun reviewRepairChecksForDeletionBeforeTheNextScheduledRefresh() {
        failSetup()
        open()
        waitForFailedSetup()
        app.cloud.chats.delete(chat)
        tap("Try again")
        compose.mainClock.advanceTimeBy(A_NOTICE)
        assertEquals(0, prompts.size)
        text("This chat was deleted").assertIsDisplayed()
        text("Try again").assertIsEnabled()
    }

    @Test
    fun reviewUndoKeepsOneRepairAfterReopening() {
        app.cloud.status(chat, LiveState.Working)
        failSetup()
        open()
        waitForFailedSetup()
        tap("Try again")
        waitFor("1 message waits")
        reopen()
        waitFor("1 message waits")
        compose.mainClock.advanceTimeBy(600)
        tap("1 message waits")
        waitFor(JOB)
        compose.mainClock.advanceTimeBy(600)
        button("More for this message").performClick()
        waitFor("Delete")
        compose.mainClock.advanceTimeBy(600)
        tap("Delete")
        waitFor("Undo")
        text("Try again").assertIsEnabled()
        tap("Undo")
        waitFor("1 message waits")
        compose.mainClock.advanceTimeBy(A_NOTICE)
        text("Try again").assertIsEnabled()
        assertEquals(0, prompts.size)
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals(chat, prompts.single().chat)
        text("Try again").assertIsEnabled()
    }

    @Test
    fun reviewDeletedRepairCanBeRequestedAgain() {
        app.cloud.status(chat, LiveState.Working)
        failSetup()
        open()
        waitForFailedSetup()
        tap("Try again")
        waitFor("1 message waits")
        compose.mainClock.advanceTimeBy(600)
        tap("1 message waits")
        waitFor(JOB)
        compose.mainClock.advanceTimeBy(600)
        button("More for this message").performClick()
        waitFor("Delete")
        compose.mainClock.advanceTimeBy(600)
        tap("Delete")
        waitWithout(JOB)
        compose.mainClock.advanceTimeBy(A_NOTICE)
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        reopen()
        waitForFailedSetup()
        assertEquals(0, prompts.size)
        text("Try again").assertIsEnabled()
        tap("Try again")
        compose.mainClock.advanceTimeBy(A_NOTICE)
        assertEquals(chat, prompts.single().chat)
    }

    @Test
    fun reviewRecoveryReleasesTheChat() {
        failSetup()
        open()
        waitForFailedSetup()
        tap("Show")
        waitFor(ERROR)
        compose.runOnIdle {
            running.setups.clear()
            app.cloud.change(running, WorkspaceState.Starting)
        }
        compose.mainClock.advanceTimeBy(A_NOTICE)
        text("zeros · Working rows").assertIsDisplayed()
        text(ERROR).assertDoesNotExist()
    }

    private fun failures(names: List<String>) {
        running.repositories = (listOf(running.repository) + names).associateWith { it.substringAfter('/') }
        for (name in running.repositories.keys) {
            setup.begin(running, repository = name)
            setup.print(running, "Log for $name", repository = name)
            setup.end(running, SampleSetup.State.Failed, exitCode = 1, repository = name)
        }
        open()
        waitForLine("zeros · pnpm install")
        compose.mainClock.advanceTimeBy(A_NOTICE)
    }

    @Test
    fun reviewFiveSetupsAtLargeType() {
        app.fontScale = 2f
        val names = (1..4).map { "withso/" + "payments-".repeat(9) + it }
        failures(names)
        save("session-136-five")
        line("All 51 tests pass").assertIsDisplayed()
        val start = text("zeros · Working rows").fetchSemanticsNode().boundsInRoot.bottom
        val field =
            compose
                .onNode(hasSetTextAction())
                .fetchSemanticsNode()
                .boundsInRoot.top
        val top =
            compose
                .onAllNodes(hasText("The setup failed"))
                .onFirst()
                .fetchSemanticsNode()
                .boundsInRoot.top
        assertTrue(field - top <= (field - start) / 3)
        button("Show, ${names.last()}").performScrollTo().performClick()
        waitFor("Log for ${names.last()}")
    }

    @Test
    fun reviewDistinctRepositoryNames() {
        val names = listOf("withso/payments-infrastructure-europe", "withso/payments-infrastructure-asia")
        failures(names)
        save("session-136-similar")
        val short = line("zeros · pnpm install").fetchSemanticsNode()
        val long = text(names.first().substringAfter('/')).fetchSemanticsNode()
        with(short.layoutInfo.density) {
            assertEquals(58.dp.roundToPx(), short.layoutInfo.parentInfo!!.height)
            assertEquals(long.boundsInRoot.height.toInt() + 2 * 8.dp.roundToPx(), long.layoutInfo.parentInfo!!.height)
        }
        for (name in names) {
            text(name.substringAfter('/')).assertIsDisplayed()
            button("Show, $name").assertIsDisplayed()
            button("Try again, $name").assertIsDisplayed()
        }
    }

    @Test
    fun reviewRepairWaitsForTheEarlierUpload() {
        failSetup()
        open()
        waitForFailedSetup()
        val write = app.cloud.operations.getValue("attachment.write")
        app.cloud.operations["attachment.write"] = { _, _ -> throw SampleRefusal(503, "BUSY") }
        val copy = compose.activity.noBackupFilesDir.resolve("accounts/sample/one/notes.md")
        checkNotNull(copy.parentFile).mkdirs()
        copy.writeText("What we said")
        val file = TileContent.File(copy.name, "text/markdown", copy.length(), copy.path)
        val home = (app.home.place.value as AccountPlace.Inside).home
        val address = home.chats.open(running.id, chat.id).address
        compose.runOnIdle { app.drafts.change(address) { Draft(Words("Read this"), listOf(Tile("one", file))) } }
        waitForButton("Send")
        button("Send").performClick()
        tap("Try again")
        compose.mainClock.advanceTimeBy(1_000)
        assertEquals(0, prompts.size)
        app.cloud.operations["attachment.write"] = write
        app.waitUntil { prompts.isNotEmpty() }
        assertTrue(prompts.single().text.contains("Read this"))
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        app.waitUntil { prompts.size >= 2 }
        assertEquals(2, prompts.size)
        assertTrue(ERROR in prompts.last().text)
    }

    @Test
    fun rerunOnlyTheChosenRepository() {
        setup.supportsRerun = true
        val tools = "withso/tools"
        failures(listOf(tools))
        button("Try again, $tools").performClick()
        waitForLine("tools · pnpm install")
        waitFor("Setting up")
        text("zeros · pnpm install, exit 1").assertIsDisplayed()
        save("session-135-rerun")
        setup.print(running, "The new output", repository = tools)
        line("tools · pnpm install").performClick()
        waitFor("The new output")
        text("Log for $tools").assertDoesNotExist()
        setup.end(running, SampleSetup.State.Succeeded, exitCode = 0, repository = tools)
        waitFor("Setup finished")
        button("Close").performClick()
        waitForSession()
        waitWithout("Setting up")
        text("The setup failed").assertIsDisplayed()
        assertEquals(listOf(tools), setup.reran)
        assertEquals(0, prompts.size)
        save("session-136-other")
    }

    @Test
    fun rerunAfterTheAgentHasRepairedTheCheckout() {
        setup.supportsRerun = true
        failSetup()
        open()
        waitForFailedSetup()
        tap("Show")
        waitFor(ERROR)
        text("Let the agent fix it").assertIsDisplayed()
        tap("Let the agent fix it")
        waitWithout(ERROR)
        assertEquals(0, setup.attempts)
        app.waitUntil { prompts.isNotEmpty() }
        app.closeKeyboard()
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        waitForSession()
        text("The setup failed").assertIsDisplayed()
        text("Try again").assertIsEnabled()
        tap("Try again")
        waitFor("Setup")
        setup.end(running, SampleSetup.State.Failed, exitCode = 1)
        waitFor("The setup failed")
        tap("Try again")
        waitFor("Setup")
        setup.end(running, SampleSetup.State.Succeeded, exitCode = 0)
        waitWithout("Setup")
        text("The setup failed").assertDoesNotExist()
        assertEquals(2, setup.reran.size)
        assertEquals(1, prompts.size)
    }

    @Test
    fun rerunAfterTheWorkerUpgradesWithAnOldAssignment() {
        setup.supportsRerun = false
        failSetup()
        open()
        waitForFailedSetup()
        tap("Try again")
        app.waitUntil { prompts.isNotEmpty() }
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        compose.mainClock.advanceTimeBy(A_NOTICE)
        tap("Try again")
        compose.mainClock.advanceTimeBy(A_NOTICE)
        assertEquals(1, prompts.size)
        setup.supportsRerun = true
        reopen()
        waitForFailedSetup()
        text("Try again").assertIsEnabled()
        tap("Try again")
        waitFor("Setup")
        assertEquals(1, setup.reran.size)
        assertEquals(1, prompts.size)
    }

    @Test
    fun rerunFallsBackOnlyWhenExplicitlyUnsupported() {
        setup.supportsRerun = false
        failSetup()
        open()
        waitForFailedSetup()
        tap("Try again")
        app.waitUntil { prompts.isNotEmpty() }
        text("The setup failed").assertIsDisplayed()
        assertEquals(1, prompts.size)
        assertTrue(setup.reran.isEmpty())
        assertEquals(1, setup.attempts)
    }

    @Test
    fun rerunBusyKeepsTheFailureAndChangedReadsTheWorkspace() {
        setup.supportsRerun = true
        failSetup()
        open()
        waitForFailedSetup()
        app.cloud.operations["workspace.rerunSetup"] = { _, _ -> throw SampleRefusal(409, "SETUP_BUSY") }
        tap("Try again")
        compose.mainClock.advanceTimeBy(A_NOTICE)
        text("Couldn’t start setup").assertIsDisplayed()
        text("Try again").assertIsEnabled()
        val reads = count("/" + running.id)
        app.cloud.operations["workspace.rerunSetup"] = { _, _ -> throw SampleRefusal(409, "SETUP_CHANGED") }
        tap("Try again")
        compose.mainClock.advanceTimeBy(A_NOTICE)
        assertTrue(count("/" + running.id) > reads)
        assertTrue(prompts.isEmpty())
        assertTrue(setup.reran.isEmpty())
    }

    @Test
    fun closingTheOutputKeepsTheFailure() {
        failSetup()
        open()
        waitForFailedSetup()
        tap("Show")
        waitFor(ERROR)
        text("Hide setup").assertDoesNotExist()
        button("Close").performClick()
        waitForSession()
        text("The setup failed").assertIsDisplayed()
        reopen()
        waitForFailedSetup()
        text("The setup failed").assertIsDisplayed()
        openDetails()
        tap("Setup failed")
        waitFor(ERROR)
        assertEquals(0, prompts.size)
    }

    @Test
    fun theFailureStaysAfterAssignmentReopeningAndWake() {
        failSetup()
        open()
        waitFor("The setup failed")
        tap("Try again")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals(chat, prompts.single().chat)
        assertTrue(ERROR in prompts.single().text)
        waitFor(JOB)
        compose.mainClock.advanceTimeBy(A_NOTICE)
        text("The setup failed").assertIsDisplayed()
        save("session-136-given")

        compose.pressBack()
        enter()
        waitFor(JOB)
        compose.mainClock.advanceTimeBy(A_NOTICE)
        text("The setup failed").assertIsDisplayed()
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        compose.mainClock.advanceTimeBy(A_NOTICE)
        text("The setup failed").assertIsDisplayed()
        reopen()
        waitForFailedSetup()
        text("Try again").assertIsEnabled()
        assertEquals(1, prompts.size)

        // The worker preserves the terminal result across wake, even after an agent edited files.
        compose.runOnIdle { app.cloud.change(running, WorkspaceState.Stopped) }
        compose.mainClock.advanceTimeBy(A_NOTICE)
        compose.runOnIdle { app.cloud.change(running, WorkspaceState.Running) }
        compose.mainClock.advanceTimeBy(A_NOTICE)
        text("The setup failed").assertIsDisplayed()
        text("Try again").assertIsEnabled()
        assertEquals(1, prompts.size)
    }

    @Test
    fun theFailedSetupWaitsForAnAgentAtWork() {
        app.cloud.status(chat, LiveState.Working)
        failSetup()
        open()
        waitFor("The setup failed")
        showSetup()
        waitFor(ERROR)
        waitFor("Let the agent fix it")
        tap("Let the agent fix it")
        waitWithout(ERROR)
        waitFor("1 message waits")
        text("The setup failed").assertIsDisplayed()
        save("setup-waits")
        assertEquals(0, prompts.size)
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        app.waitUntil { prompts.size == 1 }
        text("The setup failed").assertIsDisplayed()
    }

    @Test
    fun theSessionOnScreenAtTheTapGetsTheFailedSetup() {
        failSetup()
        open()
        waitForFailedSetup()
        // The computer doesn't answer any more, so the job goes a while after the tap.
        val operate = app.cloud.answers.getValue("WORKSPACE_REQUEST")
        app.cloud.answers["WORKSPACE_REQUEST"] = { if (it.text("op") != "workspace.setupInfo") operate(it) }
        tap("Try again")
        tap(running.name)
        tap(running.chats[1].title)
        waitForSession("zeros · ${running.chats[1].title}")
        openDetails()
        assertEquals(0, prompts.size)
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals(chat, prompts.single().chat)
        compose.mainClock.advanceTimeBy(A_NOTICE)
        text("run-stream").assertIsDisplayed()
    }

    @Test
    fun withoutSendingNothingIsOfferedThatIsAMessage() {
        app.canSend = false
        failSetup()
        open()
        waitFor("The setup failed")
        text("Try again").assertDoesNotExist()
        save("setup-no-sending")
        showSetup()
        waitFor(ERROR)
        button("Copy, Output").assertIsDisplayed()
        text("Let the agent fix it").assertDoesNotExist()
    }

    private fun ask() {
        app.waitUntil { app.cloud.isConnected(running) }
        compose.runOnIdle { scenes.play("question") }
        waitFor(ASKED)
        // Until every card has come or gone.
        compose.mainClock.advanceTimeBy(A_NOTICE)
    }

    @Test
    fun aQuestionTakesPrecedenceOverAFailedSetup() {
        failSetup()
        open()
        waitForFailedSetup()
        ask()
        save("cards")
        compose.onNode(hasStateDescription(OUR_CARD)).assertDoesNotExist()
        text(ASKED).assertIsDisplayed()
        text("Send answer").assertIsDisplayed()
        compose.onNode(hasSetTextAction()).assertIsDisplayed()
    }

    @Test
    fun aSingleFailedSetupKeepsItsWaitingActionAboveTheKeyboard() {
        app.fontScale = 2f
        app.cloud.status(chat, LiveState.Working)
        failSetup()
        open()
        waitForFailedSetup()
        val field = compose.onNode(hasSetTextAction())
        field.performTextInput(WAITING)
        waitForButton("Send")
        button("Send").performClick()
        app.closeKeyboard()
        waitFor("1 message waits")
        app.keyboard = 380.dp
        compose.mainClock.advanceTimeBy(600)
        text("The setup failed").assertIsDisplayed()
        field.assertIsDisplayed()
        text("1 message waits").performScrollTo().assertIsDisplayed()
        save("setup-above-keyboard")
        text("1 message waits").performClick()
        app.keyboard = 0.dp
        waitFor(WAITING)
        field.assertIsDisplayed()
        assertEquals(0, prompts.size)
    }

    @Test
    fun aFailedSetupHasOnlyOneCardAndLeavesRoomForWhatWaits() {
        app.cloud.status(chat, LiveState.Working)
        failSetup()
        open()
        waitForFailedSetup()
        compose.onNode(hasSetTextAction()).performTextInput(WAITING)
        waitForButton("Send")
        button("Send").performClick()
        app.waitUntil { compose.onNode(hasText("Send follow up")).isDisplayed() }
        app.closeKeyboard()
        waitFor("1 message waits")
        text("The setup failed").assertIsDisplayed()
        text("1 message waits").assertIsDisplayed()
        text("1 queued").assertDoesNotExist()
        ask()
        save("cards-all")
        text("The setup failed").assertDoesNotExist()
        text(ASKED).assertIsDisplayed()
        compose.onNode(hasText(WAITING) and !hasSetTextAction()).assertDoesNotExist()
        compose.onNode(hasSetTextAction()).assertIsDisplayed()
        assertEquals(0, prompts.size)
    }

    // Copy and share.

    /** So many turns that the server gives them in several parts. */
    private fun makeLong(
        chat: SampleChat = this.chat,
        end: Instant = Instant.now(),
    ) {
        for (turn in 1..TURNS) {
            val messages =
                arrayOf(
                    SampleMessages.person("Question $turn", id = "question-$turn"),
                    SampleMessages.thought("Thought $turn"),
                    SampleMessages.reading("/workspace/file-$turn.kt"),
                    SampleMessages.agent("Answer $turn"),
                )
            app.cloud.say(chat, *messages, at = end.minusSeconds(60L * (TURNS - turn)))
        }
    }

    private fun pages() =
        app.cloud.requests.count { it.path.endsWith("/history") && it.body.text("op") == "messages.range" }

    @Test
    fun aLongSessionIsReadToItsBeginningAndCopied() {
        makeLong()
        emptyClipboard()
        open()
        openShare()
        text(MENU_ROW).assertDoesNotExist()
        save("share")
        compose.pressBack()
        waitFor(MENU_ROW)
        tap("Copy or share")
        waitFor("Copy concise transcript")
        val before = pages()
        tap("Copy concise transcript")
        waitForSession()
        app.waitUntil { pages() >= before + 2 }
        waitForCopy { "Question 1\n" in it && "Answer $TURNS" in it && "Thought" !in it }
        waitForCopied()

        openShare()
        tap("Copy full transcript")
        waitForCopy { "Question 1\n" in it && "Thought $TURNS" in it }
        waitForCopied()
    }

    @Test
    fun whatCantBeCopiedSaysWhyBelowTheTitle() {
        makeLong()
        open()
        app.waitUntil { pages() > 0 && app.cloud.isConnected(running) }
        val history = app.cloud.routes.getValue(HISTORY)
        app.cloud.routes[HISTORY] = { request ->
            if (request.body.text("op") == "messages.range") throw SampleRefusal(500, "internal")
            history(request)
        }
        openShare()
        tap("Copy full transcript")
        waitFor("Couldn’t load this chat")
        save("not-loaded")
        compose.mainClock.advanceTimeBy(A_NOTICE)
        waitWithout("Couldn’t load this chat")

        app.cloud.routes[HISTORY] = history
        val pages = Array(LONG_PAGES) { SampleMessages.agent("$it".repeat(LONG_PAGE)) }
        app.cloud.say(chat, *pages)
        openShare()
        tap("Copy full transcript")
        waitFor("Too long to copy or share")
        save("too-long")
        // Whatever lasts waits for that.
        app.cloud.isOnline = false
        waitFor("Offline")
        text("Too long to copy or share").assertDoesNotExist()
    }

    /** What Android would open for sharing. A test needs the other windows itself, to send the app to the back. */
    private fun keepShareWindowsAway(): List<Intent> {
        val opened = mutableListOf<Intent>()
        IntentStubberRegistry.load { intent ->
            if (intent.action != Intent.ACTION_CHOOSER) return@load null
            opened += intent
            ActivityResult(Activity.RESULT_CANCELED, null)
        }
        return opened
    }

    @Test
    fun shareOpensAndroidsSheetAndTheLinkLeadsToTheSession() {
        val opened = keepShareWindowsAway()
        emptyClipboard()
        open()
        openShare()
        tap("Share")
        app.waitUntil { opened.isNotEmpty() }
        val chooser = opened.single()
        assertEquals(Intent.ACTION_CHOOSER, chooser.action)

        @Suppress("DEPRECATION")
        val send = checkNotNull(chooser.getParcelableExtra<Intent>(Intent.EXTRA_INTENT))
        assertEquals("Working rows", send.getStringExtra(Intent.EXTRA_SUBJECT))
        val shared = "${send.getStringExtra(Intent.EXTRA_TEXT)}"
        assertTrue(shared, "All 51 tests pass." in shared && "pnpm test:ios" !in shared)
        waitForSession()

        openShare()
        tap("Copy link")
        waitForCopy { it.endsWith("/zeros/w/41?session=${chat.id}") }
        waitForSession()
        waitForCopied()
    }

    /** Holds back what the app reads of the session, until that is completed. */
    private fun holdHistory(): CompletableDeferred<Unit> {
        val hold = CompletableDeferred<Unit>()
        val history = app.cloud.routes.getValue(HISTORY)
        app.cloud.routes[HISTORY] = { request ->
            if (request.body.text("op") == "messages.range") hold.await()
            history(request)
        }
        return hold
    }

    @Test
    fun aTurnedPhoneStillCopiesTheLongSession() {
        makeLong()
        emptyClipboard()
        open()
        app.waitUntil { pages() > 0 && app.cloud.isConnected(running) }
        val hold = holdHistory()
        val before = pages()
        openShare()
        tap("Copy full transcript")
        app.waitUntil { pages() > before }
        compose.activityRule.scenario.recreate()
        // The screens of a test begin at Home again.
        open()
        hold.complete(Unit)
        waitForCopy { "Question 1\n" in it && "Answer $TURNS" in it }
        waitForCopied()
    }

    @Test
    fun whatIsSharedWaitsForTheAppAndIsForgottenWithTheSession() {
        val opened = keepShareWindowsAway()
        makeLong()
        open()
        app.waitUntil { pages() > 0 && app.cloud.isConnected(running) }
        val hold = holdHistory()
        val before = pages()
        openShare()
        tap("Share")
        app.waitUntil { pages() > before }
        compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        hold.complete(Unit)
        compose.mainClock.advanceTimeBy(A_NOTICE)
        compose.runOnIdle { assertEquals(0, opened.size) }
        compose.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        app.waitUntil { opened.size == 1 }

        // Whoever goes away meanwhile doesn't want it any more.
        waitForSession()
        val again = holdHistory()
        val read = pages()
        openShare()
        tap("Share")
        app.waitUntil { pages() > read }
        compose.pressBack()
        waitFor(app.cloud.asleep.name)
        again.complete(Unit)
        compose.mainClock.advanceTimeBy(A_NOTICE)
        enter()
        compose.mainClock.advanceTimeBy(A_NOTICE)
        compose.runOnIdle { assertEquals(1, opened.size) }
    }

    // The notices.

    @Test
    fun whatIsWorstIsSaidFirst() {
        val other = app.cloud.viewOnly
        val chat = other.chats.first()
        open(other, place = "zeros")
        waitFor("View only")
        app.cloud.isOnline = false
        waitFor("Offline")
        text("View only").assertDoesNotExist()
        save("offline")

        val history = app.cloud.routes.getValue(HISTORY)
        app.cloud.routes[HISTORY] = { throw SampleRefusal(500, "internal") }
        app.cloud.isOnline = true
        app.cloud.say(chat, SampleMessages.agent("One more sentence"))
        waitFor("Not up to date")
        text("View only").assertDoesNotExist()
        save("not-up-to-date")
        app.cloud.routes[HISTORY] = history
        tap("Not up to date")
        waitFor("View only")
        text("View only").assertHasNoClickAction()
    }

    @Test
    fun theWorkspaceOfAColleagueIsOnlyLookedAt() {
        val other = app.cloud.viewOnly
        setup.begin(other)
        open(other, place = "zeros")
        waitFor("View only")
        text("Setup").assertHasNoClickAction()
        save("view-only")
        openDetails()
        text("onboarding-copy").assertIsDisplayed()
        text("Archive").assertDoesNotExist()
        text("Setting up").assertHasNoClickAction()
        compose.pressBack()
        waitForSession("zeros")

        // It has no answer to give, because nobody may ask its computer.
        assertEquals(0, count("/connect"))
        openShare()
        text("Copy concise transcript").assertIsDisplayed()
    }

    /** Which of these stand on the screen. */
    private fun notices() = listOf(NOT_LOADED, NOT_STOPPED, NOT_CURRENT).filter { isThere(it) }

    @Test
    fun onlyOneNoticeStandsBelowTheTitle() {
        makeLong()
        open()
        waitFor("Question $TURNS")
        // The status read before Stop must find the same running turn as the chat.
        compose.onNode(hasSetTextAction()).performTextInput("Check this answer")
        waitForButton("Send")
        button("Send").performClick()
        app.closeKeyboard()
        app.waitUntil { chat.state == LiveState.Working && app.cloud.isConnected(running) }
        app.cloud.routes[STOP] = { throw SampleRefusal(500, "internal") }
        button("Stop the agent").assertIsEnabled().assertIsDisplayed().performSemanticsAction(SemanticsActions.OnClick)
        waitFor(NOT_STOPPED)
        assertEquals(1, count("/prompts/stop"))

        // What the field says stands before ours.
        val history = app.cloud.routes.getValue(HISTORY)
        app.cloud.routes[HISTORY] = { throw SampleRefusal(500, "internal") }
        app.cloud.say(chat, SampleMessages.agent("One more sentence"))
        compose.mainClock.advanceTimeBy(A_NOTICE)
        compose.waitForIdle()
        assertEquals(listOf(NOT_STOPPED), notices())
        save("notice-field")
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        waitFor(NOT_CURRENT)
        assertEquals(listOf(NOT_CURRENT), notices())

        // And what the chat says stands before both.
        val list = compose.onNode(hasScrollToIndexAction())
        app.waitUntil {
            list.performSemanticsAction(SemanticsActions.ScrollBy) { scroll -> assertTrue(scroll(0f, -FAR)) }
            isThere(NOT_LOADED)
        }
        assertEquals(listOf(NOT_LOADED), notices())
        save("notice-chat")
        app.cloud.routes[HISTORY] = history
        tap("Try again")
        app.waitUntil { notices().isEmpty() }
    }

    // The places in the chat.

    /** The colour beside words of the person, which stand at the end of their line. */
    private fun groundBeside(words: String): Int {
        val row = text(words).fetchSemanticsNode().boundsInRoot
        val picture =
            compose
                .onAllNodes(isRoot())
                .onFirst()
                .captureToImage()
                .asAndroidBitmap()
        return picture.getPixel(row.left.toInt() / 2, row.center.y.toInt())
    }

    /** The [message] is in sight, with a light behind it that then goes out. */
    private fun assertLightsUp(
        message: String,
        tap: () -> Unit,
    ) {
        compose.waitForIdle()
        compose.mainClock.autoAdvance = false
        tap()
        app.waitUntil {
            compose.mainClock.advanceTimeByFrame()
            text(message).isDisplayed()
        }
        repeat(3) { compose.mainClock.advanceTimeByFrame() }
        val lit = groundBeside(message)
        save("lit")
        compose.mainClock.autoAdvance = true
        compose.waitForIdle()
        assertNotEquals(lit, groundBeside(message))
        text(message).assertIsDisplayed()
    }

    @Test
    fun aTapOnAMessageLeadsToItInTheSession() {
        makeLong()
        open()
        openMenu()
        tap("Your messages")
        waitFor("Question $TURNS")
        save("messages")
        val list = compose.onNode(hasScrollToIndexAction())
        app.waitUntil {
            // The older ones come while their place is in sight.
            list.performSemanticsAction(SemanticsActions.ScrollBy) { scroll ->
                assertTrue(scroll(0f, FAR))
            }
            isThere("Question 1")
        }
        assertLightsUp("Question 1") { tap("Question 1") }
        waitForSession()
        text("Your messages").assertDoesNotExist()
    }

    @Test
    fun yourMessagesLeaveOutWhatZerosWrote() {
        val finished =
            SampleMessage("finished", "text") { createdAt ->
                buildJsonObject {
                    put("id", "finished")
                    put("kind", "text")
                    put("role", "user")
                    put("text", "Chat finished")
                    put("autoAction", "handover-result")
                    put("createdAt", createdAt)
                }
            }
        app.cloud.say(chat, finished)
        open()
        openMenu()
        tap("Your messages")
        waitFor("how does the run stream loader work on iOS?")
        text("Chat finished").assertDoesNotExist()
    }

    @Test
    fun aHitLeadsToItsMessageInAnotherSession() {
        // The workspace opens with its newest session, which is another one.
        val other = running.chats[2]
        makeLong(other, end = Instant.now().minus(Duration.ofDays(30)))
        open()
        tap(running.name)
        waitFor("All chats")
        tap("All chats")
        waitWithout("All chats")
        compose.onNode(hasSetTextAction()).performTextInput("Question 1")
        waitFor("Messages")
        app.waitUntil {
            compose.onAllNodes(hasText("Question 1") and !hasSetTextAction()).fetchSemanticsNodes().size ==
                1
        }
        save("hit")
        val before = pages()
        // It is far up in a session that this phone hasn't read yet.
        assertLightsUp("Question 1") {
            compose.onNode(hasText("Question 1") and !hasSetTextAction()).performClick()
        }
        waitForSession("zeros · ${other.title}")
        assertTrue(pages() > before + 1)
        compose.pressBack()
        waitFor(app.cloud.asleep.name)
    }

    @Test
    fun moreOpensWhatTheFieldKnowsAndBackClosesOnlyThat() {
        open()
        openMenu()
        tap("Context and limits")
        waitFor("Send a message to see how full this chat is")
        text("zeros · Working rows").assertDoesNotExist()
        save("context")
        compose.pressBack()
        waitForSession()
        openMenu()
        tap("Connected tools")
        waitFor("Linear")
        save("tools")
        compose.pressBack()
        waitForSession()
        waitWithout("Linear")
        compose.pressBack()
        waitFor(app.cloud.asleep.name)
    }

    private companion object {
        const val HISTORY = "POST /v1/cloud-v2/workspaces/{id}/history"
        const val START = "POST /v1/cloud-v2/workspaces/{id}/start"
        const val STOP = "POST /v1/cloud-v2/workspaces/{id}/prompts/stop"
        const val NOT_LOADED = "Couldn’t load more"
        const val NOT_STOPPED = "Couldn’t stop"
        const val NOT_CURRENT = "Not up to date"
        const val ERROR = "ERR_PNPM_OUTDATED_LOCKFILE"

        /** What stands in the session for the job that the agent gets. */
        const val JOB = "Fix the setup"

        /** How our card tells it. */
        const val OUR_CARD = "pnpm install, exit 1"
        const val ASKED = "Which loader should a working row show?"
        const val WAITING = "Then try the easing"
        const val TURNS = 300

        /** Together too much for the clipboard. */
        const val LONG_PAGES = 40
        const val LONG_PAGE = 10_000

        /** In pixels, more than a list is long. */
        const val FAR = 1_000_000f

        /** In milliseconds, longer than any notice stays. */
        const val A_NOTICE = 7_000L
    }
}
