package build.zeros.android.session.workspace

import android.app.Activity
import android.app.Instrumentation.ActivityResult
import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performFirstLinkClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.runner.intent.IntentStubberRegistry
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleChange
import build.zeros.android.cloud.SampleChanges
import build.zeros.android.cloud.SampleChat
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SamplePull
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.SampleRequest
import build.zeros.android.cloud.SampleScenes
import build.zeros.android.cloud.SampleWorkspace
import build.zeros.android.cloud.text
import build.zeros.android.pressBack
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.time.Instant

private const val HEADING = "Workspace status"
private const val QUESTION = "Merge #412 into main?"
private const val FIX = "Fix checks"
private const val BUSY = "You can do this when the agent is done."
private const val TURN = "Edited 5 files"
private const val LINE = "Pull request #412 merged"
private const val BEHAVIOR = "GET /v1/cloud-v2/organizations/{id}/repository-behavior"
private const val GITHUB = "POST /v1/cloud-v2/workspaces/{id}/github"
private const val NOT_GIVEN = "Couldn’t give it to the agent"

/** In milliseconds, longer than any notice stays. */
private const val A_NOTICE = 7_000L

/** Instructions that no message has room for. */
private val TOO_LONG = "Keep it short. ".repeat(20_000)
private const val CONFLICT = 409
private const val BAD_GATEWAY = 502
private const val CHANGED = "Not merged, because something changed since you looked. Check it, then merge again."
private const val REFUSED = "GitHub didn’t allow this merge. Its checks, reviews, or branch rules can be the reason."

