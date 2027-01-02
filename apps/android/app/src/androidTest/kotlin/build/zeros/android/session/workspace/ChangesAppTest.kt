package build.zeros.android.session.workspace

import android.content.ClipData
import android.content.ClipboardManager
import androidx.activity.ComponentActivity
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties.Selected
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performFirstLinkClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleChange
import build.zeros.android.cloud.SampleChanges
import build.zeros.android.cloud.SampleChat
import build.zeros.android.cloud.SampleContent
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SampleWorkspace
import build.zeros.android.cloud.text
import build.zeros.android.emptyAtEnd
import build.zeros.android.pressBack
import build.zeros.android.session.OPTIONS
import build.zeros.android.session.above.assertNoWordIsHuge
import build.zeros.android.session.noAgents
import build.zeros.core.Placement
import build.zeros.core.WorkspaceAddress
import build.zeros.core.WorkspaceState
import build.zeros.core.auth.AccountKey
import build.zeros.core.changes.Wakefulness
import build.zeros.core.chat.ChatAddress
import build.zeros.core.home.AccountPlace
import build.zeros.core.live.LiveState
import build.zeros.design.ZerosColors
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import build.zeros.session.R as SessionR

private const val LEAD = "ActivityLead.swift"
private const val BRANCH = "5 files · +149 −105"

