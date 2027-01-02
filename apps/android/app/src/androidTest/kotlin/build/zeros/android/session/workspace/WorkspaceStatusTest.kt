package build.zeros.android.session.workspace

import androidx.activity.ComponentActivity
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SamplePull
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.android.pressBack
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.time.Duration
import java.time.Instant

@RunWith(AndroidJUnit4::class)
class WorkspaceStatusTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)
    private val running = app.cloud.running
    private val pull = app.cloud.github.of(running)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private fun text(words: String) = compose.onNodeWithText(words)

    private fun open(place: String = "zeros · Working rows") {
        app.start()
        app.waitUntil { text(running.name).isDisplayed() }
        text(running.name).performClick()
        app.waitUntil { text(place).isDisplayed() }
        compose.onNodeWithContentDescription("More").performClick()
        text("Pull request").assertIsDisplayed().performClick()
        compose.waitForIdle()
        text("Workspace status").assertIsDisplayed()
    }

    private fun save(name: String) {
        compose.waitForIdle()
        val scale = app.fontScale
        Screenshots.save(compose.onAllNodes(isRoot())[0].captureToImage().asAndroidBitmap(), "status-$name")
        compose.runOnIdle { app.fontScale = 2f }
        compose.waitForIdle()
        Screenshots.save(compose.onAllNodes(isRoot())[0].captureToImage().asAndroidBitmap(), "status-$name-large")
        compose.runOnIdle { app.fontScale = scale }
        compose.waitForIdle()
    }

    private fun expand() {
        compose.onNodeWithContentDescription("Show more").performSemanticsAction(SemanticsActions.Expand)
        compose.waitForIdle()
    }

    @Test
    fun runningChecksOpenFromMore() {
        open()
        expand()
        text("2 checks running").assertIsDisplayed()
        save("running")
        compose.pressBack()
        text("zeros · Working rows").assertIsDisplayed()
    }

    private fun enableCreation() {
        val capabilities = running.document().getValue("capabilities").jsonObject
        running.fields["capabilities"] = JsonObject(capabilities + ("githubPullRequests" to JsonPrimitive(1)))
    }

    @Test
    fun unpublishedChangesCanBeSentToTheAgent() {
        enableCreation()
        app.cloud.github.remove(running)
        open()
        text("Create PR").assertIsDisplayed()
        save("unpublished")
        val end =
            compose
                .onAllNodes(isRoot())[0]
                .fetchSemanticsNode()
                .boundsInRoot.bottom
        val button = text("Create PR").fetchSemanticsNode().boundsInRoot.bottom
        assertTrue("Space below Create PR: ${end - button}", end - button <= with(compose.density) { 72.dp.toPx() })
        text("Create PR").performClick()
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        assertEquals(1, app.cloud.prompts.sent.size)
    }

    @Test
    fun draftCanBeMarkedReady() {
        pull.draft = true
        pull.becomeReady()
        app.cloud.git.commit(running)
        app.cloud.github.open(running, pull)
        open()
        text("Draft").assertIsDisplayed()
        save("draft")
        expand()
        save("draft-expanded")
        text("Ready for review").performClick()
        app.waitUntil { !pull.draft }
        text("Ready for review").assertDoesNotExist()
    }

    @Test
    fun draftWithConflictsAndFailuresHasOneAction() {
        pull.draft = true
        pull.hasConflicts = true
        pull.failOnSimulator()
        app.cloud.github.open(running, pull)
        open()
        text("Ready for review").assertIsDisplayed()
        text("Resolve").assertDoesNotExist()
        text("Fix checks").assertDoesNotExist()
        text("Merge").assertDoesNotExist()
    }

    @Test
    fun failedCheckOpensInline() {
        val log =
            buildString {
                appendLine("##[add-matcher]/home/runner/java.json")
                appendLine("##[group]Run the layout tests")
                repeat(996) { appendLine("Run layout test ${it + 1}") }
                appendLine("##[endgroup]")
                appendLine("LayoutTest.kt:42: error: expected 24 dp")
                appendLine("\u001B[31m1 test failed.\u001B(B\u001B[m")
                appendLine("##[error]Process completed with exit code 1.")
            }
        pull.fail("Simulator UI", Duration.ofSeconds(192), log = log)
        pull.start("Formatting")
        pull.fail("Formatting", Duration.ofSeconds(40))
        pull.start("Packages")
        pull.skip("Packages")
        open()
        expand()
        text("2 checks failed").assertIsDisplayed()
        save("failed")
        text("Checks").performClick()
        text("Skipped").assertIsDisplayed().performClick()
        text("Packages").assertIsDisplayed()
        text("Skipped").performClick()
        save("checks")
        text("Simulator UI").performClick()
        app.waitUntil { text("1000 lines").isDisplayed() }
        text("Error: Process completed with exit code 1.").assertIsDisplayed()
        text("1 test failed.").assertIsDisplayed()
        save("log")
        text("Failed").performClick()
        text("Simulator UI").assertDoesNotExist()
        compose.pressBack()
        text("Fix checks").assertIsDisplayed()
    }

    @Test
    fun conflictsComeBeforeFailedChecks() {
        pull.hasConflicts = true
        pull.failOnSimulator()
        open()
        text("Merge conflicts").assertIsDisplayed()
        text("Resolve").assertIsDisplayed()
        save("conflict")
    }

    @Test
    fun mergeUsesTheConfirmation() {
        pull.becomeReady()
        app.cloud.git.commit(running)
        open()
        text("Ready to merge").assertIsDisplayed()
        save("ready")
        text("Merge").performClick()
        text("Merge #412 into main?").assertIsDisplayed()
        text("Cancel").performClick()
        assertTrue(pull.mergedAt == null)
    }

    @Test
    fun mergedWorkCanBeArchived() {
        pull.merge()
        app.cloud.github.open(running, pull)
        app.cloud.git.commit(running)
        open()
        text("Archive").assertIsDisplayed()
        save("merged")
        text("Archive").performClick()
        app.waitUntil { running.isArchived }
    }

    @Test
    fun workAfterMergeOffersBothActions() {
        enableCreation()
        app.cloud.operations["git.log"] = { _, _ ->
            buildJsonObject {
                put(
                    "commits",
                    buildJsonArray {
                        addJsonObject {
                            put("sha", pull.head)
                            put("parents", buildJsonArray {})
                        }
                    },
                )
            }
        }
        pull.merge()
        app.cloud.github.open(running, pull)
        open()
        expand()
        text("Merged, new changes").assertIsDisplayed()
        text("Create PR").assertIsDisplayed()
        text("Archive").assertIsDisplayed()
        save("new-work")
        text("Files changed").performClick()
        text("2 files · +15 −6").assertIsDisplayed()
    }

    @Test
    fun archiveDoesNotRequireGithubAccess() {
        pull.closed = true
        app.cloud.github.open(running, pull)
        app.cloud.github.isConnected = false
        open()
        text("Archive").assertIsDisplayed()
    }

    @Test
    fun closedWithoutMerging() {
        pull.closed = true
        app.cloud.github.open(running, pull)
        open()
        text("Closed").assertIsDisplayed()
        text("Archive").assertIsDisplayed()
        save("closed")
    }

    @Test
    fun activityCombinesCommitsAndComments() {
        pull.comment("sam", "Please check the spacing.")
        pull.thread("src/Layout.kt", 12, "dev" to "Check the `width` here.", "sam" to "Fixed.")
        pull.commits =
            listOf(
                buildJsonObject {
                    put("sha", pull.head)
                    put("abbreviatedSha", pull.head.take(7))
                    put("message", "Adjust the row width")
                    put("date", Instant.now().minusSeconds(3600).toEpochMilli())
                },
            )
        open()
        expand()
        text("Activity").performClick()
        val first = text("Adjust the row width").fetchSemanticsNode().boundsInRoot.top
        assertTrue(first < text("Please check the spacing.").fetchSemanticsNode().boundsInRoot.top)
        save("activity")
        // The sign of a comment stands level with its name, not lower, and its words have the room up to it.
        val add =
            compose
                .onAllNodesWithContentDescription("Add to chat")
                .onFirst()
                .fetchSemanticsNode()
                .boundsInRoot
        val name = compose.onNodeWithText("sam", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
        with(compose.density) {
            assertEquals(
                name.center.y
                    .toDp()
                    .value,
                add.center.y
                    .toDp()
                    .value,
                2f,
            )
            assertEquals(
                26f,
                (
                    compose
                        .onAllNodes(isRoot())
                        .onFirst()
                        .fetchSemanticsNode()
                        .size.width - add.center.x
                ).toDp().value,
                1.2f,
            )
        }
        compose.onNodeWithContentDescription("Add all comments to chat").performClick()
        text("Added to chat").assertIsDisplayed()
        compose.pressBack()
        compose.pressBack()
        compose.onNodeWithContentDescription("Layout.kt, line 12", substring = true).assertIsDisplayed()
    }

    @Test
    fun descriptionAndFilesStayInTheSheet() {
        pull.body = "## Layout\n\nUse the shared spacing for list rows.\n\n- Add a baseline\n- Check large text"
        open()
        expand()
        text("Description").performClick()
        app.waitUntil { text("Layout").isDisplayed() }
        save("description")
        compose.pressBack()
        text("Files changed").performClick()
        app.waitUntil { text("ActivityLead.swift").isDisplayed() }
        save("files")
        text("ActivityLead.swift").performClick()
        text("1 of 5 · +6 −2").assertIsDisplayed()
        save("file")
        compose.pressBack()
        text("Changes").assertIsDisplayed()
        compose.pressBack()
        text("Workspace status").assertIsDisplayed()
    }

    @Test
    fun retryingAPublishedDiffNeedsNoWake() {
        app.cloud.sleep(running)
        pull.patch = "diff --git a/App.kt b/App.kt\n--- a/App.kt\n+++ b/App.kt\n@@ -1 +1 @@\n-old\n+new"
        val route = "POST /v1/cloud-v2/workspaces/{id}/github"
        val answer = app.cloud.routes.getValue(route)
        app.cloud.routes[route] = {
            if (it.body.text("op") == "gh.prReviewDiff") throw SampleRefusal(502, "github_error")
            answer(it)
        }
        open("zeros · Asleep")
        expand()
        text("Files changed").performClick()
        app.waitUntil { text("Try again").isDisplayed() }
        app.cloud.routes[route] = answer
        text("Try again").performClick()
        app.waitUntil { text("App.kt").isDisplayed() }
        assertTrue(app.cloud.requests.none { it.path.endsWith("/start") })
    }

    @Test
    fun sleepingReviewNeverStartsTheComputer() {
        app.cloud.sleep(running)
        pull.patch = "diff --git a/App.kt b/App.kt\n--- a/App.kt\n+++ b/App.kt\n@@ -1 +1 @@\n-old\n+new"
        open("zeros · Asleep")
        expand()
        text("Files changed").performClick()
        app.waitUntil { text("App.kt").isDisplayed() }
        save("sleeping")
        text("App.kt").performClick()
        app.waitUntil { text("1 of 1 · +1 −1").isDisplayed() }
        save("sleeping-file")
        compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        pull.push()
        pull.patch = pull.patch.replace("App.kt", "Next.kt")
        compose.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        text("Next.kt").assertIsDisplayed()
        text("App.kt").assertDoesNotExist()
        assertTrue(app.cloud.requests.none { it.path.endsWith("/start") })
    }

    @Test
    fun eachRepositoryOffersItsOwnAction() {
        enableCreation()
        pull.failOnSimulator()
        val other = "example/docs"
        running.repositories = mapOf(other to "docs")
        running.fields["repositories"] =
            buildJsonArray {
                addJsonObject {
                    put("repository", running.repository)
                    put("github", pull.known())
                }
                addJsonObject {
                    put("repository", other)
                    put("branch", running.branch)
                    put("baseBranch", "main")
                }
            }
        open()
        text("Fix checks").assertIsDisplayed()
        text("No pull request yet").assertIsDisplayed()
        text("Create PR").assertIsDisplayed()
        save("repositories")
        expand()
        val route = "POST /v1/cloud-v2/workspaces/{id}/github"
        val get = app.cloud.routes.getValue(route)
        val release = CompletableDeferred<Unit>()
        app.cloud.routes[route] = { request -> get(request).also { release.await() } }
        text("Create PR").performClick()
        try {
            text("Create PR").assertIsNotEnabled()
            text("Create PR").performClick()
            assertTrue(
                app.cloud.prompts.sent
                    .isEmpty(),
            )
        } finally {
            release.complete(Unit)
        }
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        assertTrue(
            other in
                app.cloud.prompts.sent
                    .single()
                    .body
                    .toString(),
        )
    }

    @Test
    fun viewOnlyManagerKeepsRepositoryDetailAndCanArchive() {
        running.canWrite = false
        val other = SamplePull(413, running, "Tools review", repository = "example/tools")
        other.closed = true
        app.cloud.github.open(running, other)
        open()
        expand()
        text("#413").performClick()
        text("Tools review").assertIsDisplayed()
        text("Archive").assertIsDisplayed()
        text("Checks").assertDoesNotExist()
        compose.onNodeWithContentDescription("Back").performClick()
        text("#412").assertIsDisplayed()
        assertTrue(app.cloud.requests.none { it.path.endsWith("/github") })
    }

    @Test
    fun mergeChoicesBelongToTheirRepository() {
        val other = SamplePull(413, running, "Tools review", repository = "example/tools")
        other.start("Build")
        app.cloud.github.open(running, other)
        pull.becomeReady()
        app.cloud.git.commit(running)
        open()
        expand()
        compose.onNodeWithContentDescription("More ways to merge").performClick()
        text("Rebase and merge").performClick()
        text("Merge #412 into main?").assertIsDisplayed()
        text("Rebase and merge").performClick()
        app.waitUntil { pull.mergedBy != null }
        assertEquals("rebase", pull.mergedBy)
        assertTrue(other.mergedBy == null)
    }

    @Test
    fun aDifferentCheckoutTargetHasNoResolveAction() {
        val other = SamplePull(413, running, "Tools review", repository = "example/tools")
        other.hasConflicts = true
        app.cloud.github.open(running, other)
        other.baseBranch = "release"
        open()
        expand()
        text("Merge conflicts").assertIsDisplayed()
        text("Resolve").assertDoesNotExist()
        text("#413").performClick()
        text("Tools review").assertIsDisplayed()
        text("Resolve").assertDoesNotExist()
    }

    @Test
    fun urgentRepositoryComesFirst() {
        val other = SamplePull(413, running, "Tools review", repository = "example/tools")
        other.start("Build")
        other.fail("Build", Duration.ofSeconds(72))
        app.cloud.github.open(running, other)
        open()
        expand()
        val first = text("#413").fetchSemanticsNode().boundsInRoot.top
        assertTrue(first < text("#412").fetchSemanticsNode().boundsInRoot.top)
        save("mixed")
        compose.onAllNodesWithText("Files changed")[0].performClick()
        text("Changes").assertIsDisplayed()
        compose.onNodeWithContentDescription("Back").performClick()
        text("#412").assertIsDisplayed()
        text("#413").performClick()
        text("Tools review").assertIsDisplayed()
        text("Files changed").performClick()
        text("Changes").assertIsDisplayed()
        compose.onNodeWithContentDescription("Back").performClick()
        text("Tools review").assertIsDisplayed()
        text("#412").assertDoesNotExist()
        compose.pressBack()
        text("#412").assertIsDisplayed()
    }
}
