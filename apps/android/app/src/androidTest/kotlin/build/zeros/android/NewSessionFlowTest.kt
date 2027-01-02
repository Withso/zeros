package build.zeros.android

import android.content.ComponentCallbacks2.TRIM_MEMORY_BACKGROUND
import android.os.SystemClock
import android.view.InputDevice
import android.view.KeyEvent
import android.view.ViewConfiguration
import android.view.inputmethod.EditorInfo
import androidx.activity.ComponentActivity
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.PixelMap
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performMouseInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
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
import org.junit.Assert.assertNotEquals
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
    fun clearedMemoryKeepsWhatTheKeyboardTypes() {
        open()
        val keyboard =
            compose.runOnUiThread {
                val view =
                    checkNotNull(
                        compose.activity.window.decorView
                            .findFocus(),
                    )
                checkNotNull(view.onCreateInputConnection(EditorInfo()))
            }

        fun type(text: String) {
            compose.runOnUiThread { keyboard.commitText(text, 1) }
            compose.waitForIdle()
        }
        type(" on")
        compose.runOnUiThread {
            compose.activity.onTrimMemory(TRIM_MEMORY_BACKGROUND)
            compose.activity.application.onTrimMemory(TRIM_MEMORY_BACKGROUND)
        }
        type(" this")
        type(" branch")
        field().assertTextContains("$words on this branch")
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
        text("Effort").assertIsDisplayed()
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
    fun largeTextOnASmallPhoneKeepsSearchResultsWithinReach() {
        app.screenSize = DpSize(320.dp, 640.dp)
        app.fontScale = 2f
        open()
        ready()
        app.keyboard = 260.dp
        field().performTextInput(" " + "word".repeat(1024))
        button("Send").assertIsDisplayed()
        tap("Library")
        app.keyboard = 0.dp
        tap("Start from")
        field().performTextInput("nex")
        app.keyboard = 260.dp
        text("next").assertIsDisplayed()
        tap("next")
        text("Library · next").assertIsDisplayed()
        field().assertTextContains(words, substring = true)
        button("Send").assertIsDisplayed()
    }

    @Test
    fun focusedSearchHasAnAccessibleDismissAction() {
        open()
        ready()
        tap("Library")
        tap("Start from")
        field().performTextInput("next")
        button("Close").assertDoesNotExist()
        text("Start from").performSemanticsAction(SemanticsActions.Dismiss)
        field().assertTextContains(words)
    }

    @Test
    fun nestedBranchSearchReturnsToTheSourceBeforeLeaving() {
        open()
        ready()
        tap("Library")
        tap("Start from")
        tap("Merge into")
        button("Back").assertIsDisplayed()
        text("Merge into").assertIsDisplayed()
        field().performClick()
        app.keyboard = 260.dp
        field().performTextInput("missing")
        field().assertIsFocused()
        text("No branch found.").assertIsDisplayed()
        compose.pressBack()
        app.keyboard = 0.dp
        button("Back").assertIsDisplayed()
        text("Merge into").assertIsDisplayed()
        button("Back").performClick()
        text("Branches").assertIsDisplayed()
        compose.pressBack()
        field().assertTextContains(words)
    }

    @OptIn(ExperimentalTestApi::class)
    @Test
    fun sourceTabsKeepFeedbackInsideThePillAndAcceptEdgeTaps() {
        open()
        ready()
        tap("Library")
        tap("Start from")
        text("Branches").assertIsSelected()
        val tabs = listOf("Pull requests", "Branches")
        val inset = with(compose.density) { 2.dp.roundToPx() }
        val corner = with(compose.density) { 11.dp.roundToPx() }
        val inside = with(compose.density) { 8.dp.roundToPx() }

        fun checkEdges(
            idle: PixelMap,
            active: PixelMap,
        ) {
            assertEquals(idle[idle.width / 2, inset], active[active.width / 2, inset])
            assertEquals(idle[inset, corner], active[inset, corner])
        }

        // Compare both hover states before a touch ripple can affect the baseline.
        val resting = tabs.associateWith { text(it).assertHeightIsAtLeast(48.dp).captureToImage().toPixelMap() }
        for (name in tabs) {
            val tab = text(name)
            val idle = resting.getValue(name)
            tab.performMouseInput { enter(center) }
            try {
                compose.mainClock.advanceTimeByFrame()
                val hovered = tab.captureToImage().toPixelMap()
                checkEdges(idle, hovered)
                assertNotEquals(name, idle[inside, idle.height / 2], hovered[inside, hovered.height / 2])
            } finally {
                tab.performMouseInput { exit() }
            }
        }
        for (name in tabs) {
            val tab = text(name)
            tab.performTouchInput { down(Offset(center.x, 2.dp.toPx())) }
            try {
                compose.mainClock.advanceTimeBy(ViewConfiguration.getLongPressTimeout().toLong())
                checkEdges(resting.getValue(name), tab.captureToImage().toPixelMap())
            } finally {
                tab.performTouchInput { up() }
            }
            tab.assertIsSelected()
        }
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
        val route = "POST /v1/cloud-v2/organizations/{id}/cloud-projects/{id}/warm"
        val warm = app.cloud.routes.getValue(route)
        val checked = mutableSetOf<String>()
        var refusal: String? = null
        app.cloud.routes[route] = {
            checked += it.ids.last()
            try {
                warm(it)
            } catch (failure: SampleRefusal) {
                refusal = failure.code
                throw failure
            }
        }
        compose.onNode(hasText("Folder9") and !hasSetTextAction()).performClick()
        app.waitUntil { text("Your GitHub access doesn’t include folder9.").isDisplayed() }
        text("Folder9").assertIsDisplayed()
        button("Send").assertIsNotEnabled()
        field().assertTextContains(words)
        setup.denied = null
        button("Close").performClick()
        tap(words)
        app.waitUntil { text("Choose project").isDisplayed() }
        button("Send").assertIsNotEnabled()
        tap("Choose project")
        tap("All projects")
        field().performTextInput("Folder9")
        val row = hasText("Folder9") and !hasSetTextAction()
        compose.waitForIdle()
        compose.onNode(row).assertIsEnabled().performClick()
        text("Folder9").assertIsDisplayed()
        button("Send").assertIsEnabled()
        assertFalse(setup.projects[9].id in checked)
        assertEquals("github_cloud_access_denied", refusal)
    }

    @Test
    fun coveredFieldCannotSubmitUntilAnActionIsChosen() {
        val accepted = mutableListOf<Boolean>()
        setup.submit = { _, _, hold ->
            accepted += hold
            null
        }
        open()
        ready()
        val send = checkNotNull(button("Send").fetchSemanticsNode().config[SemanticsActions.OnClick].action)
        val keyboard =
            InputDevice
                .getDeviceIds()
                .asSequence()
                .mapNotNull { InputDevice.getDevice(it) }
                .firstOrNull { !it.isVirtual && it.supportsSource(InputDevice.SOURCE_KEYBOARD) }

        fun trySend() {
            compose.runOnIdle {
                if (keyboard != null) {
                    for (action in listOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) {
                        val now = SystemClock.uptimeMillis()
                        compose.activity.window.decorView.dispatchKeyEvent(
                            KeyEvent(now, now, action, KeyEvent.KEYCODE_ENTER, 0, 0, keyboard.id, 0),
                        )
                    }
                }
                send()
            }
            compose.waitForIdle()
            assertTrue(accepted.isEmpty())
        }
        tap("Library")
        trySend()
        tap("Model")
        text("Effort").assertIsDisplayed()
        trySend()
        tap("Sonnet 5.6")
        tap("Library")
        tap("Start from")
        text("Branches").assertIsDisplayed()
        trySend()
        tap("next")
        button("Add photos or files").performClick()
        text("Files").assertIsDisplayed()
        trySend()
        compose.pressBack()
        if (text("Files").isDisplayed()) compose.pressBack()
        button("Send").performSemanticsAction(SemanticsActions.OnLongClick)
        text("Create without sending").assertIsDisplayed()
        trySend()
        tap("Create without sending")
        app.waitUntil { accepted.isNotEmpty() }
        assertEquals(listOf(true), accepted)
    }

    private fun sendWhileRefreshing(
        hold: Boolean,
        change: (SampleProject) -> Unit,
    ): List<Pair<CreateDraft, Boolean>> {
        val accepted = mutableListOf<Pair<CreateDraft, Boolean>>()
        setup.submit = { _, draft, held ->
            accepted += draft to held
            null
        }
        open()
        ready()
        button("Close").performClick()
        val catalog = CompletableDeferred<Unit>()
        val read = app.cloud.routes.getValue(SampleCreation.PROJECTS)
        app.cloud.routes[SampleCreation.PROJECTS] = {
            catalog.await()
            read(it)
        }
        tap(words)
        ready()
        val saving = CompletableDeferred<Unit>()
        val write = CompletableDeferred<Unit>()
        app.store.creations.beforeWrite = {
            saving.complete(Unit)
            write.await()
        }
        try {
            if (hold) {
                button("Send").performSemanticsAction(SemanticsActions.OnLongClick)
                tap("Create without sending")
            } else {
                button("Send").performClick()
            }
            app.waitUntil { saving.isCompleted }
            change(setup.projects.single())
            catalog.complete(Unit)
            compose.waitForIdle()
        } finally {
            write.complete(Unit)
        }
        app.waitUntil { field().isDisplayed() }
        field().assertTextContains(words)
        return accepted
    }

    @Test
    fun copyProgressKeepsTheSendInFlight() {
        val (draft, held) = sendWhileRefreshing(false) { it.readyCopy = "building" }.single()
        assertFalse(held)
        assertEquals(words, draft.field.words.text)
        assertEquals("Library", draft.project?.name)
    }

    @Test
    fun copyProgressKeepsTheHeldActionInFlight() {
        val (draft, held) = sendWhileRefreshing(true) { it.readyCopy = "building" }.single()
        assertTrue(held)
        assertEquals(words, draft.field.words.text)
    }

    @Test
    fun changedDefaultStopsTheSendInFlight() {
        assertTrue(sendWhileRefreshing(false) { it.defaultBranch = "next" }.isEmpty())
        text("Choose project").assertIsDisplayed()
        button("Send").assertIsNotEnabled()
    }

    @Test
    fun revokedAccessStopsTheHeldActionInFlight() {
        assertTrue(
            sendWhileRefreshing(true) {
                it.readyCopy = "building"
                setup.denied = "sample/library"
            }.isEmpty(),
        )
        text("Library").assertIsDisplayed()
        text("Your GitHub access doesn’t include library.").assertIsDisplayed()
        button("Send").assertIsNotEnabled()
    }

    @Test
    fun copyProgressKeepsARefusedBranchUntilTheUserPicksAnother() {
        setup.submit = { owner, draft, hold -> owner.submit(draft, hold) }
        app.cloud.routes["POST /v1/cloud-v2/workspaces"] = { throw SampleRefusal(404, "repository_branch_not_found") }
        open()
        ready()
        tap("Library")
        tap("Start from")
        tap("next")
        button("Send").performClick()
        app.waitUntil { !field().isDisplayed() && text(words).isDisplayed() }
        tap(words)
        app.waitUntil { text("Pick another").isDisplayed() }
        button("Close").performClick()
        setup.projects.single().readyCopy = "building"
        tap(words)
        text("Library · next").assertIsDisplayed()
        button("Send").assertIsNotEnabled()
        field().performTextInput(" again")
        button("Close").performClick()
        app.resetPhone()
        app.waitUntil { text("$words again").isDisplayed() }
        tap("$words again")
        app.waitUntil { text("Pick another").isDisplayed() }
        button("Send").assertIsNotEnabled()
        tap("Pick another")
        tap("release")
        text("Library · release").assertIsDisplayed()
        button("Send").assertIsEnabled()
    }

    @Test
    fun theFirstRecentProjectLeadsTheShortList() {
        setup.projects += List(10) { SampleProject("Folder$it") }
        setup.submit = { owner, draft, hold -> owner.submit(draft, hold) }
        app.cloud.routes["POST /v1/cloud-v2/workspaces"] = { throw SampleRefusal(404, "repository_branch_not_found") }
        open()
        tap("Choose project")
        tap("All projects")
        field().performTextInput("Folder9")
        compose.onNode(hasText("Folder9") and !hasSetTextAction()).performClick()
        button("Send").performClick()
        app.waitUntil { !field().isDisplayed() && text(words).isDisplayed() }
        tap(words)
        tap("Folder9")
        tap("Project")
        text("Folder9").assertIsDisplayed()
        text("Library").assertIsDisplayed()
        text("Folder6").assertDoesNotExist()
    }

    @Test
    fun projectLoadFailureOffersRetryInTheOpenPicker() {
        setup.install(app.cloud)
        val load = app.cloud.routes.getValue(SampleCreation.PROJECTS)
        val gate = CompletableDeferred<Unit>()
        app.cloud.routes[SampleCreation.PROJECTS] = {
            gate.await()
            throw SampleRefusal(503, "unavailable")
        }
        app.start()
        app.waitUntil { text(placeholder).isDisplayed() }
        tap(placeholder)
        app.waitUntil { field().isDisplayed() }
        field().performTextInput(words)
        tap("Choose project")
        button("Loading projects").assertExists()
        app.cloud.routes[SampleCreation.PROJECTS] = load
        gate.complete(Unit)
        compose.waitForIdle()
        text("Couldn’t load projects.").assertIsDisplayed()
        tap("Try again")
        app.waitUntil { text("Library").isDisplayed() }
        tap("Library")
        ready()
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
    fun anOpenSourcePickerCannotApplyToAnotherRepository() {
        open()
        ready()
        button("Close").performClick()
        val gate = CompletableDeferred<Unit>()
        val original = app.cloud.routes.getValue(SampleCreation.PROJECTS)
        app.cloud.routes[SampleCreation.PROJECTS] = {
            gate.await()
            original(it)
        }
        tap(words)
        tap("Library")
        tap("Start from")
        text("next").assertIsDisplayed()
        setup.projects.single().repos = listOf("sample/another")
        gate.complete(Unit)
        app.waitUntil { text("Choose project").isDisplayed() }
        text("next").assertDoesNotExist()
        button("Send").assertIsNotEnabled()
        field().assertTextContains(words)
    }

    @Test
    fun openingSettingsRefreshesAccessToTheSelection() {
        open()
        ready()
        setup.denied = "sample/library"
        tap("Library")
        app.waitUntil { text("Library, No access to library").isDisplayed() }
        text("Library, No access to library").assertIsNotEnabled()
        compose.pressBack()
        compose.pressBack()
        text("Library").assertIsDisplayed()
        button("Send").assertIsNotEnabled()
        field().assertTextContains(words)
    }

    @Test
    fun aDeniedProjectCanBeReplacedWithoutLosingTheDraft() {
        val mobile = SampleProject("Mobile", listOf("sample/android", "sample/api"))
        setup.projects = listOf(mobile)
        open()
        app.waitUntil { text("Mobile").isDisplayed() }
        setup.denied = "sample/api"
        button("Close").performClick()
        setup.projects += SampleProject("Library")
        tap(words)
        app.waitUntil { text("Your GitHub access doesn’t include api.").isDisplayed() }
        button("Send").assertIsNotEnabled()
        tap("Mobile")
        text("Mobile, No access to api").assertIsNotEnabled()
        text("Start from").assertDoesNotExist()
        tap("Library")
        ready()
        field().assertTextContains(words)
        text("Your GitHub access doesn’t include api.").assertDoesNotExist()
    }

    @Test
    fun accessReturningDoesNotSelectTheBlockedProject() {
        setup.projects = listOf(SampleProject("Mobile", listOf("sample/android", "sample/api")))
        setup.denied = "sample/api"
        open()
        val warning = "Your GitHub access doesn’t include api."
        app.waitUntil { text(warning).isDisplayed() }
        button("Close").performClick()
        tap(words)
        text("Mobile").assertIsDisplayed()
        text(warning).assertIsDisplayed()
        button("Close").performClick()
        setup.denied = null
        tap(words)
        app.waitUntil { text("Choose project").isDisplayed() }
        text(warning).assertDoesNotExist()
        button("Send").assertIsNotEnabled()
        field().assertTextContains(words)
    }

    @Test
    fun aLateHeldSubmissionCannotCloseTheReopenedPage() {
        val gate = CompletableDeferred<Unit>()
        setup.submit = { owner, draft, hold ->
            gate.await()
            owner.submit(draft, hold, visible = true)
        }
        app.cloud.routes["POST /v1/cloud-v2/workspaces"] = { throw SampleRefusal(404, "repository_branch_not_found") }
        open()
        ready()
        button("Send").performSemanticsAction(SemanticsActions.OnLongClick)
        tap("Create without sending")
        compose.pressBack()
        if (!button("New session").isDisplayed()) compose.pressBack()
        tap(words)
        gate.complete(Unit)
        app.waitUntil { field().isDisplayed() }
        field().performTextInput("Keep these words")
        field().assertTextContains("Keep these words")
        button("Close").performClick()
        tap("Keep these words")
        field().assertTextContains("Keep these words")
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
        compose.onNodeWithContentDescription("waits for its upload", substring = true).assertDoesNotExist()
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