/** What a person does with the changes of a workspace, from Home and back, in the whole app on a server in memory. */
@RunWith(AndroidJUnit4::class)
class ChangesAppTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val running = app.cloud.running
    private val asleep = app.cloud.asleep
    private val sent get() = app.cloud.prompts.sent

    // The way of a person.

    private fun open(
        workspace: SampleWorkspace = running,
        place: String = "${workspace.repository.substringAfter('/')} · ${workspace.chats.first().title}",
    ) {
        app.start()
        waitForHome()
        tap(workspace.name)
        waitForSession(place)
    }

    private fun waitForHome() = app.waitUntil { app.cloud.workspaces.all { isThere(it.name) } }

    /** All of the bar's title is one element for a screen reader. */
    private fun waitForSession(place: String = "zeros · Working rows") =
        app.waitUntil { compose.onNodeWithText(place).isDisplayed() }

    private fun openReview() {
        button("More").performClick()
        waitFor("Workspace details")
        tap("Workspace details")
        waitFor("#412 · Open")
        tap("#412 · Open")
    }

    @Test
    fun theNumberOfChangesStandsAtTheEndOfItsRow() {
        open()
        button("More").performClick()
        waitFor("Changes, 5")
        val empty = text("Changes, 5").captureToImage().emptyAtEnd(ZerosColors.bg2)
        assertEquals(16f, with(compose.density) { empty.toDp() }.value, 2f)
    }

    private fun openChanges(row: String = "Changes, 5") {
        button("More").performClick()
        waitFor(row)
        tap(row)
        app.waitUntil { compose.onNodeWithText("Changes").isDisplayed() && !isThere("Details") }
    }

    private fun text(text: String): SemanticsNodeInteraction = compose.onNodeWithText(text)

    private fun line(text: String): SemanticsNodeInteraction = compose.onNodeWithText(text, substring = true)

    private fun button(name: String): SemanticsNodeInteraction = compose.onNodeWithContentDescription(name)

    private fun isThere(
        text: String,
        isPart: Boolean = false,
    ) = compose.onAllNodes(hasText(text, substring = isPart)).fetchSemanticsNodes().isNotEmpty()

    private fun waitFor(text: String) = app.waitUntil { isThere(text) }

    private fun waitForLine(text: String) = app.waitUntil { isThere(text, isPart = true) }

    private fun waitWithout(text: String) = app.waitUntil { !isThere(text) }

    private fun tap(text: String) {
        text(text).performClick()
    }

    private fun isStartAsked() = app.cloud.requests.any { it.path.endsWith("/start") }

    private fun save(name: String) {
        compose.waitForIdle()
        val picture = compose.onAllNodes(isRoot())[0].captureToImage().asAndroidBitmap()
        Screenshots.save(picture, "app-changes-$name")
    }

    // Looking.

    @Test
    fun joinedCheckoutAfterVerificationDoesNotSendTheOldJob() {
        val answer = holdPullRequestVerification()
        val refresh = CompletableDeferred<Unit>()
        val route = "GET /v1/cloud-v2/workspaces/{id}"
        val get = app.cloud.routes.getValue(route)
        compose.runOnIdle {
            app.cloud.routes[route] = {
                refresh.await()
                get(it)
            }
            switchCheckout()
            app.cloud.git.write(running, SampleChange.new("next.kt", "new"))
        }
        waitFor("next.kt")
        answer.complete(Unit)
        compose.mainClock.advanceTimeBy(5_000)
        assertTrue(sent.isEmpty())
        refresh.complete(Unit)
        waitFor("The repository or branch could not be verified. Try again.")
    }

    private fun switchCheckout(detached: Boolean = false) {
        running.fields["github"] =
            buildJsonObject {
                put("branch", if (detached) JsonNull else JsonPrimitive("next"))
                put("baseBranch", "release")
            }
        app.cloud.change(running)
    }

    @Test
    fun joinedCopyUsesTheDisplayedBranchWhileOffline() {
        open()
        openChanges()
        waitFor(BRANCH)
        val clipboard = compose.activity.getSystemService(ClipboardManager::class.java)
        compose.runOnIdle {
            clipboard.setPrimaryClip(ClipData.newPlainText(null, "untouched"))
            app.cloud.isOnline = false
        }
        button("More").performClick()
        waitFor("Copy branch name")
        tap("Copy branch name")
        compose.mainClock.advanceTimeBy(1500)
        text("The repository or branch could not be verified. Try again.").assertDoesNotExist()
        compose.runOnIdle {
            clipboard.primaryClip?.let { assertEquals(running.branch, it.getItemAt(0).text.toString()) }
        }
    }

    @Test
    fun joinedCopyChecksTheCheckoutEvenBeforeTheNotificationArrives() {
        open()
        openChanges()
        waitFor(BRANCH)
        val clipboard = compose.activity.getSystemService(ClipboardManager::class.java)
        button("More").performClick()
        waitFor("Copy branch name")
        compose.runOnIdle {
            clipboard.setPrimaryClip(ClipData.newPlainText(null, "untouched"))
            running.fields["github"] =
                buildJsonObject {
                    put("branch", "next")
                    put("baseBranch", "release")
                }
        }
        tap("Copy branch name")
        waitFor("The repository or branch could not be verified. Try again.")
        compose.runOnIdle {
            clipboard.primaryClip?.let { assertEquals("untouched", it.getItemAt(0).text.toString()) }
        }
    }

    @Test
    fun joinedDetachedCheckoutHasNoBranchToCopy() {
        allowPullRequest(running)
        switchCheckout(detached = true)
        open()
        openChanges()
        waitFor(BRANCH)
        button("More").performClick()
        waitFor("Refresh")
        text("Copy branch name").assertDoesNotExist()
        compose.pressBack()
        tap("Create PR")
        waitFor("The repository or branch could not be verified. Try again.")
        assertTrue(sent.isEmpty())
    }

    @Test
    fun joinedRetargetDropsOldCountsInTheOpenFile() {
        open()
        openChanges()
        tap(LEAD)
        waitFor("1 of 5 · +6 −2")
        compose.runOnIdle {
            app.cloud.operations["git.diff"] = { _, _ ->
                buildJsonObject {
                    putJsonArray("files") {}
                    putJsonArray("hunks") {}
                    put("patch", "")
                }
            }
            running.fields["github"] =
                buildJsonObject {
                    put("branch", running.branch)
                    put("baseBranch", "release")
                }
            app.cloud.change(running)
        }
        waitFor("No textual changes")
        line("+6 −2").assertDoesNotExist()
    }

    @Test
    fun joinedLaterTurnChangesOnlyTheListBehindTheReader() {
        open()
        openChanges()
        waitFor(BRANCH)
        tap("This turn")
        tap(LEAD)
        waitForLine("easing: .desktop,")
        val chat = running.chats.first()
        app.cloud.say(chat, SampleMessages.person("later"))
        app.cloud.git.endTurn(chat, SampleChanges.redesign.drop(1))
        compose.mainClock.advanceTimeBy(5_000)
        line("easing: .desktop,").assertIsDisplayed()
        compose.pressBack()
        waitForLine("4 files")
        text(LEAD).assertDoesNotExist()
    }

    @Test
    fun sessionExtrasShowsTheLatestTurnFromMoreAndFromTheReview() {
        open()
        waitFor("Edited 5 files")
        openChanges()
        waitFor(LEAD)
        text("Whole branch").assertIsSelected()
        text("This turn").assertIsDisplayed()
        save("session-109")
        tap("This turn")
        text("This turn").assertIsSelected()
        compose.pressBack()
        waitForSession()
        openReview()
        waitFor("Workspace status")
        button("Show more").performSemanticsAction(SemanticsActions.Expand)
        tap("Files changed")
        waitFor(LEAD)
        text("This turn").assertDoesNotExist()
        button("More").performClick()
        waitFor("Whole branch")
        tap("Not saved yet")
        waitFor("Not saved yet")
    }

    @Test
    fun sessionExtrasNeverOffersAnOlderTurnsFilesAsThisTurn() {
        app.cloud.say(running.chats.first(), SampleMessages.person("Explain"), SampleMessages.agent("No edits"))
        open()
        waitFor("No edits")
        openChanges()
        waitFor(BRANCH)
        text("This turn").assertDoesNotExist()
    }

    @Test
    fun moreCountsTheFilesAndLeadsToThem() {
        open()
        button("More").performClick()
        waitFor("Changes, 5")
        save("more")
        tap("Changes, 5")
        waitFor(BRANCH)
        waitWithout("Changes, 5")
        text("Whole branch").assertIsSelected()
        text("This turn").assertIsDisplayed()
        text("zeros · Working rows").assertDoesNotExist()
        save("list")

        compose.pressBack()
        waitForSession()
        text(BRANCH).assertDoesNotExist()
        compose.pressBack()
        waitForHome()
    }

    @Test
    fun backLeadsFromAFileToTheListAndToTheSession() {
        open()
        openChanges()
        tap(LEAD)
        waitForLine("easing: .desktop,")
        text("1 of 5 · +6 −2").assertIsDisplayed()
        compose.onNode(hasText("a.seed == b.seed", substring = true) and hasStateDescription("Removed")).assertExists()
        text(BRANCH).assertDoesNotExist()
        save("file")
        button("The next file").performClick()
        waitForLine("enum Easing: CaseIterable {")
        text("2 of 5 · +41 −0").assertIsDisplayed()

        compose.pressBack()
        text(BRANCH).assertIsDisplayed()
        compose.pressBack()
        waitForSession()

        openChanges()
        tap(LEAD)
        waitForLine("easing: .desktop,")
        button("Back").performClick()
        text(BRANCH).assertIsDisplayed()
        button("Back").performClick()
        waitForSession()
        button("Back").performClick()
        waitForHome()
    }

    @Test
    fun whatTheAgentWritesAppearsInTheOpenList() {
        open()
        openChanges()
        waitFor(BRANCH)
        app.cloud.git.write(
            running,
            SampleChange.new("$IOS/README.md", "# Working rows\n\nThey **move** as on the Mac.\n"),
        )
        app.cloud.git.write(running, SampleChange.new("$IOS/rows.png", "PNG"))
        waitFor("README.md")
        waitFor("7 files · +152 −105")
        save("news")

        tap("README.md")
        waitForLine("They **move** as on the Mac.")
        compose.onNode(hasText("# Working rows", substring = true) and hasStateDescription("Added")).assertExists()
        save("markdown")
        button("The next file").performClick()
        waitFor("Binary file — preview not available")
        text("rows.png").assertIsDisplayed()
        save("picture")
    }

    @Test
    fun aRefreshEndsWhileFilesKeepChanging() {
        open()
        openChanges()
        waitFor(BRANCH)
        // As a build does that writes one file after the other: each read finds that something is new again.
        val status = app.cloud.operations.getValue("git.status")
        var count = 0
        app.cloud.operations["git.status"] = { workspace, asked ->
            count++
            status(workspace, asked).also {
                app.cloud.git.write(workspace, SampleChange.new("build/part.txt", "part\n".repeat(count)))
            }
        }
        button("More").performClick()
        tap("Refresh")
        waitWithout("Refresh")
        app.waitUntil { count > 3 }
        app.waitUntil { compose.onAllNodes(hasContentDescription("Refreshing")).fetchSemanticsNodes().isEmpty() }
        waitForLine("6 files")
        val before = count
        app.waitUntil { count > before }
    }

    @Test
    fun aFileInOneLineIsShown() {
        val line = "a,b;".repeat(75_000)
        app.cloud.git.write(running, SampleChange.new("web/app.min.js", line))
        app.cloud.git.write(
            running,
            SampleChange("web/old.min.js", "modified", listOf("@@ -1 +1 @@", "-$line", "+c$line")),
        )
        open()
        openChanges("Changes, 7")
        for ((file, sign) in listOf("app.min.js" to "+", "old.min.js" to "−")) {
            tap(file)
            waitForLine("$sign a,b;a,b;")
            save(file.substringBefore('.') + "-in-one-line")
            compose.assertNoWordIsHuge()
            compose.pressBack()
            waitForLine("7 files")
        }
    }

    @Test
    fun onlyWhatIsInNoCommitIsNotSavedYet() {
        open()
        openChanges()
        tap("Not saved yet")
        waitFor("2 files · +15 −6")
        text("Easing.swift").assertDoesNotExist()
        app.cloud.git.commit(running)
        waitFor("No changes")
        tap("Whole branch")
        waitFor(BRANCH)
    }

    @Test
    fun filesInConflictAreFollowedAfterALookAtTheChanges() {
        val inConflict = mutableListOf("web/first.ts", "web/second.ts")
        app.cloud.github
            .of(running)
            .hasConflicts = true
        app.cloud.operations["git.status"] = { _, _ -> conflicts(inConflict) }
        open()
        openReview()
        waitFor("Workspace status")
        button("Show more").performSemanticsAction(SemanticsActions.Expand)
        waitForLine("first.ts and second.ts were changed on both sides.")
        tap("Files changed")
        waitFor("Changes")
        compose.pressBack()
        waitWithout("Changes")
        waitForLine("first.ts and second.ts were changed on both sides.")

        // The agent repairs one of them.
        inConflict -= "web/first.ts"
        app.cloud.git.write(running, SampleChange.new("web/notes.txt", "Done"))
        waitForLine("second.ts was changed on both sides.")

        // Nobody sees them any more.
        compose.pressBack()
        waitForSession()
        val asked = app.cloud.frames.count { "git.status" in "$it" }
        app.cloud.git.write(running, SampleChange.new("web/more.txt", "Done"))
        compose.mainClock.advanceTimeBy(5_000)
        compose.waitForIdle()
        assertEquals(asked, app.cloud.frames.count { "git.status" in "$it" })
    }

    private fun conflicts(paths: List<String>) =
        buildJsonObject {
            putJsonArray("staged") { }
            putJsonArray("unstaged") { }
            putJsonArray("untracked") { }
            putJsonArray("conflicted") {
                for (path in paths) {
                    addJsonObject {
                        put("path", path)
                        put("status", "conflicted")
                    }
                }
            }
            put("conflictState", "merge")
        }

    // Asleep, or without a network.

    @Test
    fun startWakesTheWorkspaceAndItsChangesAppear() {
        open(asleep, place = "0colors · Asleep")
        openChanges(row = "Changes")
        text("The workspace is asleep").assertIsDisplayed()
        assertFalse(isStartAsked())
        save("asleep")

        tap("Start")
        waitFor("Starting workspace…")
        assertTrue(isStartAsked())
        save("starting")
        waitFor("4 files · +1 −12")
        assertEquals(WorkspaceState.Running, asleep.state)

        // What was read stays, but nobody knows the lines.
        app.cloud.sleep(asleep)
        tap("index.md")
        waitFor("The workspace is asleep")
        save("file-asleep")
        tap("Start")
        waitForLine("[The old menu](old-menu.md)")
        compose.pressBack()
        compose.pressBack()
        waitForSession("0colors")
    }

    @Test
    fun aWorkspaceThatFailedIsStartedFromItsChanges() {
        app.cloud.fail(asleep)
        open(asleep, place = "0colors")
        openChanges(row = "Changes")
        waitFor(compose.activity.getString(SessionR.string.workspace_details_failed_execution_first_boot_failed))
        save("failed")
        tap("Try again")
        waitFor("Starting workspace…")
        assertTrue(isStartAsked())
        waitFor("4 files · +1 −12")
        assertEquals(WorkspaceState.Running, asleep.state)
    }

    @Test
    fun withoutANetworkWhatWasReadStaysAndTheRestComesLater() {
        open()
        openChanges()
        waitFor(BRANCH)
        app.cloud.isOnline = false
        tap(LEAD)
        compose.mainClock.advanceTimeBy(PATIENCE)
        waitFor("Couldn’t load the file")
        save("offline")
        app.cloud.isOnline = true
        waitForLine("easing: .desktop,")

        compose.pressBack()
        text(BRANCH).assertIsDisplayed()
    }

    @Test
    fun aListThatNeverCameSaysSoAndComesOnceThereIsANetwork() {
        open()
        app.waitUntil { app.cloud.isConnected(running) }
        app.cloud.isOnline = false
        openChanges(row = "Changes")
        compose.mainClock.advanceTimeBy(PATIENCE)
        waitFor("Couldn’t load the changes")
        app.cloud.isOnline = true
        waitFor(BRANCH)
    }

    @Test
    fun whoOnlyWatchesIsNotOfferedTheChanges() {
        open(app.cloud.viewOnly, place = "zeros")
        button("More").performClick()
        waitFor("Workspace details")
        line("Changes").assertDoesNotExist()
        save("view-only")
        compose.pressBack()
        waitForSession("zeros")
    }

    // A file of the chat.

    @Test
    fun aFileOfTheChatComesOnceTheWorkspaceIsStarted() {
        app.cloud.say(running.chats.first(), SampleMessages.agent("See [menu-rules.md](${SampleContent.RULES})."))
        app.cloud.sleep(running)
        open(place = "zeros · Asleep")
        waitFor("See menu-rules.md.")
        text("See menu-rules.md.").performFirstLinkClick()
        waitFor("The workspace is asleep")
        text("menu-rules.md").assertIsDisplayed()
        assertFalse(isStartAsked())
        save("chat-asleep")

        tap("Start")
        waitFor("Starting workspace…")
        assertTrue(isStartAsked())
        waitForLine("A row is 44 high")
        text("Starting workspace…").assertDoesNotExist()
        save("chat-awake")
        compose.pressBack()
        waitForSession()
        text("See menu-rules.md.").assertIsDisplayed()
    }

    // The pull request.

    /** The one of a branch that has none yet. */
    private fun allowPullRequest(workspace: SampleWorkspace) {
        val capabilities = workspace.document().getValue("capabilities").jsonObject
        workspace.fields["capabilities"] = JsonObject(capabilities + ("githubPullRequests" to JsonPrimitive(1)))
        app.cloud.github.remove(workspace)
    }

    @Test
    fun switchingBranchChangesTheComparisonAndTheJobTogether() {
        allowPullRequest(running)
        open()
        openChanges()
        waitFor(BRANCH)
        val diff = app.cloud.operations.getValue("git.diff")
        var target: JsonPrimitive? = null
        compose.runOnIdle {
            app.cloud.operations["git.diff"] = { workspace, parameters ->
                target = parameters["base"] as? JsonPrimitive
                diff(workspace, parameters)
            }
            running.fields["github"] =
                buildJsonObject {
                    put("branch", "next")
                    put("baseBranch", "release")
                }
            app.cloud.change(running)
        }
        app.waitUntil { target == JsonPrimitive("release") }
        waitFor(BRANCH)
        waitFor("Create PR")
        save("session-109-switched")
        tap("Create PR")
        app.waitUntil { sent.isNotEmpty() }
        assertTrue("--base 'release' --head 'next'" in sent.single().text)
    }

    private fun holdPullRequestVerification(): CompletableDeferred<Unit> {
        allowPullRequest(running)
        val verifying = CompletableDeferred<Unit>()
        val answer = CompletableDeferred<Unit>()
        val github = app.cloud.routes.getValue(GITHUB)
        app.cloud.routes[GITHUB] = { request ->
            github(request).also {
                if (request.body.text("op") == "gh.repoAccess") {
                    verifying.complete(Unit)
                    answer.await()
                }
            }
        }
        open()
        openChanges()
        waitFor("Create PR")
        tap("Create PR")
        app.waitUntil { verifying.isCompleted }
        return answer
    }

    private fun sleepWithChangesOpen() {
        val home = (app.home.place.value as AccountPlace.Inside).home
        val workspace = checkNotNull(home.currentWorkspace(running.id))
        val changes = checkNotNull(home.workspaces.open(workspace)).changes
        val row = text(LEAD).assertIsDisplayed().fetchSemanticsNode().id
        compose.runOnIdle { app.cloud.sleep(running) }
        app.waitUntil { changes.state.value.wakefulness == Wakefulness.Asleep }
        assertEquals(row, text(LEAD).assertIsDisplayed().fetchSemanticsNode().id)
    }

    @Test
    fun sleepingKeepsTheOpenListUntilTheReviewIsReopened() {
        app.cloud.github
            .of(running)
            .patch =
            "diff --git a/App.kt b/App.kt\n--- a/App.kt\n+++ b/App.kt\n@@ -1 +1 @@\n-old\n+new"
        open()
        button("More").performClick()
        tap("Pull request")
        waitFor("Workspace status")
        button("Show more").performSemanticsAction(SemanticsActions.Expand)
        tap("Files changed")
        waitFor(BRANCH)
        sleepWithChangesOpen()
        tap(LEAD)
        waitFor("The workspace is asleep")
        compose.pressBack()
        text(LEAD).assertIsDisplayed()
        text("App.kt").assertDoesNotExist()
        compose.pressBack()
        waitFor("Workspace status")
        tap("Files changed")
        app.waitUntil { text("App.kt").isDisplayed() }
        text(LEAD).assertDoesNotExist()
        tap("Show saved workspace changes")
        text(LEAD).assertIsDisplayed()
        text("App.kt").assertDoesNotExist()
        assertFalse(isStartAsked())
    }

    @Test
    fun sleepingDuringGitHubVerificationDoesNotCreateAPullRequest() {
        val answer = holdPullRequestVerification()
        sleepWithChangesOpen()
        tap(LEAD)
        waitFor("The workspace is asleep")
        compose.pressBack()
        waitFor(BRANCH)
        answer.complete(Unit)
        waitFor("The repository or branch could not be verified. Try again.")
        waitWithout("Create PR")
        compose.waitForIdle()
        text(BRANCH).assertIsDisplayed()
        assertFalse(isStartAsked())
        assertEquals(0, sent.size)
    }

    @Test
    fun noPullRequestIsOfferedWhileNothingCanBeSent() {
        app.canSend = false
        allowPullRequest(running)
        open()
        openChanges()
        waitFor(BRANCH)
        text("Create PR").assertDoesNotExist()
    }

    @Test
    fun creatingAPullRequestCannotStartAnUnconnectedAgent() {
        allowPullRequest(running)
        running.chats = emptyList()
        app.cloud.routes[OPTIONS] = { noAgents(running.id) }
        open(place = "zeros")
        app.waitUntil { button("More").isDisplayed() }
        openChanges()
        waitFor("Create PR")
        tap("Create PR")
        app.waitUntil { sent.isNotEmpty() || isThere("Couldn’t give it to the agent") }
        assertEquals(0, sent.size)
    }

    @Test
    fun thePullRequestIsAMessageOfTheSessionOnScreen() {
        val chat = running.chats[2]
        allowPullRequest(running)
        app.cloud.github.isConnected = false
        open()
        tapSession(chat)
        openChanges()
        waitFor("Create PR")
        save("create")
        tap("Create PR")
        waitFor("Connect GitHub to create this pull request")
        assertEquals(0, sent.size)

        app.cloud.github.isConnected = true
        tap("Create PR")
        waitForSession("zeros · ${chat.title}")
        waitFor("Create a PR")
        app.waitUntil { sent.isNotEmpty() && chat.state == LiveState.Working }
        waitWithout(BRANCH)
        text("Create a PR").assertIsDisplayed()
        save("created")
        val message = sent.single()
        assertEquals(chat.id, message.chat.id)
        assertTrue(message.text, "There are 2 uncommitted changes." in message.text)
        // Only the agent needs to read all of it.
        line("There are 2 uncommitted changes.").assertDoesNotExist()
    }

    @Test
    fun theMessageGoesToTheSessionThatAskedWhereverThePersonIsByThen() {
        val (asks, other) = running.chats
        val answer = holdPullRequestVerification()
        compose.pressBack()
        waitWithout(BRANCH)
        tapSession(other)
        button("More").performClick()
        waitFor("Changes, 5")

        answer.complete(Unit)
        app.waitUntil { sent.isNotEmpty() }
        assertEquals(asks.id, sent.single().chat.id)
        text("Changes, 5").assertIsDisplayed()
        compose.pressBack()
        waitWithout("Changes, 5")
        text("Create a PR").assertDoesNotExist()
        tapSession(asks)
        waitFor("Create a PR")
    }

    private fun tapSession(chat: SampleChat) {
        tap(running.name)
        waitFor("All chats")
        compose.onNode(hasText(chat.title) and SemanticsMatcher.keyIsDefined(Selected)).performClick()
        waitWithout("All chats")
        waitForSession("zeros · ${chat.title}")
    }

    // The end of a turn.

    @Test
    fun theStepsOfATurnLeadToItsOwnChanges() {
        val chat = running.chats.first()
        open()
        waitFor("Edited 5 files")
        val inChat = hasAnyAncestor(hasScrollToIndexAction())
        compose.onNode(inChat and hasText("Edited 5 files") and hasText("+149 −105")).assertIsDisplayed()
        waitForLine("#412")
        line("#412").assertIsDisplayed()
        compose.onNode(inChat and hasText("#412", substring = true)).assertDoesNotExist()
        save("turn-in-chat")
        tap("Edited 5 files")
        waitFor("OldEasingTests.swift")
        line("#412").assertDoesNotExist()
        tap("OldEasingTests.swift")
        waitForLine("final class OldEasingTests")
        compose.pressBack()
        waitFor(BRANCH)
        text("This turn").assertIsSelected()
        save("turn")
        compose.pressBack()
        waitForSession()

        app.cloud.say(
            chat,
            SampleMessages.person("and what do the tests say?"),
            SampleMessages.agent("One was missing."),
        )
        app.cloud.git.endTurn(chat, listOf(SampleChanges.redesign.last()))
        waitFor("Edited 1 file")
        save("turns-in-chat")
        tap("Edited 1 file")
        waitFor("OldEasingTests.swift")
        text(LEAD).assertDoesNotExist()
        tap("OldEasingTests.swift")
        waitForLine("final class OldEasingTests")
        assertTrue(app.cloud.frames.any { "turns.diff" in "$it" })
        compose.pressBack()
        waitFor("1 file · +0 −3")
        text("This turn").assertIsSelected()
        tap("Whole branch")
        waitFor(BRANCH)
        compose.pressBack()
        waitForSession()

        openChanges()
        waitFor("This turn")
        text("Whole branch").assertIsSelected()
        tap("This turn")
        waitFor("1 file · +0 −3")
    }

    private fun openEarlierPatch(restore: StateRestorationTester) {
        val chat = running.chats.first()

        fun edit(
            name: String,
            text: String,
        ) = SampleChange(name, "modified", listOf("@@ -1 +1 @@", "-before", "+$text"))
        app.cloud.say(chat, SampleMessages.person("Fix the label"), SampleMessages.agent("Fixed."))
        app.cloud.git.endTurn(chat, listOf(edit("mobile/Label.kt", "first label")))
        app.cloud.say(chat, SampleMessages.person("Update both"), SampleMessages.agent("Done."))
        app.cloud.git.endTurn(chat, listOf(edit("mobile/Label.kt", "second label"), edit("tools/Label.kt", "other")))
        app.start(restore)
        waitForHome()
        tap(running.name)
        waitFor("Edited 1 file")
        tap("Edited 1 file")
        waitFor("Label.kt")
        tap("Label.kt")
        waitForLine("first label")
    }

    @Test
    fun aRestoredTurnFileKeepsItsOwnPatchAndBackStack() {
        val restore = StateRestorationTester(compose)
        openEarlierPatch(restore)
        app.restorePhone(restore)
        app.waitUntil { isThere("first label", true) || isThere("Whole branch") }
        line("first label").assertIsDisplayed()
        line("second label").assertDoesNotExist()
        save("restored-turn-file")
        compose.pressBack()
        waitFor("1 file · +1 −1")
        text("This turn").assertIsSelected()
        compose.pressBack()
        waitForSession()
    }

    @Test
    fun aTurnOutsideSavedHistoryCanBeRetriedAfterGoingOffline() {
        val restore = StateRestorationTester(compose)
        openEarlierPatch(restore)
        val account = AccountKey("alpha", SampleAccount.ID)
        val workspace = WorkspaceAddress(Placement.Cloud, SampleAccount.ORGANIZATION, running.id)
        val address = ChatAddress(workspace, running.chats.first().id)
        app.resetPhone(restore) {
            // Only the last turn fit on the phone.
            runBlocking {
                val saved = checkNotNull(app.store.transcript(account, address))
                val tail = saved.copy(messages = saved.messages.takeLast(2), opening = null)
                app.store.save(account, address, tail, saved)
            }
            app.cloud.isOnline = false
        }
        app.waitUntil { isThere("Couldn’t load the file") || isThere("zeros · Working rows") }
        text("Couldn’t load the file").assertIsDisplayed()
        button("Back").assertIsDisplayed()
        save("turn-file-offline")
        app.cloud.isOnline = true
        tap("Try again")
        waitForLine("first label")
        line("second label").assertDoesNotExist()
        compose.pressBack()
        waitFor("1 file · +1 −1")
        text("This turn").assertIsSelected()
    }

    @Test
    fun mixedTurnFilesKeepOnlyTheCountsWeKnow() {
        val chat = running.chats.first()
        val question = SampleMessages.person("Update the assets", turn = "completed")
        val files =
            listOf(
                SampleChange("notes.txt", "modified", listOf("@@ -1 +1 @@", "-old", "+new")).summary(),
                SampleChange("image.png", "added", emptyList()).summary().minus("binary").let(::JsonObject),
                JsonObject(SampleChange("large", "added", emptyList()).summary() + ("tooLarge" to JsonPrimitive(true))),
            )
        val opening =
            SampleMessage(question.id, question.kind) { at ->
                val payload = question.payload(at)
                val summary = payload.getValue("turnSummary").jsonObject + ("files" to JsonArray(files))
                JsonObject(payload + ("turnSummary" to JsonObject(summary)))
            }
        app.cloud.say(chat, opening, SampleMessages.agent("Updated."))
        open()
        waitFor("Edited 3 files")
        compose.onNode(hasText("Edited 3 files") and hasText("+1 −1")).assertDoesNotExist()
        tap("Edited 3 files")
        waitFor("large")
        text("+0 −0").assertDoesNotExist()
        text("+1 −1").assertIsDisplayed()
        save("turn-file-counts")
        tap("large")
        waitFor("File too large to preview")
        text("No textual changes").assertDoesNotExist()
        assertFalse(app.cloud.frames.any { "turns.diff" in "$it" })
    }

    @Test
    fun turnFilesWithTheSameNameKeepTheirProjectAndTurnAfterReload() {
        val chat = running.chats.first()
        val paths = listOf("mobile", "tools")
        val files = paths.map { SampleChange("$it/Item.kt", "modified", listOf("@@ -1 +1 @@", "-old", "+$it edit")) }
        app.cloud.git.endTurn(chat, files)
        app.cloud.say(chat, SampleMessages.person("Another edit"), SampleMessages.agent("Ready."))
        app.cloud.git.endTurn(
            chat,
            listOf(SampleChange("tools/Item.kt", "modified", listOf("@@ -1 +1 @@", "-old", "+later"))),
        )
        open()
        repeat(2) { attempt ->
            if (attempt > 0) {
                app.resetPhone()
                waitForHome()
                tap(running.name)
                waitForSession()
            }
            waitFor("Edited 2 files")
            tap("Edited 2 files")
            waitFor("tools")
            compose.onAllNodes(hasText("Item.kt"))[1].performClick()
            waitForLine("tools edit")
            line("mobile edit").assertDoesNotExist()
            text("later").assertDoesNotExist()
            compose.pressBack()
            waitFor("This turn")
            compose.pressBack()
            waitForSession()
        }
    }

    @Test
    fun workspaceDetailsStillOpensTheReview() {
        open()
        openReview()
        waitFor("Workspace status")
        text("zeros · Working rows").assertDoesNotExist()
        compose.pressBack()
        waitForSession()
        text("Edited 5 files").assertIsDisplayed()
    }

    @Test
    fun aTurnWithThousandsOfFilesOpensAtTheFirstFolder() {
        val files =
            List(
                3_000,
            ) { SampleChange("web/part-${it % 50}/file-$it.ts", "modified", listOf("@@ -1 +1 @@", "-a", "+b")) }
        app.cloud.git.endTurn(running.chats.first(), files)
        open()
        waitFor("Edited 3000 files")
        compose.onNode(hasText("Edited 3000 files") and hasText("+3000 −3000")).performClick()
        waitFor("web/part-0")
        text("file-0.ts").assertIsDisplayed()
    }

    @Test
    fun turnFilesFollowAccessWhileTheSheetIsOpen() {
        open()
        waitFor("Edited 5 files")
        tap("Edited 5 files")
        val file = hasText(LEAD)
        app.waitUntil { compose.onNode(file and hasClickAction()).isDisplayed() }
        compose.runOnIdle {
            running.canWrite = false
            app.cloud.change(running)
        }
        app.waitUntil { compose.onNode(file and !hasClickAction()).isDisplayed() }
        compose.runOnIdle {
            running.canWrite = true
            app.cloud.change(running)
        }
        app.waitUntil { compose.onNode(file and hasClickAction()).isDisplayed() }
        tap(LEAD)
        waitForLine("easing: .desktop,")
    }

    @Test
    fun aTurnFileWaitsForStartWhenTheWorkspaceSleeps() {
        app.cloud.sleep(running)
        open(place = "zeros · Asleep")
        waitFor("Edited 5 files")
        tap("Edited 5 files")
        waitFor(LEAD)
        tap(LEAD)
        waitFor("The workspace is asleep")
        assertFalse(isStartAsked())
        tap("Start")
        waitFor("Starting workspace…")
        waitForLine("easing: .desktop,")
        assertTrue(app.cloud.frames.any { "turns.diff" in "$it" })
    }

    @Test
    fun theTurnOfAColleagueShowsItsFilesAndNoMore() {
        app.cloud.git.endTurn(
            app.cloud.viewOnly.chats
                .first(),
            SampleChanges.redesign,
        )
        open(app.cloud.viewOnly, place = "zeros")
        waitFor("Edited 5 files")
        tap("Edited 5 files")
        waitFor(LEAD)
        text(LEAD).assertHasNoClickAction()
        text("Whole branch").assertDoesNotExist()
        save("view-only-turn")
        compose.pressBack()
        waitForSession("zeros")
    }

    private companion object {
        const val GITHUB = "POST /v1/cloud-v2/workspaces/{id}/github"

        /** In milliseconds, longer than the app waits for a connection. */
        const val PATIENCE = 11_000L
    }
}