/** What a person does with the pull request of a workspace, from Home and back, in the whole app on a server in memory. */
@RunWith(AndroidJUnit4::class)
class PullsAppTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val running = app.cloud.running
    private val github = app.cloud.github
    private val pull = github.of(running)
    private val sent get() = app.cloud.prompts.sent

    // The way of a person.

    private fun open(
        workspace: SampleWorkspace = running,
        place: String = "zeros · ${workspace.chats.first().title}",
    ) {
        app.start()
        waitForHome()
        tap(workspace.name)
        waitForSession(place)
    }

    private fun show(chat: SampleChat) {
        text("zeros · Working rows").performClick()
        waitFor("All chats")
        tap(chat.title)
        waitForSession("zeros · ${chat.title}")
    }

    private fun waitForHome() = app.waitUntil { app.cloud.workspaces.all { isThere(it.name) } }

    /** All of the bar's title is one element for a screen reader. */
    private fun waitForSession(place: String = "zeros · Working rows") =
        app.waitUntil { compose.onNodeWithText(place).isDisplayed() }

    private fun openDetails() {
        button("More").performClick()
        waitFor("Workspace details")
        tap("Workspace details")
    }

    private fun openPage(row: String = "#412 · Open") {
        openDetails()
        waitFor(row)
        tap(row)
        waitWithout(row)
        waitFor(HEADING)
        button("Show more").performSemanticsAction(SemanticsActions.Expand)
    }

    /** The page reads the checks again by itself while one of them runs, and at last everything. */
    private fun letTimePass(seconds: Long = 13) = compose.mainClock.advanceTimeBy(seconds * 1_000)

    /** All checks pass, and nothing lies in the workspace any more that isn't in the pull request. */
    private fun becomeReady() {
        pull.becomeReady()
        app.cloud.git.commit(running)
    }

    private fun merge() {
        tap("Merge")
        waitFor(QUESTION)
        confirm()
    }

    private fun confirm() = compose.onNode(hasText("Merge") and hasAnyAncestor(isDialog())).performClick()

    private fun text(text: String): SemanticsNodeInteraction = compose.onNodeWithText(text)

    private fun button(name: String): SemanticsNodeInteraction = compose.onNodeWithContentDescription(name)

    private fun isThere(what: SemanticsMatcher) = compose.onAllNodes(what).fetchSemanticsNodes().isNotEmpty()

    private fun isThere(text: String) = isThere(hasText(text))

    private fun waitForPart(text: String) = app.waitUntil { isThere(hasText(text, substring = true)) }

    private fun top(text: String) = text(text).fetchSemanticsNode().boundsInRoot.top

    private fun waitFor(text: String) = app.waitUntil { isThere(text) }

    private fun waitWithout(text: String) = app.waitUntil { !isThere(text) }

    private fun tap(text: String) {
        text(text).performClick()
    }

    private fun isAbout(
        request: SampleRequest,
        operation: String,
    ) = request.path.endsWith("/github") && request.body.text("op") == operation

    private fun count(operation: String) = app.cloud.requests.count { isAbout(it, operation) }

    private fun save(name: String) {
        compose.waitForIdle()
        val picture = compose.onAllNodes(isRoot())[0].captureToImage().asAndroidBitmap()
        Screenshots.save(picture, "app-pulls-$name")
    }

    @Test
    fun joinedBackToChatChecksForAnExternalMerge() {
        open()
        waitFor(TURN)
        button("More").performClick()
        waitFor("Changes, 5")
        tap("Changes, 5")
        waitFor("ActivityLead.swift")
        pull.merge()
        compose.pressBack()
        waitForSession()
        waitFor(LINE)
        compose.mainClock.advanceTimeBy(5_000)
        text(LINE).assertIsDisplayed()
        text(TURN).assertIsDisplayed()
    }

    @Test
    fun changesFromASecondReviewUseThatRepositoryAndTarget() {
        val other = "example/tools"
        val second = SamplePull(413, running, "Tools review", changedFiles = 5, repository = other)
        second.baseBranch = "release"
        github.open(running, second)
        val diff = app.cloud.operations.getValue("git.diff")
        var request: JsonObject? = null
        app.cloud.operations["git.diff"] = { workspace, parameters ->
            request = parameters
            diff(workspace, parameters)
        }
        val restoration = StateRestorationTester(compose)
        app.start(restoration)
        waitForHome()
        tap(running.name)
        waitForSession()
        openPage("#413 · Open")
        waitFor("#413")
        tap("Files changed")
        waitFor("ActivityLead.swift")
        assertEquals(other, request?.text("repository"))
        assertEquals("release", request?.text("base"))
        text("This turn").assertDoesNotExist()
        save("session-109-second")
        request = null
        app.restorePhone(restoration)
        waitFor("ActivityLead.swift")
        assertEquals(other, request?.text("repository"))
        text("This turn").assertDoesNotExist()
        assertEquals("release", request?.text("base"))
        tap("ActivityLead.swift")
        waitForPart("easing: .desktop,")
        compose.pressBack()
        waitFor("ActivityLead.swift")
        button("More").performClick()
        tap("Not saved yet")
        waitFor("2 files · +15 −6")
        text("This turn").assertDoesNotExist()
        request = null
        button("More").performClick()
        tap("Whole branch")
        waitFor("ActivityLead.swift")
        app.waitUntil { request != null }
        assertEquals(other, request?.text("repository"))
        assertEquals("release", request?.text("base"))
        compose.pressBack()
        waitFor("#413")
        compose.pressBack()
        waitForSession()
        button("More").performClick()
        waitFor("Changes, 5")
        assertEquals(running.repository, request?.text("repository"))
        assertEquals("main", request?.text("base"))
    }

    @Test
    fun chatReviewDoesNotFollowAReplacedNumber() {
        val url = "https://github.com/${running.repository}/pull/412"
        val pages = mutableListOf<String?>()
        IntentStubberRegistry.load {
            if (it.action != Intent.ACTION_VIEW) return@load null
            pages += it.dataString
            ActivityResult(Activity.RESULT_CANCELED, null)
        }
        try {
            app.cloud.say(running.chats.first(), SampleMessages.person(url))
            open()
            waitFor(url)
            github.open(running, SamplePull(413, running, "Replacement"))
            text(url).performFirstLinkClick()
            app.waitUntil { pages.isNotEmpty() || isThere("Replacement") }
            assertEquals(listOf(url), pages)
            text("Replacement").assertDoesNotExist()
        } finally {
            IntentStubberRegistry.reset()
        }
    }

    @Test
    fun chatReviewDiscoversANewNumberOnce() {
        allowPullRequest()
        val url = "https://github.com/${running.repository}/pull/412"
        app.cloud.say(running.chats.first(), SampleMessages.person(url))
        open()
        waitFor(url)
        text(url).performFirstLinkClick()
        letTimePass()
        compose.waitForIdle()
        assertEquals(1, count("gh.prSync"))
        waitFor(HEADING)
    }

    @Test
    fun chatReviewChecksTheWorkAfterVerificationEvenAfterBack() {
        allowPullRequest()
        mergeOnTheMac()
        val access = hold(GITHUB) { isAbout(it, "gh.repoAccess") }
        open()
        waitFor(LINE)
        openChanges()
        tap("Create PR")
        app.waitUntil { count("gh.repoAccess") == 1 }
        compose.pressBack()
        waitForSession()
        compose.runOnIdle {
            app.cloud.git.commit(running)
            access.complete(Unit)
        }
        letTimePass()
        compose.waitForIdle()
        assertTrue(sent.isEmpty())
        button("More").performClick()
        tap("Changes, 5")
        waitFor("ActivityLead.swift")
        text("Create PR").assertDoesNotExist()
    }

    @Test
    fun chatReviewRecoversTheMergeHeadFromChanges() {
        allowPullRequest()
        mergeOnTheMac()
        app.cloud.git.commit(running)
        val answer = app.cloud.routes.getValue(GITHUB)
        app.cloud.routes[GITHUB] = { request ->
            if (isAbout(request, "gh.prGet") && count("gh.prGet") == 1) {
                throw SampleRefusal(BAD_GATEWAY, "github_unavailable")
            }
            answer(request)
        }
        app.cloud.operations["git.log"] = { _, _ ->
            buildJsonObject {
                putJsonArray("commits") {
                    addJsonObject {
                        put("sha", "child")
                        putJsonArray("parents") { add(JsonPrimitive(pull.head)) }
                    }
                }
            }
        }
        open()
        app.waitUntil { count("gh.prGet") > 0 }
        button("More").performClick()
        waitFor("Changes, 5")
        tap("Changes, 5")
        waitFor("ActivityLead.swift")
        letTimePass()
        compose.waitForIdle()
        assertTrue(count("gh.prGet") >= 2)
        waitFor("Create PR")
    }

    @Test
    fun chatReviewOptionalFailureIsNamedInItsSheet() {
        pull.optional = setOf(SamplePull.SIMULATOR)
        pull.failOnSimulator()
        open()
        openPage()
        waitFor("3/5")
        tap("Checks")
        text("Optional").assertIsDisplayed()
        compose
            .onNode(
                hasText(SamplePull.SIMULATOR) and hasStateDescription("Optional · failed after 3m 12s"),
            ).performClick()
        waitFor("Error: Process completed with exit code 1.")
        text("Optional · 2 of 51 tests failed.").assertIsDisplayed()
    }

    @Test
    fun chatReviewTruncatedConflictsDoNotInventAnExactCount() {
        pull.hasConflicts = true
        app.cloud.operations["git.mergePreview"] = { _, _ ->
            buildJsonObject {
                put("state", "conflicts")
                put("headSha", pull.head)
                put("baseSha", pull.base)
                put("truncated", true)
                putJsonArray("files") { repeat(100) { add(JsonPrimitive("ios/File$it.swift")) } }
            }
        }
        open()
        openPage()
        waitFor("Conflicts with main")
        letTimePass()
        text("File0.swift and more files were changed on both sides.").assertIsDisplayed()
    }

    @Test
    fun chatReviewKeepsMergeWhileOnlyAnOptionalCheckRuns() {
        becomeReady()
        pull.optional = setOf(SamplePull.SIMULATOR)
        pull.start(SamplePull.SIMULATOR)
        open()
        openPage()
        waitFor("4/5")
        text("Merge").assertIsEnabled()
        save("session-113-running")
        merge()
        waitForSession()
        assertEquals("squash", pull.mergedBy)
    }

    @Test
    fun chatReviewKeepsMergeBesideAnOptionalFailure() {
        becomeReady()
        pull.optional = setOf(SamplePull.SIMULATOR)
        pull.failOnSimulator()
        open()
        openPage()
        waitFor("4/5")
        text("Merge").assertIsEnabled()
        text("Ready to merge").assertIsDisplayed()
        tap("Checks")
        compose.onNode(hasStateDescription("Optional · failed after 3m 12s")).assertIsDisplayed()
        compose.pressBack()
        save("session-113-optional")
        merge()
        waitForSession()
        assertEquals("squash", pull.mergedBy)
    }

    @Test
    fun chatReviewNamesConflictsFromTheExactRevision() {
        pull.failOnSimulator()
        pull.pass(SamplePull.ANDROID, java.time.Duration.ofSeconds(242))
        pull.hasConflicts = true
        app.cloud.operations["git.mergePreview"] = { _, params ->
            assertEquals(pull.head, params.text("headSha"))
            assertEquals(pull.base, params.text("baseSha"))
            buildJsonObject {
                put("state", "conflicts")
                put("headSha", pull.head)
                put("baseSha", pull.base)
                put("truncated", false)
                putJsonArray("files") { add(JsonPrimitive("ios/ActivityLead.swift")) }
            }
        }
        open()
        openPage()
        waitFor("Conflicts with main")
        letTimePass()
        text("ActivityLead.swift was changed on both sides.").assertIsDisplayed()
        save("session-113")
    }

    @Test
    fun chatReviewOpensFromEitherSpeaker() {
        val url = "https://github.com/${running.repository}/pull/412"
        app.cloud.say(
            running.chats.first(),
            SampleMessages.person("Review $url"),
            SampleMessages.agent("See [the change]($url)."),
        )
        open()
        waitFor("See the change.")
        save("session-015")
        for (line in listOf("Review $url", "See the change.")) {
            text(line).performFirstLinkClick()
            waitFor(HEADING)
            compose.pressBack()
            waitForSession()
        }
    }

    @Test
    fun chatReviewLeavesOtherLinksInTheBrowser() {
        val url = "https://github.com/another/project/pull/412"
        val elsewhere = "https://github.com/${running.repository}/pull/413"
        val pages = mutableListOf<String?>()
        IntentStubberRegistry.load {
            if (it.action != Intent.ACTION_VIEW) return@load null
            pages += it.dataString
            ActivityResult(Activity.RESULT_CANCELED, null)
        }
        try {
            app.cloud.say(
                running.chats.first(),
                SampleMessages.person(url),
                SampleMessages.agent("[Elsewhere]($elsewhere)"),
            )
            open()
            waitFor("Elsewhere")
            text(url).performFirstLinkClick()
            text("Elsewhere").performFirstLinkClick()
            assertEquals(listOf(url, elsewhere), pages)
        } finally {
            IntentStubberRegistry.reset()
        }
    }

    @Test
    fun chatReviewOffersAnotherRequestAfterNewWork() {
        allowPullRequest()
        mergeOnTheMac()
        open()
        waitFor(LINE)
        save("session-115")
        button("More").performClick()
        waitFor("Changes, 5")
        tap("Changes, 5")
        waitFor("ActivityLead.swift")
        letTimePass()
        text("Create PR").assertIsEnabled()
        app.cloud.git.commit(running)
        letTimePass()
        waitWithout("Create PR")
    }

    @Test
    fun chatReviewRemembersAnOlderMergeOnAnotherBranch() {
        pull.merge()
        app.cloud.routes["GET /v1/cloud-v2/workspaces/{id}/github/merged-pulls"] = { request ->
            assertTrue("merged-pulls-v1" in request.headers["X-Zeros-Client-Features"].orEmpty())
            buildJsonObject {
                putJsonArray("items") {
                    addJsonObject {
                        put("repository", running.repository)
                        put("number", 411)
                        put("mergedAt", checkNotNull(pull.mergedAt).minusMillis(1).toEpochMilli())
                        put("headSha", pull.head)
                    }
                }
                put("nextBefore", JsonNull)
            }
        }
        open()
        waitFor(TURN)
        val merged = "Pull request #411 merged, $LINE"
        waitFor(merged)
        letTimePass()
        text(merged).assertIsDisplayed()
    }

    // Looking.

    @Test
    fun theDetailsLeadToThePageAndBackLeadsHome() {
        open()
        openPage()
        waitFor("Files changed")
        waitFor("3/5")
        text("Working rows use the run stream").assertIsDisplayed()
        text(HEADING).assertIsDisplayed()
        tap("Activity")
        compose.onNode(hasText("Maya") and hasText("Asked")).assertIsDisplayed()
        compose.pressBack()
        text("Merge").assertDoesNotExist()
        text("zeros · Working rows").assertDoesNotExist()
        save("open")

        tap("Files changed")
        waitFor("ActivityLead.swift")
        text(HEADING).assertDoesNotExist()

        compose.pressBack()
        waitFor(HEADING)
        compose.pressBack()
        waitForSession()
        text(HEADING).assertDoesNotExist()
        compose.pressBack()
        waitForHome()
    }

    @Test
    fun checksThatPassWhileThePageIsOpenMakeItReady() {
        open()
        openPage()
        waitFor("3/5")
        becomeReady()
        letTimePass()
        waitFor("Ready to merge")
        waitFor("5/5")

        text("Merge").assertIsEnabled()
        tap("Activity")
        app.waitUntil { isThere(hasText("Maya") and hasText("Approved")) }
        compose.pressBack()
        save("ready")
    }

    @Test
    fun aFailedCheckShowsWhyAndBackClosesOnlyThat() {
        open()
        openPage()
        waitFor("3/5")
        pull.failOnSimulator()
        letTimePass()
        waitFor("1 check failed")
        text(FIX).assertIsEnabled()

        tap("Checks")
        compose.onNode(hasText(SamplePull.SIMULATOR) and hasStateDescription("failed after 3m 12s")).performClick()
        waitFor("2 of 51 tests failed.")
        waitFor("Error: Process completed with exit code 1.")
        text(HEADING).assertDoesNotExist()
        save("log")
        compose.pressBack()
        waitWithout("Error: Process completed with exit code 1.")
        text(HEADING).assertIsDisplayed()
        compose.pressBack()
        waitForSession()
    }

    @Test
    fun aWorkspaceThatSleepsStillShowsItsPullRequest() {
        becomeReady()
        app.cloud.sleep(running)
        open(place = "zeros · Asleep")
        openPage()
        waitFor("Ready to merge")
        waitFor("5/5")
    }

    @Test
    fun whoMayOnlyLookSeesOnlyWhatTheWorkspaceTells() {
        val workspace = app.cloud.viewOnly
        github.open(workspace, SamplePull(398, workspace, "Shorter words for the first start"))
        open(workspace, place = "zeros")
        openPage(row = "#398 · Open")
        text("Shorter words for the first start").assertIsDisplayed()
        text("Only people who can edit this workspace see its checks and reviews").assertIsDisplayed()
        text("Try again").assertDoesNotExist()
        save("view-only")
        letTimePass(seconds = 70)
        assertFalse(app.cloud.requests.any { it.path.endsWith("/github") })
    }

    @Test
    fun withoutAConnectionToGithubThePageSaysWhereToConnect() {
        github.isConnected = false
        open()
        openPage()
        waitFor("Connect GitHub again in Zeros on your Mac")
        text("Working rows use the run stream").assertIsDisplayed()
        text("Checks").assertDoesNotExist()
        save("no-connection")

        github.isConnected = true
        tap("Try again")
        waitFor("3/5")
        text("Connect GitHub again in Zeros on your Mac").assertDoesNotExist()
    }

    // Merging, which only the server in memory does.

    @Test
    fun aMergeIsAskedForOnceMoreAndLeadsBackToTheSession() {
        becomeReady()
        open()
        openPage()
        waitFor("Merge")
        tap("Merge")
        waitFor(QUESTION)
        val dialog = compose.onNode(isDialog())
        Screenshots.save(dialog.captureToImage().asAndroidBitmap(), "app-pulls-question")
        compose.pressBack(dialog)
        waitWithout(QUESTION)
        text(HEADING).assertIsDisplayed()
        assertEquals(0, count("gh.prMerge"))

        merge()
        waitForSession()
        text(HEADING).assertDoesNotExist()
        assertEquals("squash", pull.mergedBy)

        openDetails()
        waitFor("#412 · Merged")
        tap("#412 · Merged")
        waitFor("Merged")
        text("Merge").assertDoesNotExist()
        save("merged")
        assertEquals(1, count("gh.prMerge"))
    }

    @Test
    fun theArrowMergesInAnotherWay() {
        becomeReady()
        open()
        openPage()
        waitFor("Merge")
        button("More ways to merge").performClick()
        waitFor("Create a merge commit")
        text(HEADING).assertDoesNotExist()
        save("ways")
        compose.pressBack()
        waitWithout("Create a merge commit")
        text(HEADING).assertIsDisplayed()

        button("More ways to merge").performClick()
        waitFor("Rebase and merge")
        tap("Rebase and merge")
        waitFor(QUESTION)
        tap("Rebase and merge")
        waitForSession()
        assertEquals("rebase", pull.mergedBy)
    }

    @Test
    fun aRefusedMergeStaysOnThePageAndCanBeTriedAgain() {
        becomeReady()
        github.isMergeBlocked = true
        open()
        openPage()
        waitFor("Merge")
        merge()
        waitFor(REFUSED)
        text(HEADING).assertIsDisplayed()
        assertNull(pull.mergedBy)
        save("refused")

        // It was about that one try.
        compose.pressBack()
        waitForSession()
        openPage()
        waitFor("Merge")
        text(REFUSED).assertDoesNotExist()

        github.isMergeBlocked = false
        merge()
        waitForSession()
        assertEquals("squash", pull.mergedBy)
    }

    @Test
    fun aCommitThatComesWhileThePersonIsAskedIsNotMerged() {
        becomeReady()
        open()
        openPage()
        waitFor("Merge")
        tap("Merge")
        waitFor(QUESTION)
        pull.push()
        confirm()
        waitFor(CHANGED)
        waitFor("0/5")
        assertEquals(0, count("gh.prMerge"))
        assertNull(pull.mergedBy)
    }

    @Test
    fun anotherBranchThatIsChosenWhileThePersonIsAskedIsNotMergedInto() {
        becomeReady()
        open()
        openPage()
        waitFor("Merge")
        tap("Merge")
        waitFor(QUESTION)
        // It is at the same commit as main.
        pull.baseBranch = "release"
        confirm()
        waitFor(CHANGED)
        waitFor("#412")
        assertNull(pull.mergedBy)

        tap("Merge")
        waitFor("Merge #412 into release?")
        confirm()
        waitForSession()
        assertEquals("squash", pull.mergedBy)
    }

    @Test
    fun theReasonOfARefusedMergeIsStillThereAfterAnotherApp() {
        becomeReady()
        github.isMergeBlocked = true
        open()
        openPage()
        waitFor("Merge")
        merge()
        waitFor(REFUSED)
        val scenario = compose.activityRule.scenario
        scenario.moveToState(Lifecycle.State.CREATED)
        scenario.moveToState(Lifecycle.State.RESUMED)
        letTimePass(seconds = 61)
        text(REFUSED).assertIsDisplayed()
    }

    @Test
    fun aMergeWithoutAnAnswerIsNotCalledRefused() {
        becomeReady()
        val answer = app.cloud.routes.getValue(GITHUB)
        var isLost = false
        app.cloud.routes[GITHUB] = { request ->
            val name = request.body.text("op")
            if (name == "gh.prMerge") isLost = true
            if (isLost && name == "gh.prMerge") throw SampleRefusal(BAD_GATEWAY, "github_unavailable")
            // One more look finds it open, then the phone is without a connection.
            answer(request).also { if (isLost) app.cloud.isOnline = false }
        }
        open()
        openPage()
        waitFor("Merge")
        merge()
        app.waitUntil { count("gh.prMerge") == 1 }
        letTimePass(seconds = 40)
        waitFor("No answer came, so it may be merged. Refresh before you try again.")
        assertFalse(isThere("That didn’t work. Nothing was merged."))
    }

    // What else has to be done first.

    @Test
    fun workThatIsNotInThePullRequestIsNotLeftBehind() {
        pull.becomeReady()
        open()
        openPage()
        waitFor("5/5")
        waitFor("Commit and push the local changes first.")
        text("Ready to merge").assertDoesNotExist()
        text("Merge").assertDoesNotExist()
        button("More ways to merge").assertDoesNotExist()
        save("uncommitted")

        // The agent commits, and doesn't push yet.
        val status = app.cloud.operations.getValue("git.status")
        app.cloud.operations["git.status"] = { workspace, parameters ->
            JsonObject(status(workspace, parameters).jsonObject + ("ahead" to JsonPrimitive(1)))
        }
        app.cloud.git.commit(running)
        waitFor("Push the local commits first.")
        text("Merge").assertDoesNotExist()

        app.cloud.operations["git.status"] = status
        app.cloud.git.commit(running)
        waitFor("Ready to merge")
        text("Merge").assertIsEnabled()

        tap("Merge")
        waitFor(QUESTION)
        app.cloud.git.write(running, SampleChange.new("notes.md", "Merge it tomorrow.\n"))
        waitWithout(QUESTION)
        waitFor("Commit and push the local changes first.")

        // Nobody can ask a workspace that sleeps.
        app.cloud.sleep(running)
        waitWithout("Commit and push the local changes first.")
        text("Merge").assertIsEnabled()
        merge()
        waitForSession("zeros · Asleep")
        assertEquals("squash", pull.mergedBy)
    }

    @Test
    fun aTokenThatMayNotReadEveryCheckStillMerges() {
        github.hidden += SamplePull.ANDROID
        becomeReady()
        open()
        openPage()

        waitFor("Ready to merge")
        tap("Checks")
        waitForPart("Some checks may be missing. This GitHub token can’t read every check.")
        waitForPart("Required but not shown: Android build.")
        text("All checks passed").assertDoesNotExist()
        save("partial")
        compose.pressBack()
        merge()
        waitForSession()
        assertEquals("squash", pull.mergedBy)
    }

    @Test
    fun whoMayOnlyLookFromNowOnHasNoButtonThatDoesNothing() {
        becomeReady()
        open()
        openPage()
        waitFor("Merge")
        app.cloud.routes[GITHUB] = { throw SampleRefusal(CONFLICT, "workspace_read_only") }
        letTimePass(seconds = 61)
        waitFor("Only people who can edit this workspace see its checks and reviews")
        text("Merge").assertDoesNotExist()
        text("All checks passed").assertDoesNotExist()
        text(HEADING).assertIsDisplayed()
    }

    // The line about it between the messages.

    @Test
    fun aMergeStandsBelowTheTurnBeforeIt() {
        val chat = running.chats.first()
        sayAsDrawn(chat)
        becomeReady()
        open()
        waitFor(TURN)
        openPage()
        waitFor("Merge")
        merge()
        waitForSession()
        waitFor(LINE)
        text(TURN).assertIsDisplayed()

        app.cloud.say(
            chat,
            SampleMessages.person("thanks, archive it tomorrow"),
            SampleMessages.agent("I will. The branch is deleted, main has the change."),
            at = Instant.now().plusSeconds(5),
        )
        waitFor("thanks, archive it tomorrow")
        assertTrue(top(TURN) < top(LINE) && top(LINE) < top("thanks, archive it tomorrow"))
        save("line")
        save("session-115-line")
    }

    /** The last turn of the drawing, with one above it. */
    private fun sayAsDrawn(chat: SampleChat) {
        chat.takeOut(chat.lastQuestion.id)
        val files = listOf("ActivityLead", "PuzzleGlyph", "Easing", "RunStream", "PuzzleVectorTests")
        val edits =
            files.map {
                SampleMessages.editing(
                    "/workspace/ios/$it.swift",
                    line = 1,
                    "-let a = 1",
                    "+let a = 2",
                )
            }
        val commands = List(4) { SampleMessages.running("pnpm test:ios $it", "Run the iOS tests", "passed\n") }
        val question = SampleMessages.person("use run stream for the working rows, and match the desktop easing")
        val answer =
            """
            Done. Working rows now use the run stream, with the easing of the desktop.

            - All 51 tests pass
            - The design gallery is up to date
            - The snapshots are made again
            """.trimIndent()
        val messages = listOf(question) + edits + commands + SampleMessages.agent(answer)
        chat.store(messages, at = Instant.now().minusSeconds(600))
        app.cloud.git.endTurn(chat, SampleChanges.redesign)
    }

    private val pillReads = listOf("gh.prGet", "gh.prChecks", "gh.prGet")

    private fun reviewReads() =
        app.cloud.requests.mapNotNull {
            when {
                it.route == GITHUB -> checkNotNull(it.body.text("op"))
                it.path.endsWith("/github/merged-pulls") -> "merged-pulls"
                else -> null
            }
        }

    @Test
    fun partialChecksWaitAMinuteButRefreshOnReturn() {
        github.hidden += SamplePull.ANDROID
        open()
        waitFor("#412 Checks running")
        val first = reviewReads()
        letTimePass(59)
        assertEquals(first, reviewReads())
        letTimePass(2)
        val minute = reviewReads()
        assertEquals(pillReads, minute.drop(first.size))
        compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        pull.failOnSimulator()
        compose.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        waitFor("#412 Checks failed")
        assertEquals((pillReads + "merged-pulls").sorted(), reviewReads().drop(minute.size).sorted())
    }

    @Test
    fun thePopupAloneReadsWhileOpenAndThePillResumesOnReturn() {
        open()
        val label = "#412 Checks running"
        waitFor(label)
        val initial = reviewReads()
        tap(label)
        waitFor(HEADING)
        waitFor("Checks")
        val full = pillReads + listOf("gh.prCommits", "gh.prReviews", "gh.prInlineReview")
        app.waitUntil { reviewReads().size >= initial.size + full.size }
        val popup = reviewReads()
        assertEquals(full.sorted(), popup.drop(initial.size).sorted())
        letTimePass(61)
        val minute = reviewReads()
        val checks = List(4) { listOf("gh.prChecks", "gh.prGet") }.flatten()
        assertEquals((checks + full).sorted(), minute.drop(popup.size).sorted())
        compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        letTimePass(61)
        assertEquals(minute, reviewReads())
        compose.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        app.waitUntil { reviewReads().size >= minute.size + full.size }
        waitFor(HEADING)
        val resumed = reviewReads()
        assertEquals(full.sorted(), resumed.drop(minute.size).sorted())
        compose.pressBack()
        waitWithout(HEADING)
        val returning = pillReads + "merged-pulls"
        app.waitUntil { reviewReads().size >= resumed.size + returning.size }
        waitFor(label)
        val returned = reviewReads()
        assertEquals(returning.sorted(), returned.drop(resumed.size).sorted())
        letTimePass(31)
        assertEquals(pillReads, reviewReads().drop(returned.size))
    }

    @Test
    fun thePillRefreshesAtTurnEndAndOnWorkspaceReports() {
        open()
        val chat = running.chats.first()
        val label = "#412 Checks running"
        waitFor(label)
        val first = reviewReads()
        app.cloud.status(chat, LiveState.Working)
        waitWithout(label)
        letTimePass(61)
        assertEquals(first, reviewReads())
        pull.failOnSimulator()
        app.cloud.status(chat, LiveState.Idle)
        waitFor("#412 Checks failed")
        assertEquals(pillReads, reviewReads().drop(first.size))

        val failed = reviewReads()

        fun report() {
            github.open(running, pull)
            running.fields["repositories"] =
                buildJsonArray {
                    addJsonObject {
                        put("repository", running.repository)
                        put("github", JsonObject(pull.known() + ("headSha" to JsonPrimitive(pull.head))))
                    }
                }
            app.cloud.change(running)
        }
        pull.push()
        report()
        waitFor(label)
        assertEquals(pillReads, reviewReads().drop(failed.size))

        val pushed = reviewReads()
        pull.draft = true
        report()
        waitFor("#412 Draft")
        assertEquals((pillReads + "merged-pulls").sorted(), reviewReads().drop(pushed.size).sorted())
    }

    @Test
    fun githubMergeAppearsWhenTheAppReturnsWithinThePillBudget() {
        open()
        waitFor(TURN)
        waitFor("#412 Checks running")
        val first = reviewReads()
        assertEquals((pillReads + "merged-pulls").sorted(), first.sorted())
        letTimePass(180)
        val reads = reviewReads().drop(first.size)
        // The last round can straddle the end of the observation.
        assertTrue("$reads", reads.size in 15..18)
        assertEquals(List(6) { pillReads }.flatten().take(reads.size), reads)
        compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        val stopped = reviewReads()
        pull.merge()
        letTimePass(180)
        assertEquals(stopped, reviewReads())
        compose.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        waitFor(LINE)
        text(TURN).assertIsDisplayed()
        save("session-115-foreground")
    }

    @Test
    fun githubMergeAppearsWhenTheChatReturns() {
        open()
        waitFor(TURN)
        compose.pressBack()
        waitForHome()
        pull.merge()
        tap(running.name)
        waitForSession()
        waitFor(LINE)
        text(TURN).assertIsDisplayed()
        save("session-115-chat")
    }

    @Test
    fun githubMergeAppearsWhenTheStreamReturns() {
        open()
        waitFor(TURN)
        app.cloud.isOnline = false
        letTimePass()
        pull.merge()
        app.cloud.isOnline = true
        letTimePass()
        waitFor(LINE)
        text(TURN).assertIsDisplayed()
        save("session-115-reconnect")
    }

    @Test
    fun aMergeOnTheMacAppearsInTheOpenChat() {
        open()
        waitFor(TURN)
        text(LINE).assertDoesNotExist()
        mergeOnTheMac()
        waitFor(LINE)
        text(TURN).assertIsDisplayed()
        assertEquals(0, count("gh.prMerge"))

        compose.pressBack()
        waitForHome()
        tap(running.name)
        waitForSession()
        waitFor(LINE)
    }

    @Test
    fun aMergeFromBeforeTheAppStartedStandsInTheChat() {
        mergeOnTheMac()
        open()
        waitFor(LINE)
        assertTrue(top(TURN) < top(LINE))
        // The page wasn't opened for it.
        text(HEADING).assertDoesNotExist()
    }

    private fun mergeOnTheMac() {
        pull.merge()
        github.open(running, pull)
        app.cloud.change(running)
    }

    // The agent.

    @Test
    fun theSessionOnScreenGetsTheConflictsAndTheFailedCheck() {
        github.prompts["fix_errors"] = "Run pnpm test:ios first."
        val chat = running.chats[1]
        open()
        show(chat)
        openPage()
        waitFor("3/5")
        pull.failOnSimulator()
        pull.hasConflicts = true
        app.cloud.operations["git.status"] = { _, _ -> conflicts("ios/App/ActivityLead.swift") }
        letTimePass(seconds = 61)
        waitFor("Conflicts with main")
        waitFor("ActivityLead.swift was changed on both sides.")
        waitFor("Merge conflicts")
        save("attention")

        tap("Resolve")
        waitForSession("zeros · ${chat.title}")
        text(HEADING).assertDoesNotExist()
        app.waitUntil { sent.isNotEmpty() }
        val job = sent.single()
        assertSame(chat, job.chat)
        assertTrue(job.text, "Merge the remote branch (main) into your branch and resolve conflicts." in job.text)
        assertTrue(job.text, "`Simulator UI` is failing on PR #412" in job.text)
        assertTrue(job.text, job.text.endsWith("Run pnpm test:ios first."))
        waitForPart("Merge the remote branch (main) into your branch")
        save("job")

        // One job at a time.
        openPage()

        waitFor(BUSY)
        text("Resolve").assertDoesNotExist()
        app.cloud.status(chat, LiveState.Idle)
        waitWithout(BUSY)
        text("Resolve").assertIsEnabled()
    }

    @Test
    fun aPendingFixCannotMoveToAnotherSession() {
        pull.failOnSimulator()
        val instructions = hold(BEHAVIOR)
        open()
        openPage()
        tap(FIX)
        waitForSession()
        show(running.chats[1])
        instructions.complete(Unit)
        waitFor(NOT_GIVEN)
        assertTrue(sent.isEmpty())
    }

    @Test
    fun aResolvedConflictCannotSendAnEarlierJob() {
        pull.hasConflicts = true
        val answer = hold(BEHAVIOR)
        open()
        openPage()
        tap("Resolve")
        waitForSession()
        pull.hasConflicts = false
        pull.becomeReady()
        answer.complete(Unit)
        waitFor(NOT_GIVEN)
        assertTrue(sent.isEmpty())
    }

    @Test
    fun whoLeavesRightAfterTheTapHasSentTheJobAnyway() {
        github.prompts["resolve_merge_conflicts"] = "Keep the tests of both sides."
        pull.hasConflicts = true
        val answer = CompletableDeferred<Unit>()
        val behavior = app.cloud.routes.getValue(BEHAVIOR)
        app.cloud.routes[BEHAVIOR] = { request -> behavior(request).also { answer.await() } }
        open()
        openPage()
        waitFor("Resolve")
        tap("Resolve")
        waitForSession()
        compose.pressBack()
        waitForHome()
        assertEquals(0, sent.size)

        answer.complete(Unit)
        app.waitUntil { sent.isNotEmpty() }
        val job = sent.single()
        assertSame(running.chats.first(), job.chat)
        assertTrue(job.text, "resolve conflicts" in job.text)
        assertTrue(job.text, job.text.endsWith("Keep the tests of both sides."))

        // The chat has the short word for it, as on the Mac.
        tap(running.name)
        waitForSession()
        waitFor("Resolve")
        assertFalse(isThere(hasText("Keep the tests of both sides.", substring = true)))
    }

    @Test
    fun nothingIsAskedOfAnAgentWhileAnotherOneWorks() {
        pull.failOnSimulator()
        open()
        openPage()
        waitFor(FIX)
        app.cloud.status(running.chats[2], LiveState.Working)
        waitFor(BUSY)
        text(FIX).assertDoesNotExist()
        app.cloud.status(running.chats[2], LiveState.Idle)
        waitWithout(BUSY)
        text(FIX).assertIsEnabled()
        assertEquals(0, sent.size)
    }

    @Test
    fun nothingIsMergedWhileAnAgentWaitsForAnAnswer() {
        becomeReady()
        open()
        openPage()
        waitFor("Merge")
        tap("Merge")
        waitFor(QUESTION)
        ask()
        waitWithout(QUESTION)
        waitFor(BUSY)
        text("Merge").assertDoesNotExist()
        button("More ways to merge").assertDoesNotExist()
        save("agent-asks")

        goOn()
        waitWithout(BUSY)
        text("Merge").assertIsEnabled()
        text(QUESTION).assertDoesNotExist()
        assertEquals(0, count("gh.prMerge"))
    }

    @Test
    fun noOtherJobBeginsWhileAnAgentWaitsForAnAnswer() {
        pull.failOnSimulator()
        open()
        openPage()
        waitFor(FIX)
        ask()
        waitFor(BUSY)
        text(FIX).assertDoesNotExist()
        goOn()
        waitWithout(BUSY)
        text(FIX).assertIsEnabled()
        assertEquals(0, sent.size)
    }

    @Test
    fun noPullRequestIsCreatedWhileAnAgentWaitsForAnAnswer() {
        allowPullRequest()
        open()
        openChanges()
        ask()
        waitWithout("Create PR")
        goOn()
        waitFor("Create PR")
        assertEquals(0, sent.size)
    }

    private fun allowPullRequest() {
        val capabilities = running.document().getValue("capabilities").jsonObject
        running.fields["capabilities"] = JsonObject(capabilities + ("githubPullRequests" to JsonPrimitive(1)))
        running.fields["github"] = JsonNull
    }

    private fun openChanges() {
        button("More").performClick()
        waitFor("Changes, 5")
        tap("Changes, 5")
        waitFor("Create PR")
    }

    /** Android makes the activity anew, whose screens begin at Home in these tests. */
    private fun turn() {
        compose.activityRule.scenario.recreate()
        open()
    }

    /** The answers of one [route] wait for this, where [isHeld]. */
    private fun hold(
        route: String,
        isHeld: (SampleRequest) -> Boolean = { true },
    ): CompletableDeferred<Unit> {
        val answer = CompletableDeferred<Unit>()
        val now = app.cloud.routes.getValue(route)
        app.cloud.routes[route] = { request -> now(request).also { if (isHeld(request)) answer.await() } }
        return answer
    }

    @Test
    fun aTurnedPhoneAsksForAPullRequestOnceAndLeadsBackToTheSession() {
        allowPullRequest()
        val access = hold(GITHUB) { isAbout(it, "gh.repoAccess") }
        open()
        openChanges()
        tap("Create PR")
        app.waitUntil { count("gh.repoAccess") == 1 }
        turn()
        openChanges()
        compose.onNode(hasStateDescription("Asking the agent")).assertIsDisplayed()

        access.complete(Unit)
        waitWithout("Whole branch")
        waitForSession()
        waitFor("Create a PR")
        app.waitUntil { sent.isNotEmpty() }
        assertTrue(sent.single().text, "The user requested a PR." in sent.single().text)
        assertEquals(1, count("gh.repoAccess"))
    }

    @Test
    fun aTurnedPhoneSaysThatNoSessionTookTheJobForAPullRequest() {
        allowPullRequest()
        github.prompts["create_pr"] = TOO_LONG
        val access = hold(GITHUB) { isAbout(it, "gh.repoAccess") }
        open()
        openChanges()
        tap("Create PR")
        app.waitUntil { count("gh.repoAccess") == 1 }
        turn()
        openChanges()
        access.complete(Unit)
        waitFor(NOT_GIVEN)
        waitForSession()
        text("Whole branch").assertDoesNotExist()
        assertEquals(0, sent.size)

        // It is said once.
        compose.mainClock.advanceTimeBy(A_NOTICE)
        waitWithout(NOT_GIVEN)
        turn()
        text(NOT_GIVEN).assertDoesNotExist()
        openChanges()
        text("Create PR").assertIsEnabled()
    }

    @Test
    fun aTurnedPhoneSaysThatNoSessionTookTheRepair() {
        github.prompts["resolve_merge_conflicts"] = TOO_LONG
        pull.hasConflicts = true
        val behavior = hold(BEHAVIOR)
        open()
        openPage()
        waitFor("Resolve")
        tap("Resolve")
        waitForSession()
        turn()
        // What is open by then stays open.
        behavior.complete(Unit)
        waitFor(NOT_GIVEN)
        assertEquals(0, sent.size)
    }

    /** An agent asks for something in the middle of its turn. */
    private fun ask() = SampleScenes(app.cloud, CoroutineScope(Dispatchers.Unconfined)).play("question")

    /** It has its answer, and its turn ends. */
    private fun goOn() {
        val chat = running.chats.first()
        app.cloud.answerElsewhere(chat)
        app.cloud.status(chat, LiveState.Idle)
    }

    @Test
    fun nobodyIsAskedToFixAnythingInAnArchivedWorkspace() {
        pull.failOnSimulator()
        open()
        openPage()
        waitFor(FIX)
        running.fields["archivedAt"] = JsonPrimitive("2026-01-15T09:12:01.000Z")
        app.cloud.change(running)
        waitWithout(FIX)
        text("1 check failed").assertIsDisplayed()
        assertEquals(0, sent.size)
    }

    @Test
    fun withoutSendingNobodyIsAskedToFixAndAMergeStillGoes() {
        app.canSend = false
        pull.failOnSimulator()
        open()
        openPage()
        waitFor("1 check failed")
        waitFor("3/5")
        text(FIX).assertDoesNotExist()
        save("no-sending")

        // Somebody else repaired it.
        pull.start(SamplePull.SIMULATOR)
        becomeReady()
        letTimePass()
        waitFor("Merge")
        merge()
        waitForSession()
        waitFor(LINE)
        assertEquals(0, sent.size)
    }

    private fun conflicts(path: String) =
        buildJsonObject {
            putJsonArray("staged") { }
            putJsonArray("unstaged") { }
            putJsonArray("untracked") { }
            putJsonArray("conflicted") {
                addJsonObject {
                    put("path", path)
                    put("status", "conflicted")
                }
            }
            put("conflictState", "merge")
            put("ahead", JsonNull)
            put("behind", JsonNull)
        }
}
