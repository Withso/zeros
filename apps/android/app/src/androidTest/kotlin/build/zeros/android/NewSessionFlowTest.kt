package build.zeros.android

import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleCreation
import build.zeros.android.cloud.SampleProject
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.session.composer.FakeEars
import build.zeros.android.session.composer.FakeWindows
import build.zeros.android.session.composer.OtherApp
import build.zeros.composer.voice.Heard
import build.zeros.core.composer.AgentChoice
import build.zeros.core.create.CreateDraft
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class NewSessionFlowTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)
    private val setup = SampleCreation()
    private val words = "Review the changes"
    private val placeholder = "Plan, ask, build…"

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private fun text(value: String) = compose.onNodeWithText(value)

    private fun button(value: String) = compose.onNodeWithContentDescription(value)

    private fun field() = compose.onNode(hasSetTextAction())

    private fun tap(value: String) {
        compose.onNodeWithText(value, substring = value in setOf("Project", "Start from", "Model")).performClick()
    }

    private fun start() {
        setup.install(app.cloud)
        app.start()
        app.waitUntil { text(placeholder).isDisplayed() }
    }

    private fun open() {
        start()
        tap(placeholder)
        app.waitUntil { field().isDisplayed() }
        text("New session").assertIsDisplayed()
        field().performTextInput(words)
    }

    private fun ready() {
        app.waitUntil { text("Library").isDisplayed() }
        app.waitUntil {
            compose.onAllNodes(hasContentDescription("Send") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
        }
        button("Send").assertIsEnabled()
    }

    @Test
    fun openFromHome() {
        open()
        ready()
        tap("Library")
        compose.pressBack()
        text("Project, Library").assertIsDisplayed()
        compose.pressBack()
        field().assertTextContains(words)
        compose.pressBack()
        tap(words)
        field().assertTextContains(words)
    }

    @Test
    fun projectAndBranchSurviveRestart() {
        setup.projects += SampleProject("Mobile", listOf("sample/android", "sample/api"))
        open()
        button("Send").assertIsNotEnabled()
        tap("Choose project")
        tap("Mobile")
        tap("Mobile")
        tap("Start from")
        tap("android")
        tap("next")
        text("next").assertIsDisplayed()
        compose.pressBack()
        button("Close").performClick()
        app.waitUntil { text(words).isDisplayed() }
        app.resetPhone()
        app.waitUntil { text(words).isDisplayed() }
        tap(words)
        app.waitUntil { text("Mobile").isDisplayed() }
        tap("Mobile")
        tap("Start from")
        text("next").assertIsDisplayed()
    }

    @Test
    fun sendIncludesTheLastEditAndChoicesWhileSaving() {
        val accepted = mutableListOf<CreateDraft>()
        setup.submit = { _, draft, hold ->
            assertFalse(hold)
            accepted += draft
            null
        }
        open()
        ready()
        val gate = CompletableDeferred<Unit>()
        app.store.creations.beforeWrite = { gate.await() }
        tap("Library")
        tap("Start from")
        tap("next")
        tap("Library · next")
        tap("Model")
        text("Full access").assertDoesNotExist()
        text("Plan").assertDoesNotExist()
        tap("Sonnet 5.6")
        field().performTextInput(" today")
        button("Send").performSemanticsAction(SemanticsActions.OnClick) { tap ->
            assertTrue(tap())
            assertTrue(tap())
        }
        compose.onNodeWithContentDescription("Send", useUnmergedTree = true).assertIsNotEnabled()
        gate.complete(Unit)
        app.waitUntil { accepted.isNotEmpty() }
        val draft = accepted.single()
        assertEquals("$words today", draft.field.words.text)
        assertEquals(
            "next",
            draft.starts.values
                .single()
                .branch,
        )
        assertEquals("claude-sonnet-5-6", draft.field.choice?.model)
        assertEquals(AgentChoice.FULL, draft.field.choice?.permissionMode)
        field().assertTextContains("$words today")
    }

    @Test
    fun holdKeepsTheWordsAndContinuesOnlyALocalPull() {
        val accepted = mutableListOf<Pair<CreateDraft, Boolean>>()
        setup.submit = { _, draft, hold ->
            accepted += draft to hold
            null
        }
        setup.fork = "Outside"
        open()
        ready()
        tap("Library")
        tap("Start from")
        tap("Pull requests")
        text("Outside").assertDoesNotExist()
        text("Pull requests from forks aren’t supported yet.").assertIsDisplayed()
        tap("Update search")
        text("Library · #214").assertIsDisplayed()
        button("Send").performSemanticsAction(SemanticsActions.OnLongClick)
        tap("Create without sending")
        app.waitUntil { accepted.isNotEmpty() }
        val (draft, hold) = accepted.single()
        assertEquals(true, hold)
        assertEquals(
            214,
            draft.starts.values
                .single()
                .number,
        )
        assertEquals(words, draft.field.words.text)
    }

    @Test
    fun deniedRepositoryDisablesTheWholeProject() {
        setup.projects += SampleProject("Mobile", listOf("sample/android", "sample/api"))
        setup.denied = "sample/api"
        open()
        tap("Choose project")
        app.waitUntil { text("Mobile, No access to api").isDisplayed() }
        text("Mobile, No access to api").assertIsNotEnabled()
        tap("All projects")
        text("Mobile").assertIsNotEnabled()
        field().performTextInput("absent")
        text("No project found.").assertIsDisplayed()
        button("Clear").performClick()
        tap("Library")
        field().assertTextContains(words)
    }

    @Test
    fun aFullBranchPageOffersTheTypedNameAndKeepsItUntilRefused() {
        setup.branches = List(100) { "topic-$it" }
        setup.submit = { owner, draft, hold -> owner.submit(draft, hold) }
        app.cloud.routes["POST /v1/cloud-v2/workspaces"] = { throw SampleRefusal(404, "repository_branch_not_found") }
        open()
        ready()
        tap("Library")
        tap("Start from")
        field().performTextInput("missing")
        compose.onNode(hasText("missing") and !hasSetTextAction()).performClick()
        text("Library · missing").assertIsDisplayed()
        button("Send").performClick()
        app.waitUntil { !field().isDisplayed() && text(words).isDisplayed() }
        tap(words)
        app.waitUntil { text("Pick another").isDisplayed() }
        button("Send").assertIsNotEnabled()
        tap("Pick another")
        text("Branches").assertIsDisplayed()
    }

    @Test
    fun firstWorkspaceOnlyOffersConnectedModels() {
        app.cloud.workspaces.clear()
        open()
        ready()
        tap("Library")
        tap("Model")
        text("Opus 5.5").assertIsDisplayed()
        text("Effort").assertDoesNotExist()
        text("Fast").assertDoesNotExist()
        text("Full access").assertDoesNotExist()
        tap("Claude Code")
        text("Codex").assertDoesNotExist()
    }

    @Test
    fun removingTheProjectNeverSubstitutesTheOnlyOtherProject() {
        open()
        ready()
        button("Close").performClick()
        setup.projects = listOf(SampleProject("Other"))
        tap(words)
        app.waitUntil { text("Choose project").isDisplayed() }
        field().assertTextContains(words)
        button("Send").assertIsNotEnabled()
        button("Close").performClick()
        tap(words)
        tap("Choose project")
        tap("Other")
        field().assertTextContains(words)
    }

    @Test
    fun choosingAnOlderProjectChecksAccessAgain() {
        setup.projects += List(10) { SampleProject("Folder$it") }
        open()
        tap("Choose project")
        tap("All projects")
        field().performTextInput("Folder9")
        setup.denied = "sample/folder9"
        compose.onNode(hasText("Folder9") and !hasSetTextAction()).performClick()
        app.waitUntil { text("Choose project").isDisplayed() }
        button("Send").assertIsNotEnabled()
        field().assertTextContains(words)
    }

    private fun memberships(readOnly: Boolean = false) {
        val team = "44444444-4444-4444-8444-444444444444"
        val route = "GET /v1/cloud-v2/workspaces"
        val list = app.cloud.routes.getValue(route)
        app.cloud.routes[route] = { request ->
            val response = list(request)
            if (request.query["organizationId"] == team) {
                JsonObject(response + ("workspaces" to JsonArray(emptyList())))
            } else {
                response
            }
        }
        val response = SampleAccount.me(team)
        val organizations = response.getValue("organizations").jsonArray
        val first = organizations.first().jsonObject
        val other = organizations.last().jsonObject
        val seat = if (readOnly) "free" else "pro"
        val rows =
            listOf(
                JsonObject(first + ("seat" to JsonPrimitive(seat))),
                JsonObject(other + ("name" to JsonPrimitive("Team"))),
            )
        app.cloud.routes["GET /v1/me"] = { JsonObject(response + ("organizations" to JsonArray(rows))) }
    }

    @Test
    fun draftsFollowTheOrganization() {
        memberships()
        open()
        ready()
        button("Close").performClick()
        button("Account and organization").performClick()
        tap("Team")
        app.waitUntil { text(placeholder).isDisplayed() }
        tap(placeholder)
        field().performTextInput("Look at the library")
        button("Close").performClick()
        button("Account and organization").performClick()
        tap("Zeros")
        app.waitUntil { text(words).isDisplayed() }
        tap(words)
        field().assertTextContains(words)
    }

    @Test
    fun aReadOnlyAccountHasNoEntryPoint() {
        memberships(readOnly = true)
        setup.install(app.cloud)
        app.start()
        app.waitUntil { text(app.cloud.running.name).isDisplayed() }
        text(placeholder).assertDoesNotExist()
        button("Dictate").assertDoesNotExist()
    }

    @Test
    fun failedRefreshKeepsTheConfirmedSelection() {
        open()
        ready()
        button("Close").performClick()
        app.cloud.routes[SampleCreation.PROJECTS] = { throw SampleRefusal(503, "unavailable") }
        tap(words)
        ready()
        field().assertTextContains(words)
    }

    @Test
    fun microphoneInsertsWithoutSending() {
        val ears = FakeEars()
        setup.windows = FakeWindows(compose.activity).apply { allows = true }
        setup.ears = ears
        start()
        button("Dictate").performClick()
        ears.hear(Heard.Ready, Heard.Words(words, true))
        app.waitUntil { button("Done").isDisplayed() }
        button("Done").performClick()
        app.waitUntil { field().isDisplayed() }
        field().assertTextContains(words)
    }

    @Test
    fun missingLocalFileBlocksSendingAfterRestart() {
        val other = OtherApp(compose.activity.cacheDir)
        app.resolver = other.resolver
        val file = other.offer("Notes".toByteArray(), "notes.txt", "text/plain")
        setup.windows = FakeWindows(compose.activity).apply { chosen = listOf(file.uri) }
        open()
        ready()
        button("Add photos or files").performClick()
        tap("Files")
        val folder = compose.activity.noBackupFilesDir.resolve("accounts/sample")
        app.waitUntil { folder.walk().any { it.name == "notes.txt" && it.length() > 0 } }
        app.waitUntil {
            compose
                .onAllNodes(
                    hasContentDescription("Send") and isEnabled(),
                ).fetchSemanticsNodes()
                .isNotEmpty()
        }
        button("Close").performClick()
        app.resetPhone {
            folder.walk().first { it.name == "notes.txt" }.delete()
        }
        app.waitUntil { text(words).isDisplayed() }
        tap(words)
        app.waitUntil { text("Not found").isDisplayed() }
        button("Send").assertIsNotEnabled()
        field().assertTextContains(words)
    }
}
