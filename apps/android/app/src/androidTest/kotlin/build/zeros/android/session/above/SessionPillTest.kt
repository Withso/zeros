package build.zeros.android.session.above

import androidx.activity.ComponentActivity
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleContent
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SamplePull
import build.zeros.android.cloud.SampleScenes
import build.zeros.android.cloud.SampleSetup
import build.zeros.android.cloud.SampleTask
import build.zeros.android.pressBack
import build.zeros.android.session.composer.FakePhotoWindow
import build.zeros.android.session.composer.OnScreen
import build.zeros.composer.intake.hasPhotoPanel
import build.zeros.core.live.LiveState
import build.zeros.session.LocalSessionPhotoWindow
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.time.Duration

@RunWith(AndroidJUnit4::class)
class SessionPillTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)
    private val running = app.cloud.running
    private val pull = app.cloud.github.of(running)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private fun text(words: String) = compose.onNodeWithText(words)

    private fun open() {
        app.start()
        app.waitUntil { text(running.name).isDisplayed() }
        text(running.name).performClick()
        app.waitUntil { text("zeros · Working rows").isDisplayed() }
    }

    @Test
    fun activeReviewOpensWorkspaceStatusAndReturns() {
        open()
        val label = "#412 Checks running"
        app.waitUntil { text(label).isDisplayed() }
        save("pill-running")
        text(label).performClick()
        app.waitUntil { text("Workspace status").isDisplayed() }
        compose.pressBack()
        app.waitUntil { text(label).isDisplayed() }
    }

    private val chat = running.chats.first()

    private fun shot(vararg names: String) {
        compose.mainClock.advanceTimeBy(600)
        compose.waitForIdle()
        val root = compose.onAllNodes(isRoot())[0]
        val picture = root.captureToImage().asAndroidBitmap()
        for (name in names) Screenshots.save(picture, name)
    }

    private fun save(name: String) {
        val scale = app.fontScale
        shot(name)
        compose.runOnIdle { app.fontScale = 2f }
        shot("$name-large")
        compose.runOnIdle { app.fontScale = scale }
        compose.waitForIdle()
    }

    private fun expect(
        label: String,
        name: String,
    ) {
        app.waitUntil { text(label).isDisplayed() }
        save(name)
    }

    private fun review(
        label: String,
        name: String,
    ) {
        app.cloud.github.open(running, pull)
        open()
        expect("#412 $label", name)
    }

    @Test
    fun markingReadyAndReturningOfflineNeverBringsBackTheDraft() {
        pull.draft = true
        pull.becomeReady()
        app.cloud.git.commit(running)
        app.cloud.github.open(running, pull)
        open()
        app.waitUntil { text("#412 Draft").isDisplayed() }
        text("#412 Draft").performClick()
        app.waitUntil { text("Workspace status").isDisplayed() }
        compose.onNodeWithContentDescription("Show more").performSemanticsAction(SemanticsActions.Expand)
        text("Ready for review").performClick()
        app.waitUntil { !pull.draft }
        compose.runOnIdle { app.cloud.isOnline = false }
        compose.pressBack()
        app.waitUntil { !text("Workspace status").isDisplayed() }
        text("#412 Draft").assertDoesNotExist()
        text("#412 Ready to merge").assertIsDisplayed()
    }

    @Test
    fun draft() {
        pull.draft = true
        review("Draft", "session-161")
    }

    @Test
    fun conflicts() {
        pull.hasConflicts = true
        pull.failOnSimulator()
        review("Merge conflicts", "pill-conflicts")
    }

    @Test
    fun failedChecks() {
        pull.failOnSimulator()
        review("Checks failed", "pill-failed")
    }

    @Test
    fun ready() {
        pull.becomeReady()
        app.cloud.git.commit(running)
        review("Ready to merge", "pill-ready")
    }

    @Test
    fun closed() {
        pull.closed = true
        review("Closed", "pill-closed")
    }

    @Test
    fun merged() {
        pull.merge()
        app.cloud.git.commit(running)
        review("Merged", "session-162")
    }

    @Test
    fun mergedWithUnpublishedFiles() {
        app.cloud.operations["git.log"] = { _, _ ->
            buildJsonObject {
                putJsonArray("commits") {
                    addJsonObject {
                        put("sha", pull.head)
                        putJsonArray("parents") {}
                    }
                }
            }
        }
        pull.merge()
        app.cloud.github.open(running, pull)
        open()
        app.waitUntil { text("+15").isDisplayed() }
        text("#412 Merged").assertIsDisplayed()
        expect("−6", "pill-after-merge")
    }

    private fun details(
        state: String,
        fields: JsonObject = JsonObject(emptyMap()),
        waiting: Boolean = false,
    ) {
        if (!waiting) pull.becomeReady()
        val route = "POST /v1/cloud-v2/workspaces/{id}/github"
        val github = app.cloud.routes.getValue(route)
        app.cloud.routes[route] = { request ->
            val answer = github(request)
            val result = answer.getValue("result").jsonObject
            val updated =
                when (
                    request.body
                        .getValue("op")
                        .jsonPrimitive.content
                ) {
                    "gh.prGet" -> {
                        JsonObject(
                            result +
                                buildJsonObject {
                                    put("mergeableState", state)
                                    put("isMergeable", if (state == "unknown") JsonNull else JsonPrimitive(false))
                                } + fields,
                        )
                    }

                    "gh.prChecks" if waiting -> {
                        JsonObject(
                            result +
                                buildJsonObject {
                                    putJsonArray("checks") {
                                        for (check in result.getValue("checks").jsonArray) {
                                            val entry = check.jsonObject
                                            add(
                                                if (entry["conclusion"] ==
                                                    JsonNull
                                                ) {
                                                    JsonObject(entry + ("status" to JsonPrimitive("waiting")))
                                                } else {
                                                    entry
                                                },
                                            )
                                        }
                                    }
                                },
                        )
                    }

                    else -> {
                        result
                    }
                }
            JsonObject(answer + ("result" to updated))
        }
    }

    @Test
    fun blocked() {
        details("blocked")
        review("Blocked", "pill-blocked")
    }

    @Test
    fun undecided() {
        details("unknown")
        review("Open", "pill-open")
    }

    @Test
    fun approval() {
        details("blocked", waiting = true)
        review("Checks need approval", "pill-approval")
    }

    @Test
    fun behind() {
        details("behind")
        review("Behind main", "pill-behind")
    }

    @Test
    fun longBranch() {
        pull.baseBranch = "release/" + "next-".repeat(25)
        details("behind")
        review("Behind ${pull.baseBranch}", "pill-long-branch")
    }

    @Test
    fun cannotMerge() {
        details("unstable")
        review("Can’t be merged yet", "pill-unstable")
    }

    @Test
    fun automaticMerge() {
        details("blocked", buildJsonObject { put("autoMerge", buildJsonObject { put("method", "squash") }) })
        review("Auto-merge on", "pill-automatic")
    }

    @Test
    fun automaticMergeWithFailedChecksKeepsItsNameAndDropsCounts() {
        details("blocked", buildJsonObject { put("autoMerge", buildJsonObject { put("method", "squash") }) })
        pull.failOnSimulator()
        review("Auto-merge on", "pill-automatic-failed")
        text("+149").assertDoesNotExist()
    }

    @Test
    fun inQueue() {
        details("blocked", buildJsonObject { put("mergeQueue", buildJsonObject { put("position", 2) }) })
        review("In merge queue", "pill-merge-queue")
    }

    private fun waitingForReview() {
        details("blocked", buildJsonObject { put("reviewDecision", "review_required") })
    }

    @Test
    fun newActivityWhileReading() = reading("")

    @Test
    fun largeTextDropsCountsBeforeStatusWords() {
        app.fontScale = 2f
        reading("-large")
    }

    private fun reading(suffix: String) {
        waitingForReview()
        app.cloud.say(chat, *SampleScenes.history(turns = 25))
        open()
        val label = text("#412 Waiting for review")
        app.waitUntil { label.isDisplayed() }
        shot("pill-review$suffix")
        compose.onNode(hasScrollToIndexAction()).performScrollToIndex(6)
        val button = compose.onNodeWithContentDescription("Go to the newest message")
        button.assertIsDisplayed()
        label.assertIsDisplayed()
        val review = label.getUnclippedBoundsInRoot()
        val target = button.getUnclippedBoundsInRoot()
        assertTrue(review.right <= target.left)
        assertTrue(review.bottom - review.top >= 47.8.dp && target.bottom - target.top >= 47.8.dp)
        if (suffix.isNotEmpty()) text("+149").assertDoesNotExist()
        shot("pill-reading$suffix")
        app.cloud.say(chat, SampleMessages.person("Check the result"), SampleMessages.agent("Done."))
        val arrow = compose.onNodeWithContentDescription("New activity")
        app.waitUntil { arrow.isDisplayed() }
        text("New activity").assertDoesNotExist()
        shot("pill-news$suffix")
        arrow.performClick()
        app.waitUntil { text("Done.").isDisplayed() }
        arrow.assertDoesNotExist()
    }

    @Test
    fun urgentRepositoryTakesPriorityAndLeaves() {
        val other = SamplePull(413, running, "Tools review", repository = "example/tools")
        other.start("Build")
        other.fail("Build", Duration.ofSeconds(72))
        app.cloud.github.open(running, other)
        open()
        expect("#413 Checks failed", "pill-several")
        text("#413 Checks failed").performClick()
        app.waitUntil { text("Workspace status").isDisplayed() }
        compose.pressBack()
        app.waitUntil { text("#413 Checks failed").isDisplayed() }
        compose.runOnIdle {
            running.fields.remove("repositories")
            app.cloud.change(running)
        }
        app.waitUntil { text("#412 Checks running").isDisplayed() }
        text("#413 Checks failed").assertDoesNotExist()
    }

    private fun files(
        count: Int,
        added: Int,
        removed: Int,
        binary: Boolean = false,
    ) {
        app.cloud.github.remove(running)
        app.cloud.git.commit(running)
        app.cloud.operations["git.diff"] = { _, _ ->
            buildJsonObject {
                putJsonArray("hunks") {}
                put("summary", true)
                putJsonArray("files") {
                    repeat(count) { index ->
                        addJsonObject {
                            put("path", "src/file-$index")
                            put("status", "modified")
                            put("binary", binary)
                            put("additions", if (index == 0) added else 0)
                            put("deletions", if (index == 0) removed else 0)
                        }
                    }
                }
            }
        }
    }

    @Test
    fun theArrowDoesNotMoveAShortFileCount() = shortCountWhileReading("")

    @Test
    fun theArrowLeavesRoomForLargeFileCounts() {
        app.fontScale = 2f
        shortCountWhileReading("-large")
    }

    private fun shortCountWhileReading(suffix: String) {
        files(4, 149, 105)
        app.cloud.say(chat, *SampleScenes.history(turns = 25))
        open()
        val label = text("4 files")
        app.waitUntil { label.isDisplayed() }
        val before = label.getUnclippedBoundsInRoot()
        compose.onNode(hasScrollToIndexAction()).performScrollToIndex(6)
        val arrow = compose.onNodeWithContentDescription("Go to the newest message")
        arrow.assertIsDisplayed()
        val after = label.getUnclippedBoundsInRoot()
        assertTrue(after.right <= arrow.getUnclippedBoundsInRoot().left)
        if (suffix.isEmpty()) assertTrue(before.left == after.left)
        shot("session-160$suffix")
        app.cloud.status(chat, LiveState.Working)
        app.cloud.say(chat, SampleMessages.person("Check this too", turn = "running"))
        app.waitUntil { compose.onNodeWithContentDescription("New activity").isDisplayed() }
        label.assertDoesNotExist()
        shot("clutter-008$suffix")
    }

    @Test
    fun onlyDragsInTheGapsAroundThePillScrollTheChat() {
        files(4, 149, 105)
        app.cloud.say(
            chat,
            *SampleScenes.history(20),
            SampleMessages.person("Where is the guide?"),
            SampleMessages.agent("See [the rules](${SampleContent.RULES}).\n\nThe last section explains the menu."),
        )
        open()
        val pill = text("4 files")
        val link = compose.onNodeWithText("See the rules.", useUnmergedTree = true)
        app.waitUntil { pill.isDisplayed() && link.isDisplayed() }
        val screen = compose.onAllNodes(isRoot())[0]
        val target = pill.fetchSemanticsNode().boundsInRoot
        val field = compose.onNode(hasSetTextAction()).fetchSemanticsNode().boundsInRoot
        val dp = compose.density.density

        fun line() =
            link
                .fetchSemanticsNode()
                .boundsInRoot.center.y

        val x = link.fetchSemanticsNode().boundsInRoot.left + 50 * dp
        val beside = Offset(x, target.center.y)
        assertTrue(x < target.left)
        val distance = line() - beside.y
        compose.onNode(hasScrollToIndexAction()).performSemanticsAction(SemanticsActions.ScrollBy) { scroll ->
            check(scroll(0f, distance))
        }
        assertEquals(beside.y, line(), 1f)
        val scrolls = compose.onAllNodes(hasScrollAction(), useUnmergedTree = true).fetchSemanticsNodes()
        assertEquals(1, scrolls.count { it.boundsInRoot.contains(beside) })
        shot("link-beside-pill")
        screen.performTouchInput { click(beside) }
        text("menu-rules.md").assertDoesNotExist()
        screen.performTouchInput { longClick(beside) }
        text("Select text").assertDoesNotExist()
        for (start in listOf(target.center, field.center)) {
            screen.performTouchInput { swipe(start, start - Offset(0f, 64 * dp)) }
            assertEquals(beside.y, line(), 1f)
        }

        screen.performTouchInput {
            down(beside)
            repeat(4) { moveBy(Offset(0f, -12 * dp)) }
        }
        val dragged = line()
        assertTrue("The link should move up with the finger", dragged < beside.y - 24 * dp)
        screen.performTouchInput { up() }
        val released = line()
        assertTrue("The list should fling after release", released < dragged)
        screen.performTouchInput { click(Offset(x, released)) }
        app.waitUntil { text("menu-rules.md").isDisplayed() }
        compose.pressBack()
        app.waitUntil { pill.isDisplayed() }
        val before = line()
        screen.performTouchInput {
            down(Offset(target.center.x, target.bottom + 2 * dp))
            repeat(4) { moveBy(Offset(0f, 12 * dp)) }
        }
        assertTrue("The gap below the pill should scroll down", line() > before + 24 * dp)
        screen.performTouchInput { up() }
    }

    @Test
    fun aDragOnAnEmptySuggestionCardLeavesTheChatInPlace() {
        app.cloud.say(chat, *SampleScenes.history(20))
        open()
        val field = compose.onNode(hasSetTextAction())
        app.waitUntil { field.isDisplayed() && text("answer 19").isDisplayed() }
        field.performClick().performTextInput("/nothing")
        app.keyboard = 281.dp
        val empty = text("No commands match")
        app.waitUntil { empty.isDisplayed() }
        shot("empty-suggestion-card")
        val screen = compose.onAllNodes(isRoot())[0]
        val row = empty.fetchSemanticsNode().boundsInRoot.center

        fun top() = text("question 19").fetchSemanticsNode().boundsInRoot.top

        fun drag(start: Offset) {
            screen.performTouchInput {
                down(start)
                repeat(4) { moveBy(Offset(0f, 12.dp.toPx())) }
            }
        }

        val before = top()
        drag(row)
        assertEquals(before, top(), 1f)
        screen.performTouchInput { up() }
        drag(Offset(4 * compose.density.density, row.y))
        assertTrue(top() > before + 24 * compose.density.density)
        screen.performTouchInput { up() }
    }

    @Test
    fun unpublishedFilesAndDraftSurviveTheKeyboard() {
        files(4, 149, 105)
        open()
        expect("4 files", "session-159")
        text("+149").assertIsDisplayed()
        text("−105").assertIsDisplayed()
        text("4 files").performClick()
        app.waitUntil { text("Workspace status").isDisplayed() }
        compose.pressBack()
        app.waitUntil { text("4 files").isDisplayed() }
        val field = compose.onNode(hasSetTextAction())
        field.performClick().performTextInput("Keep this draft")
        app.keyboard = 281.dp
        text("4 files").assertDoesNotExist()
        save("session-164")
        app.keyboard = 0.dp
        app.closeKeyboard()
        app.waitUntil { text("4 files").isDisplayed() }
        field.assertTextContains("Keep this draft")
    }

    @Test
    fun aKnownComparisonSurvivesSleepAndOfflineReading() {
        files(3, 54, 7)
        running.fields["wakesOnUseUntil"] = JsonNull
        open()
        app.waitUntil { text("+54").isDisplayed() }
        compose.runOnIdle { app.cloud.sleep(running) }
        app.waitUntil { text("Wake workspace").isDisplayed() }
        text("3 files").assertIsDisplayed()
        text("+54").assertIsDisplayed()
        shot("pill-files-asleep")
        compose.runOnIdle { app.cloud.isOnline = false }
        compose.mainClock.advanceTimeBy(3000)
        text("3 files").assertIsDisplayed()
        text("−7").assertIsDisplayed()
        shot("pill-files-offline")
        assertTrue(app.cloud.requests.none { it.path.endsWith("/start") })
    }

    @Test
    fun singleFile() {
        files(1, 6, 2)
        open()
        expect("1 file", "pill-single")
    }

    @Test
    fun onlyAdditions() {
        files(3, 240, 0)
        open()
        expect("+240", "pill-additions")
        text("−0").assertDoesNotExist()
    }

    @Test
    fun largeCounts() {
        files(128, 12400, 3180)
        open()
        expect("+12.4k", "pill-large-counts")
        text("−3,180").assertIsDisplayed()
    }

    @Test
    fun unknownCounts() {
        files(10, 0, 0, binary = true)
        open()
        expect("10 files", "pill-unknown")
        text("+0").assertDoesNotExist()
        text("−0").assertDoesNotExist()
    }

    @Test
    fun photosLeaveTheQueuedListInReach() = openQueueWithPhotos(false)

    @Test
    fun photosLeaveTheSetupFailureCountInReach() = openQueueWithPhotos(true)

    private fun openQueueWithPhotos(failed: Boolean) {
        assumeTrue(hasPhotoPanel)
        val photos = FakePhotoWindow(compose.activity)
        val label = if (failed) "1 message waits" else "1 queued"
        if (failed) {
            app.cloud.setup.begin(running)
            app.cloud.setup.end(running, SampleSetup.State.Failed, exitCode = 1)
        }
        app.cloud.status(chat, LiveState.Working)
        app.start(
            locals =
                arrayOf(
                    LocalContext provides OnScreen(compose.activity),
                    LocalSessionPhotoWindow provides photos,
                ),
        )
        app.waitUntil { text(running.name).isDisplayed() }
        text(running.name).performClick()
        val field = compose.onNode(hasSetTextAction())
        app.waitUntil { field.isDisplayed() }

        field.performClick().performTextInput("Review these files")
        compose.onNodeWithContentDescription("Send").performClick()
        app.waitUntil { text(label).isDisplayed() }
        field.performClick().performTextInput("Draft to keep")
        compose.onNodeWithContentDescription("Add photos or files").performClick()
        text("Photos").performClick()
        app.waitUntil { photos.isOpen }
        if (!failed) {
            val tap = text("1 queued").fetchSemanticsNode().boundsInRoot.center
            compose.onNodeWithContentDescription("Search").performClick()
            app.waitUntil { photos.isWhole }
            shot("pill-photos-expanded")
            compose.onAllNodes(isRoot())[0].performTouchInput { click(tap) }
            text("Review these files").assertDoesNotExist()
            compose.pressBack()
            app.waitUntil { photos.isOpen && !photos.isWhole }
            field.assertTextContains("Draft to keep")
        }
        if (failed) text(label).performScrollTo()
        text(label).assertIsDisplayed().performClick()
        compose.mainClock.advanceTimeBy(600)
        text("Review these files").assertIsDisplayed()
        assertTrue(photos.isOpen && !photos.isWhole)
        field.assertIsDisplayed().assertTextContains("Draft to keep")
        shot(if (failed) "pill-waiting-with-photos" else "pill-queued-with-photos")
        text("1 queued message").performClick()
        app.waitUntil { text(label).isDisplayed() }
        field.assertTextContains("Draft to keep")
    }

    @Test
    fun setupOpensItsOutput() {
        app.cloud.status(chat, LiveState.Working)
        app.cloud.setup.begin(running)
        app.cloud.setup.print(running, "Preparing tools")
        open()
        expect("Setup", "above-006")
        text("Setup").performClick()
        app.waitUntil { text("Preparing tools").isDisplayed() }
    }

    @Test
    fun workingAndBackgroundTasks() {
        open()
        app.waitUntil { text("#412 Checks running").isDisplayed() }
        compose.runOnIdle { app.cloud.status(chat, LiveState.Working) }
        app.waitUntil { !text("#412 Checks running").isDisplayed() }
        save("session-163")
        app.cloud.background(chat, listOf(SampleTask("first", "build", ""), SampleTask("next", "verify", "")))
        expect("2 tasks", "above-005")
        text("#412 Checks running").assertDoesNotExist()
    }

    @Test
    fun sleepingDoesNotStartTheComputer() {
        pull.draft = true
        app.cloud.github.open(running, pull)
        running.fields["wakesOnUseUntil"] = JsonNull
        app.cloud.sleep(running)
        app.start()
        app.waitUntil { text(running.name).isDisplayed() }
        text(running.name).performClick()
        app.waitUntil { text("Wake workspace").isDisplayed() }
        val wake = text("Wake workspace").getUnclippedBoundsInRoot()
        assertTrue(wake.bottom - wake.top >= 47.8.dp)
        expect("#412 Draft", "above-008")
        text("#412 Draft").performClick()
        app.waitUntil { text("Workspace status").isDisplayed() }
        assertTrue(app.cloud.requests.none { it.path.endsWith("/start") })
    }

    private fun helpers() {
        app.cloud.say(
            chat,
            SampleMessages.person("Check the screen", turn = "completed"),
            SampleMessages.helping("Spacing", "Measure the margins"),
            SampleMessages.helping("Contrast", "Read the labels"),
            SampleMessages.agent("The checks are running."),
        )
    }

    @Test
    fun helpersAndFiles() = helpersAndFiles("")

    @Test
    fun helpersAndFilesAtLargeType() {
        app.fontScale = 2f
        helpersAndFiles("-large")
    }

    private fun helpersAndFiles(suffix: String) {
        files(4, 149, 105)
        helpers()
        open()
        app.waitUntil { text("4 files").isDisplayed() }
        text("2 agents").assertIsDisplayed()
        if (suffix.isNotEmpty()) text("+149").assertDoesNotExist()
        shot("session-165$suffix", "above-001$suffix")
        text("2 agents").performClick()
        app.waitUntil { text("2 background agents").isDisplayed() }
        shot("above-009$suffix")
        text("4 files").assertDoesNotExist()
        text("2 background agents").performClick()
        app.waitUntil { text("4 files").isDisplayed() }
    }

    @Test
    fun helpersAndReview() {
        helpers()
        waitingForReview()
        open()
        app.waitUntil { text("2 agents").isDisplayed() }
        expect("#412 Waiting for review", "above-003")
        text("+149").assertDoesNotExist()
    }

    @Test
    fun helpersAndDraft() = draftWhileReading("")

    @Test
    fun helpersAndDraftAtLargeType() {
        app.fontScale = 2f
        draftWhileReading("-large")
    }

    private fun draftWhileReading(suffix: String) {
        helpers()
        pull.draft = true
        app.cloud.say(chat, *SampleScenes.history(turns = 15))
        app.cloud.github.open(running, pull)
        open()
        app.waitUntil { text("2 agents").isDisplayed() }
        text("#412 Draft").assertIsDisplayed()
        shot("above-002$suffix")
        compose.onNode(hasScrollToIndexAction()).performScrollToIndex(1)
        compose.onNodeWithContentDescription("Go to the newest message").assertIsDisplayed()
        text("#412 Draft").assertIsDisplayed()
        text("+149").assertDoesNotExist()
        shot("above-004$suffix")
    }
}
