package build.zeros.android

import android.database.sqlite.SQLiteDatabase
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleCreation
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.SampleWorkspace
import build.zeros.android.session.composer.FakeWindows
import build.zeros.android.session.composer.OtherApp
import build.zeros.cloud.AccountStore
import build.zeros.core.SavedReadChange
import build.zeros.core.SavedReadOwner
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceState
import build.zeros.core.auth.AccountKey
import build.zeros.core.create.CreateDraft
import build.zeros.core.create.CreateState
import build.zeros.core.create.SavedCreates
import build.zeros.core.create.SavedCreation
import build.zeros.core.create.retainedDrafts
import build.zeros.core.home.AccountPlace
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.io.IOException
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class CreateSendFlowTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)
    private val setup = SampleCreation()
    private val account = AccountKey("alpha", SampleAccount.ID)
    private val words = "Review the changes"
    private val create = "POST /v1/cloud-v2/workspaces"
    private var scheduled = 0
    private var blocked = false
    private lateinit var delivery: DeliveryWork

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private fun field() = compose.onNode(hasSetTextAction())

    private fun send() = compose.onNodeWithContentDescription("Send")

    private fun text(value: String) = compose.onNodeWithText(value)

    private fun await(value: String) = app.waitUntil { text(value).isDisplayed() }

    private fun open(
        blocked: Boolean = false,
        configure: () -> Unit = {},
    ) {
        val disk = AccountStore(compose.activity)
        runBlocking { disk.eraseAll() }
        app.disk = disk
        delivery =
            DeliveryWork(disk, disk) {
                scheduled++
                if (this.blocked) throw IOException()
            }
        app.queue = delivery
        setup.install(app.cloud)
        configure()
        app.cloud.routes.putIfAbsent(create) { awaitCancellation() }
        app.start()
        await("Plan, ask, build…")
        text("Plan, ask, build…").performClick()
        app.waitUntil { field().isDisplayed() }
        field().performTextInput(words)
        if (!blocked) ready()
    }

    private fun ready() {
        app.waitUntil {
            compose.onAllNodes(hasContentDescription("Send") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
        }
    }

    @Test
    fun twoQuickTapsOpenOneChatWithAFreeField() {
        open()
        send().performSemanticsAction(SemanticsActions.OnClick) { tap ->
            assertTrue(tap())
            assertTrue(tap())
        }
        await("New workspace")
        text(words).assertIsDisplayed()
        assertTrue(scheduled > 0)
        field().performTextInput("And the tests")
        ready()
        send().performClick()
        await("And the tests")
        text(words).assertIsDisplayed()
        assertEquals(1, app.cloud.requests.count { it.route == create })
    }

    @Test
    fun aSecondTouchAfterSendDoesNotStopTheNewWorkspace() {
        val stop = "POST /v1/cloud-v2/workspaces/{id}/stop"

        fun checks() =
            app.cloud.requests.count {
                it.route == "GET /v1/cloud-v2/workspaces/{id}" &&
                    workspace.id in it.ids
            }
        receipt()
        app.cloud.routes[stop] = {
            workspace.state = WorkspaceState.Failed
            workspace.errorCode = "cloud_create_stopped"
            buildJsonObject { put("workspace", workspace.document()) }
        }
        open()
        app.closeKeyboard()
        val sent = compose.touch(send().fetchSemanticsNode().boundsInWindow.center, SystemClock.uptimeMillis())
        val button = compose.onNodeWithContentDescription("Stop the agent")
        app.waitUntil { button.isDisplayed() && checks() > 0 }
        val point = button.fetchSemanticsNode().boundsInWindow.center
        val before = checks()
        // The second touch reaches a different field, even if drawing it took longer than the tap interval.
        val released = compose.touch(point, sent + 180)
        compose.mainClock.advanceTimeBy(6000)
        app.waitUntil { checks() > before }
        val pending = checkNotNull(saved()).pending.values.single()
        assertTrue(pending.active && !pending.stopped)
        assertEquals(0, app.cloud.requests.count { it.route == stop })
        assertEquals(1, app.cloud.requests.count { it.route == create })
        compose.touch(point, released + 600)
        await("Stopped, nothing was made")
        assertEquals(1, app.cloud.requests.count { it.route == stop })
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
    }

    @Test
    fun heldSendKeepsTheFieldAndDoesNotQueueAPrompt() {
        open()
        send().performSemanticsAction(SemanticsActions.OnLongClick)
        text("Create without sending").performClick()
        await("New workspace")
        field().assertTextContains(words)
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
    }

    @Test
    fun theFirstWorkspaceChecksTheConnectedModelAgainBeforeSending() {
        val route = "GET /v1/cloud-v2/workspaces/{id}/agent-options"
        val read = app.cloud.routes.getValue(route)
        val chosen = JsonPrimitive("claude-opus-5-5[1m]")
        app.cloud.routes[route] = { request ->
            val options = read(request)
            val agent =
                options
                    .getValue("agents")
                    .jsonArray
                    .first()
                    .jsonObject
            val model =
                agent
                    .getValue("models")
                    .jsonArray
                    .first()
                    .jsonObject
            val models = JsonArray(listOf(JsonObject(model + ("id" to chosen))))
            val connected = JsonObject(agent + ("models" to models) + ("defaultModel" to chosen))
            JsonObject(options + ("agents" to JsonArray(listOf(connected))))
        }
        app.cloud.workspaces.clear()
        receipt()
        open()
        send().performClick()
        await("New workspace")
        app.waitUntil {
            saved()
                ?.pending
                ?.values
                ?.singleOrNull()
                ?.workspaceId == workspace.id
        }
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
        compose.runOnIdle { workspace.state = WorkspaceState.Running }
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        await("New library")
        val bubble = compose.onNode(hasText(words) and !hasSetTextAction())
        val stop = compose.onNodeWithContentDescription("Stop the agent")
        app.waitUntil { bubble.isDisplayed() && stop.isDisplayed() }
        text("New workspace").assertDoesNotExist()
        compose.onNode(hasText("Creating the workspace…", substring = true)).assertDoesNotExist()
        assertTrue(checkNotNull(saved()).pending.isEmpty())
        assertEquals(
            words,
            app.cloud.prompts.sent
                .single()
                .text,
        )
        assertTrue(app.cloud.requests.any { it.route == route && workspace.id in it.ids })
    }

    @Test
    fun firstWorkspaceRequiresAConfirmedAgent() {
        app.cloud.workspaces.clear()
        open(blocked = true) {
            app.cloud.routes["GET /v1/organizations/{id}/agent-connections"] = {
                buildJsonObject { putJsonArray("connections") {} }
            }
        }
        await("No agent is set up. Add one in Zeros on your Mac.")
        send().assertIsNotEnabled()
        field().assertTextContains(words)
    }

    @Test
    fun aMissingLegacyComputerIsDifferentFromAnEmptyProjectList() {
        open(blocked = true) {
            app.cloud.routes[SampleCreation.PROJECTS] = { throw SampleRefusal(404, "not_found") }
            app.cloud.routes["GET /v1/cloud-v2/organizations/{id}/computer/repositories"] = {
                buildJsonObject { put("repositories", JsonNull) }
            }
        }
        await("No Cloud Computer yet. Ask an admin to build it.")
        send().assertIsNotEnabled()
    }

    @Test
    fun aLegacyComputerNeedingARebuildBlocksSend() {
        open(blocked = true) {
            app.cloud.routes[SampleCreation.PROJECTS] = { throw SampleRefusal(404, "not_found") }
            app.cloud.routes["GET /v1/cloud-v2/organizations/{id}/computer/repositories"] = {
                throw SampleRefusal(409, "cloud_computer_rebuild_required")
            }
        }
        await("No Cloud Computer yet. Ask an admin to build it.")
        field().assertTextContains(words)
        send().assertIsNotEnabled()
    }

    @Test
    fun aRevokedConnectionKeepsTheField() {
        open(blocked = true) {
            app.cloud.routes["POST /v1/cloud-v2/organizations/{id}/cloud-projects/{id}/warm"] = {
                throw SampleRefusal(409, "github_authorization_expired")
            }
        }
        await("Your GitHub connection ended. Connect it again in Zeros on your Mac.")
        field().assertTextContains(words)
        send().assertIsNotEnabled()
    }

    @Test
    fun failureWhileHereLeavesTheMessageSeparate() {
        receipt()
        open()
        send().performClick()
        await("New workspace")
        field().performTextInput("Something else")
        compose.runOnIdle {
            workspace.state = WorkspaceState.Failed
            workspace.errorCode = "cloud_create_refused"
        }
        compose.mainClock.advanceTimeBy(6000)
        await("Try again")
        text(words).assertIsDisplayed()
        field().assertTextContains("Something else")
    }

    @Test
    fun aRefusalForProReturnsTheWordsAndSaysSo() = refused(403, "pro_required", "New workspaces need Pro.")

    @Test
    fun aRefusalForTheSeatReturnsTheWordsAndSaysSo() =
        refused(403, "organization_member_on_hold", "You’re on hold in Zeros. Ask an owner to free a seat.")

    @Test
    fun anUnavailableRepositoryReturnsTheWordsAndNamesIt() =
        refused(403, "github_repository_unavailable", "Your GitHub access doesn’t include Library.")

    @Test
    fun aRefusalForSingleSignOnReturnsTheWordsAndSaysSo() =
        refused(403, "github_sso_required", "Authorize GitHub for your organization.")

    @Test
    fun aProjectThatIsGoneReturnsTheWords() = refused(404, "not_found", "The workspace couldn’t be made.")

    private fun refused(
        status: Int,
        code: String,
        line: String,
    ) {
        app.cloud.routes[create] = { throw SampleRefusal(status, code) }
        open()
        send().performClick()
        await(line)
        field().assertTextContains(words)
        receipt()
        ready()
        send().performClick()
        await("New workspace")
        app.waitUntil { app.cloud.requests.count { it.route == create } == 2 }
        val keys =
            app.cloud.requests
                .filter { it.route == create }
                .map { it.headers.getValue("Idempotency-Key") }
        assertEquals(1, keys.distinct().size)
    }

    @Test
    fun aRefusalBesideLaterWordsSaysItsReason() {
        val answer = CompletableDeferred<Unit>()
        app.cloud.routes[create] = {
            answer.await()
            throw SampleRefusal(403, "pro_required")
        }
        open()
        send().performClick()
        await("New workspace")
        field().performTextInput("Further edits")
        compose.waitForIdle()
        answer.complete(Unit)
        await("New workspaces need Pro.")
        text("Not sure if it was made").assertDoesNotExist()
        text("Move to draft").assertIsDisplayed()
        text(words).assertIsDisplayed()
        field().assertTextContains("Further edits")
    }

    @Test
    fun failureAfterLeavingReturnsTheOriginalField() {
        val answer = CompletableDeferred<Unit>()
        app.cloud.routes[create] = {
            answer.await()
            throw SampleRefusal(409, "cloud_computer_preparation_failed")
        }
        open()
        send().performClick()
        await("New workspace")
        compose.pressBack()
        await("Setting up…")
        answer.complete(Unit)
        await(words)
        text(words).performClick()
        await("The workspace couldn’t be made.")
        field().assertTextContains(words)
    }

    private val workspace =
        SampleWorkspace(
            UUID.randomUUID().toString(),
            61,
            "New library",
            "sample/library",
            "review",
            WorkspaceState.Creating,
            Instant.now(),
            emptyList(),
        ).apply { repositories = mapOf(repository to "revision") }

    private fun receipt(count: Int? = null) {
        app.cloud.routes[create] = {
            if (workspace !in app.cloud.workspaces) app.cloud.workspaces += workspace
            buildJsonObject {
                put("workspace", workspace.document())
                if (count != null) put("unreadableSubmoduleCount", count)
            }
        }
    }

    @Test
    fun aWorkspaceThatFinishedOnHomeShowsItsNoteOnlyOnTheOpeningChat() {
        receipt(1)
        open()
        send().performClick()
        await("New workspace")
        compose.onNodeWithContentDescription("Back").performClick()
        await("Setting up…")
        compose.runOnIdle { workspace.state = WorkspaceState.Running }
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        await("New library")
        compose.mainClock.advanceTimeBy(500)
        text("New library").performClick()
        val home = (app.home.place.value as AccountPlace.Inside).home
        val rooms = home.rooms.open(workspace.id)
        app.waitUntil { field().isDisplayed() }
        app.waitUntil { rooms.state.value.current != null && !rooms.state.value.isLoading }
        val opening =
            app.cloud.prompts.sent
                .single()
                .chat
        assertEquals(
            opening.id,
            rooms.state.value.current
                ?.id,
        )
        await("Skipped 1 submodule it can’t read")
        field().performTextInput("/clear")
        ready()
        send().performClick()
        app.waitUntil {
            rooms.state.value.current
                ?.let { it.id != opening.id } == true
        }
        val picked = checkNotNull(rooms.state.value.current).id
        field().performTextInput("Keep this chat")
        app.waitUntil {
            app.drafts.unsent.value.keys
                .any { it.chatId == picked }
        }
        app.closeKeyboard()
        compose.onNodeWithContentDescription("Back").performClick()
        await("Plan, ask, build…")
        text("New library").performClick()
        app.waitUntil { field().isDisplayed() }
        assertEquals(
            picked,
            rooms.state.value.current
                ?.id,
        )
        field().assertTextContains("Keep this chat")
        compose.onNode(hasText("Skipped", substring = true)).assertDoesNotExist()
        app.closeKeyboard()
        compose.onNodeWithContentDescription("Back").performClick()
        await("Plan, ask, build…")
        val owner = SavedReadOwner.Workspace(rooms.address)
        app.waitUntil {
            runBlocking {
                val copy = app.store.read(account, owner, "rooms") ?: return@runBlocking false
                WireJson.parseToJsonElement(copy.value).jsonObject["currentId"] == JsonPrimitive(picked) &&
                    checkNotNull(app.disk).drafts(account).keys.any { it.chatId == picked }
            }
        }
        val reopened = AccountStore(compose.activity)
        app.resetPhone {
            app.disk = reopened
            app.queue = DeliveryWork(reopened, reopened) { scheduled++ }
        }
        await("New library")
        text("New library").performClick()
        app.waitUntil { field().isDisplayed() }
        val restored = (app.home.place.value as AccountPlace.Inside).home.rooms.open(workspace.id)
        assertEquals(
            picked,
            restored.state.value.current
                ?.id,
        )
        field().assertTextContains("Keep this chat")
        compose.onNode(hasText("Skipped", substring = true)).assertDoesNotExist()
        app.closeKeyboard()
        compose.onNodeWithContentDescription("Back").performClick()
        await("Plan, ask, build…")
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText(app.cloud.running.name))
        text(app.cloud.running.name).assertIsDisplayed().performClick()
        app.waitUntil { field().isDisplayed() }
        compose.onNode(hasText("Skipped", substring = true)).assertDoesNotExist()
    }

    @Test
    fun aHeldStartOnHomeOpensItsUnsentDraftWithoutPosting() {
        receipt()
        open()
        send().performSemanticsAction(SemanticsActions.OnLongClick)
        text("Create without sending").performClick()
        await("New workspace")
        app.closeKeyboard()
        compose.onNodeWithContentDescription("Back").performClick()
        await("Setting up…")
        compose.runOnIdle { workspace.state = WorkspaceState.Running }
        await("New library")
        val expected =
            checkNotNull(saved())
                .made.values
                .single()
                .chat
        text("New library").performClick()
        val home = (app.home.place.value as AccountPlace.Inside).home
        val rooms = home.rooms.open(workspace.id)
        app.waitUntil { field().isDisplayed() }
        assertEquals(
            expected.chatId,
            rooms.state.value.current
                ?.id,
        )
        field().assertTextContains(words)
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
    }

    @Test
    fun followUpCannotSendBehindTheWorkspaceMenu() {
        open()
        send().performClick()
        await("New workspace")
        field().performTextInput("Another thought")
        ready()
        app.waitUntil {
            saved()
                ?.pending
                ?.values
                ?.singleOrNull()
                ?.field
                ?.words
                ?.text == "Another thought"
        }
        val sendFromField = checkNotNull(send().fetchSemanticsNode().config[SemanticsActions.OnClick].action)
        compose.onNodeWithContentDescription("More").performClick()
        await("Stop")
        // Return and the button both call the same field action, even while the menu has focus.
        compose.runOnIdle { sendFromField() }
        compose.pressBack()
        app.waitUntil { field().isDisplayed() }
        field().assertTextContains("Another thought")
        compose.onNodeWithContentDescription("Add photos or files").performClick()
        await("Files")
        compose.runOnIdle { sendFromField() }
        compose.pressBack()
        app.waitUntil { field().isDisplayed() }
        field().assertTextContains("Another thought")
        assertEquals(
            1,
            saved()
                ?.pending
                ?.values
                ?.singleOrNull()
                ?.messages
                ?.size,
        )
    }

    @Test
    fun receiptBeforeRunningSurvivesRestartWithAnotherDraft() {
        receipt(2)
        open()
        send().performClick()
        await("New workspace")
        field().performTextInput("Another thought")
        app.waitUntil {
            saved()
                ?.pending
                ?.values
                ?.singleOrNull()
                ?.field
                ?.words
                ?.text == "Another thought"
        }
        app.closeKeyboard()
        compose.pressBack()
        await("Setting up…")
        app.resetPhone()
        await("Setting up…")
        text("New workspace").performClick()
        app.waitUntil { field().isDisplayed() }
        field().assertTextContains("Another thought")
        compose.runOnIdle { workspace.state = WorkspaceState.Running }
        compose.mainClock.advanceTimeBy(6000)
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        await("New library")
        assertEquals(
            listOf(words),
            app.cloud.prompts.sent
                .map { it.text },
        )
        field().assertTextContains("Another thought")
        await("Skipped 2 submodules it can’t read")
        assertEquals(1, app.cloud.requests.count { it.route == create })
    }

    @Test
    fun aFileChosenWhileSendingBelongsToTheNextMessage() = editWhileSending(false)

    @Test
    fun aFailedSendKeepsTheMessageAndTheNewFile() = editWhileSending(true)

    private fun editWhileSending(reject: Boolean) {
        val source = OtherApp(compose.activity.cacheDir)
        app.resolver = source.resolver
        val file = source.offer("Notes".toByteArray(), "notes.txt", "text/plain")
        setup.windows = FakeWindows(compose.activity).apply { chosen = listOf(file.uri) }
        open {
            app.disk = null
            app.queue = null
        }
        val store = app.store.creations

        fun pending() =
            runBlocking {
                val row = store.creations(account).getValue(SampleAccount.ORGANIZATION)
                WireJson
                    .decodeFromString<CreateState>(row.text)
                    .pending.values
                    .single()
            }
        send().performClick()
        await("New workspace")
        field().performTextInput("Check the tests")
        ready()
        app.waitUntil {
            pending().field.words.text == "Check the tests" && app.cloud.requests.any { it.route == create }
        }
        val writing = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        store.beforeWrite = {
            store.beforeWrite = {}
            writing.complete(Unit)
            release.await()
            if (reject) throw IOException()
        }
        send().performClick()
        app.waitUntil { writing.isCompleted }
        try {
            field().performTextInput("Read the notes")
            compose.onNodeWithContentDescription("Add photos or files").performClick()
            text("Files").performClick()
            app.waitUntil {
                compose
                    .onAllNodes(
                        hasContentDescription("notes.txt", substring = true),
                    ).fetchSemanticsNodes()
                    .isNotEmpty()
            }
        } finally {
            release.complete(Unit)
        }
        app.waitUntil { pending().field.tiles.size == 1 }
        ready()
        val before = pending()
        assertEquals(if (reject) 1 else 2, before.messages.size)
        val next = if (reject) "Check the tests\nRead the notes" else "Read the notes"
        assertEquals(next, before.field.words.text)
        assertTrue(before.messages.all { it.field.tiles.isEmpty() })
        send().performClick()
        app.waitUntil { pending().messages.size > before.messages.size }
        val sent = pending().messages
        val expected = if (reject) listOf(words, next) else listOf(words, "Check the tests", next)
        assertEquals(expected, sent.map { it.field.words.text })
        assertEquals(
            1,
            sent
                .last()
                .field.tiles.size,
        )
    }

    @Test
    fun followUpSentAsTheWorkspaceStartsGoesToTheSameChat() {
        val route = "GET /v1/cloud-v2/workspaces/{id}/agent-options"
        val read = app.cloud.routes.getValue(route)
        val release = CompletableDeferred<Unit>()
        app.cloud.routes[route] = { request ->
            if (workspace.id in request.ids) release.await()
            read(request)
        }
        receipt()
        workspace.fields["repositories"] = JsonNull
        open()
        send().performClick()
        await("New workspace")
        field().performTextInput("Check the tests")
        ready()
        compose.runOnIdle { workspace.state = WorkspaceState.Running }
        app.waitUntil { app.cloud.requests.any { it.route == route && workspace.id in it.ids } }
        send().performSemanticsAction(SemanticsActions.OnClick) { tap ->
            release.complete(Unit)
            assertTrue(tap())
        }
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        compose.runOnIdle {
            app.cloud.status(
                app.cloud.prompts.sent
                    .first()
                    .chat,
                build.zeros.core.live.LiveState.Idle,
            )
        }
        app.waitUntil { app.cloud.prompts.sent.size >= 2 }
        assertEquals(
            listOf(words, "Check the tests"),
            app.cloud.prompts.sent
                .map { it.text },
        )
        assertEquals(
            1,
            app.cloud.prompts.sent
                .map { it.chat.id }
                .distinct()
                .size,
        )
        compose.onNode(hasText("Skipped", substring = true)).assertDoesNotExist()
    }

    @Test
    fun failedSchedulingKeepsTheDraft() {
        blocked = true
        open()
        send().performClick()
        app.waitUntil { scheduled > 0 && field().isDisplayed() }
        field().assertTextContains(words)
        assertTrue(app.cloud.requests.none { it.route == create })
    }

    @Test
    fun offlineCreationCanBeStoppedWithoutPosting() {
        open()
        compose.runOnIdle { app.cloud.isOnline = false }
        send().performClick()
        await("Waiting for connection")
        compose.onNodeWithContentDescription("More").performClick()
        compose.onNodeWithText("Stop").performClick()
        await("Stopped, nothing was made")
        compose.runOnIdle { app.cloud.isOnline = true }
        text(words).assertIsDisplayed()
        assertTrue(app.cloud.requests.none { it.route == create })
        compose.mainClock.advanceTimeBy(500) // The waiting card guards taps while its action changes.
        text("Create again").performClick()
        app.waitUntil { app.cloud.requests.any { it.route == create } }
        assertEquals(2, scheduled)
    }

    @Test
    fun twoStartsHaveIndependentFieldsAndHomeRows() {
        open()
        send().performClick()
        await("New workspace")
        compose.pressBack()
        await("Setting up…")
        text("Plan, ask, build…").performClick()
        app.waitUntil { field().isDisplayed() }
        field().performTextInput("Second request")
        ready()
        send().performClick()
        await("Second request")
        compose.pressBack()
        app.waitUntil {
            compose
                .onAllNodes(
                    androidx.compose.ui.test
                        .hasText("New workspace"),
                ).fetchSemanticsNodes()
                .count { it.layoutInfo.isPlaced } == 2
        }
        assertEquals(2, app.cloud.requests.count { it.route == create })
    }

    @Test
    fun aHiddenReceiptIsCheckableAndNeverSendsUntilRunning() {
        receipt()
        val detail = "GET /v1/cloud-v2/workspaces/{id}"
        val read = app.cloud.routes.getValue(detail)
        var hidden = true
        app.cloud.routes[detail] = {
            if (hidden && workspace.id in it.ids) throw SampleRefusal(404, "not_found")
            read(it)
        }
        open()
        send().performClick()
        await("New workspace")
        app.waitUntil { app.cloud.requests.any { workspace.id in it.ids } }
        compose.mainClock.advanceTimeBy(16000)
        await("Check again")
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
        hidden = false
        workspace.state = WorkspaceState.Running
        compose.mainClock.advanceTimeBy(500) // The waiting card guards taps while its action changes.
        text("Check again").performClick()
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        assertEquals(1, app.cloud.requests.count { it.route == create })
        assertEquals(
            words,
            app.cloud.prompts.sent
                .single()
                .text,
        )
    }

    @Test
    fun anArchivedWorkspaceDoesNotTakeThePrompt() {
        receipt()
        workspace.fields["archivedAt"] = JsonPrimitive(Instant.now().toString())
        open()
        send().performClick()
        await("The workspace couldn’t be made")
        text(words).assertIsDisplayed()
        text("Try again").assertDoesNotExist()
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
    }

    private fun saved(): CreateState? =
        runBlocking {
            val record = app.disk?.creations(account)?.get(SampleAccount.ORGANIZATION)
            record?.let { WireJson.decodeFromString<CreateState>(it.text) }
        }

    @Test
    fun confirmedDraftCanStartAfterClosingAndReopeningOffline() {
        open()
        compose.onNodeWithContentDescription("Close").performClick()
        app.waitUntil {
            saved()
                ?.draft
                ?.field
                ?.words
                ?.text == words &&
                runBlocking {
                    app.disk?.read(
                        account,
                        SavedReadOwner.Organization(SampleAccount.ORGANIZATION),
                        "confirmed-start",
                    ) !=
                        null
                }
        }
        app.resetPhone { app.cloud.isOnline = false }
        await(words)
        text(words).performClick()
        ready()
        send().performClick()
        await("Waiting for connection")
        assertTrue(app.cloud.requests.none { it.route == create })
    }

    @Test
    fun aRevokedRepositoryInvalidatesTheOfflineChoice() {
        val owner = SavedReadOwner.Organization(SampleAccount.ORGANIZATION)

        fun confirmed() = runBlocking { app.disk?.read(account, owner, "confirmed-start") != null }
        open()
        app.waitUntil { confirmed() }
        setup.denied = "sample/library"
        text("Library").performClick()
        app.waitUntil { !confirmed() && saved()?.draft?.project == null }
        app.resetPhone { app.cloud.isOnline = false }
        await(words)
        text(words).performClick()
        app.waitUntil { field().isDisplayed() }
        send().assertIsNotEnabled()
        field().assertTextContains(words)
        assertTrue(app.cloud.requests.none { it.route == create })
    }

    @Test
    fun timeCountsFromSubmissionAndChangesAtNinetySeconds() {
        val start = Instant.now()
        var elapsed = 0L
        app.clock =
            object : Clock() {
                override fun instant(): Instant = start.plusSeconds(elapsed)

                override fun getZone(): ZoneId = ZoneOffset.UTC

                override fun withZone(zone: ZoneId): Clock = this
            }
        open()
        send().performClick()
        await("New workspace")
        compose.runOnIdle { elapsed = 89L }
        compose.mainClock.advanceTimeBy(1000)
        text("Creating the workspace… 1:29").assertIsDisplayed()
        compose.runOnIdle { elapsed = 90L }
        compose.mainClock.advanceTimeBy(1000)
        text("It takes longer than usual… 1:30").assertIsDisplayed()
        assertEquals(1, scheduled)
    }

    @Test
    fun aDamagedDraftCanBeReplacedAfterAColdStart() {
        val disk = AccountStore(compose.activity)
        runBlocking { disk.eraseAll() }
        app.disk = disk
        app.queue = DeliveryWork(disk, disk) {}
        app.start()
        app.waitUntil { app.home.place.value is AccountPlace.Inside }
        val org = SampleAccount.ORGANIZATION
        runBlocking {
            assertTrue(disk.saveCreation(account, org, null, SavedCreation("original", "{"), null))
            assertTrue(disk.retainedDrafts(account) == null)
        }
        val reopened = AccountStore(compose.activity)
        app.resetPhone {
            setup.install(app.cloud)
            app.disk = reopened
            app.queue = DeliveryWork(reopened, reopened) {}
        }
        await("Plan, ask, build…")
        text("Plan, ask, build…").performClick()
        app.waitUntil { field().isDisplayed() || text("Couldn’t save the draft.").isDisplayed() }
        field().assertIsDisplayed()
        field().performTextInput(words)
        compose.onNodeWithContentDescription("Close").performClick()
        app.waitUntil { runBlocking { reopened.creations(account)[org]?.revision != "original" } }
        app.waitUntil {
            saved()
                ?.draft
                ?.field
                ?.words
                ?.text == words
        }
        app.resetPhone()
        await(words)
        assertTrue(app.cloud.requests.none { it.route == create })
    }

    @Test
    fun anIncompleteCreationDoesNotBlockAQueuedMessage() = restartWithQueue(incomplete = true)

    @Test
    fun aCreationReadErrorRetriesAfterDrainingAQueuedMessage() = restartWithQueue(incomplete = false)

    private fun restartWithQueue(incomplete: Boolean) {
        val org = SampleAccount.ORGANIZATION
        val other = UUID.randomUUID().toString()
        app.cloud.routes["GET /v1/me"] = { SampleAccount.me(other) }
        val list = "GET /v1/cloud-v2/workspaces"
        val workspaces = app.cloud.routes.getValue(list)
        app.cloud.routes[list] = {
            if (it.query["organizationId"] ==
                other
            ) {
                buildJsonObject { putJsonArray("workspaces") {} }
            } else {
                workspaces(it)
            }
        }
        val prompts = "GET /v1/cloud-v2/workspaces/{id}/prompts"
        val load = app.cloud.routes.getValue(prompts)
        val reading = CompletableDeferred<Unit>()
        app.cloud.routes[prompts] = {
            if (workspace.id in it.ids) {
                reading.complete(Unit)
                awaitCancellation()
            }
            load(it)
        }
        receipt()
        open()
        send().performClick()
        await("New workspace")
        compose.runOnIdle { workspace.state = WorkspaceState.Running }
        app.waitUntil { reading.isCompleted }
        val disk = checkNotNull(app.disk)
        val reopened = AccountStore(compose.activity)
        val original = runBlocking { disk.creations(account).getValue(org) }
        app.resetPhone {
            runBlocking {
                assertTrue(disk.chatsWithSends(account, org).isNotEmpty())
                app.store.save(
                    account,
                    listOf(SavedReadChange(SavedReadOwner.Account, "organization", other)),
                    Instant.now(),
                )
            }
            val starts =
                if (incomplete) {
                    val file = disk.files(account).parentFile!!.resolve("saved.db")
                    SQLiteDatabase.openDatabase(file.path, null, 0).use {
                        it.execSQL(
                            "UPDATE workspace_create SET partCount = partCount + 1 WHERE organization = ?",
                            arrayOf(org),
                        )
                    }
                    reopened
                } else {
                    object : SavedCreates by reopened {
                        override suspend fun creations(account: AccountKey): Map<String, SavedCreation> =
                            throw IOException()
                    }
                }
            app.cloud.routes[prompts] = load
            app.cloud.creation = null
            app.disk = reopened
            delivery = DeliveryWork(reopened, starts) {}
            app.queue = delivery
        }
        app.waitUntil { (app.home.place.value as? AccountPlace.Inside)?.organization?.id == other }
        val worker = CoroutineScope(Dispatchers.Default)
        try {
            val home = app.home
            val fields = app.fields
            val drained = worker.async { delivery.drainAll(account, home, fields) }
            app.waitUntil { drained.isCompleted }
            assertEquals(incomplete, runBlocking { drained.await() })
            assertEquals(
                listOf(words),
                app.cloud.prompts.sent
                    .map { it.text },
            )
        } finally {
            worker.cancel()
        }
        runBlocking {
            assertEquals(original.revision, reopened.creations(account).getValue(org).revision)
            if (incomplete) {
                assertTrue(reopened.retainedDrafts(account) == null)
                val replacement = SavedCreation("next", WireJson.encodeToString(CreateState(CreateDraft(org))))
                assertTrue(!reopened.saveCreation(account, org, null, replacement, null))
                assertTrue(reopened.saveCreation(account, org, original.revision, replacement, null))
                assertEquals(replacement.text, disk.creations(account).getValue(org).text)
                assertTrue(reopened.retainedDrafts(account) != null)
            } else {
                assertEquals(original.text, reopened.creations(account).getValue(org).text)
            }
        }
    }

    @Test
    fun aRestartedWorkerDrainsFromCreationThroughTheRealSender() {
        val other = UUID.randomUUID().toString()
        app.cloud.routes["GET /v1/me"] = { SampleAccount.me(other) }
        receipt()
        open()
        runBlocking {
            val disk = requireNotNull(app.disk)
            assertTrue(disk.saveCreation(account, other, null, SavedCreation("old", "{"), null))
        }
        compose.runOnIdle { app.cloud.isOnline = false }
        send().performClick()
        await("Waiting for connection")
        val reopened = AccountStore(compose.activity)
        app.resetPhone {
            // A background launch has no open creation screen or foreground coordinator.
            app.cloud.creation = null
            app.disk = reopened
            delivery = DeliveryWork(reopened, reopened) { scheduled++ }
            app.queue = delivery
        }
        app.waitUntil { app.home.place.value is AccountPlace.Inside }
        val worker = CoroutineScope(Dispatchers.Default)
        try {
            val home = app.home
            val fields = app.fields
            val drained = worker.async { delivery.drainAll(account, home, fields) }
            compose.runOnIdle {
                workspace.state = WorkspaceState.Running
                app.cloud.isOnline = true
            }
            app.waitUntil { drained.isCompleted }
            assertTrue(runBlocking { drained.await() })
            assertEquals(
                listOf(words),
                app.cloud.prompts.sent
                    .map { it.text },
            )
            assertEquals(1, app.cloud.requests.count { it.route == create })
        } finally {
            worker.cancel()
        }
    }

    @Test
    fun stoppedWordsReturnAfterLeavingWithoutARow() {
        open()
        compose.runOnIdle { app.cloud.isOnline = false }
        send().performClick()
        await("Waiting for connection")
        compose.onNodeWithContentDescription("More").performClick()
        compose.onNodeWithText("Stop").performClick()
        await("Stopped, nothing was made")
        compose.pressBack()
        await(words)
        text("New workspace").assertDoesNotExist()
        text(words).performClick()
        field().assertTextContains(words)
    }

    @Test
    fun workspaceAccessIsCheckedAgainBeforeDelivery() {
        receipt()
        workspace.canWrite = false
        workspace.state = WorkspaceState.Running
        open()
        send().performClick()
        await("The workspace couldn’t be made")
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
    }

    @Test
    fun aDeletedWorkspaceCanReturnItsMessageToADraft() {
        receipt()
        workspace.state = WorkspaceState.Deleted
        open()
        send().performClick()
        await("Move to draft")
        compose.mainClock.advanceTimeBy(500) // The waiting card guards taps while its action changes.
        text("Move to draft").performClick()
        await("New session")
        field().assertTextContains(words)
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
        assertEquals(1, app.cloud.requests.count { it.route == create })
    }

    @Test
    fun aLocalFileHasNoUploadIndicatorInTheFieldOrTheWaitingCard() {
        val other = OtherApp(compose.activity.cacheDir)
        app.resolver = other.resolver
        val file = other.offer("Notes".toByteArray(), "notes.txt", "text/plain")
        setup.windows = FakeWindows(compose.activity).apply { chosen = listOf(file.uri) }
        open()
        send().performClick()
        await("New workspace")
        compose.onNodeWithContentDescription("Add photos or files").performClick()
        text("Files").performClick()
        app.waitUntil {
            saved()
                ?.pending
                ?.values
                ?.singleOrNull()
                ?.field
                ?.tiles
                ?.size == 1
        }
        ready()
        text("Waits for the workspace").assertDoesNotExist()
        compose.onNode(hasContentDescription("waits for its upload", substring = true)).assertDoesNotExist()
        send().performClick()
        app.waitUntil {
            saved()
                ?.pending
                ?.values
                ?.singleOrNull()
                ?.messages
                ?.size == 2
        }
        compose.onNode(hasContentDescription("notes.txt", substring = true)).assertIsDisplayed()
        compose.onNode(hasContentDescription("waits for its upload", substring = true)).assertDoesNotExist()
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
    }

    @Test
    fun aWorkspaceThatStartsOnHomeCanUploadBeforeOpeningItsChat() {
        receipt()
        val other = OtherApp(compose.activity.cacheDir)
        app.resolver = other.resolver
        val file = other.offer("Notes".toByteArray(), "notes.txt", "text/plain")
        setup.windows = FakeWindows(compose.activity).apply { chosen = listOf(file.uri) }
        val answer = app.cloud.answers.getValue("WORKSPACE_REQUEST")
        var release: (() -> Unit)? = null
        app.cloud.answers["WORKSPACE_REQUEST"] = { frame ->
            if (frame["op"] == JsonPrimitive("attachment.write")) {
                release = { answer(frame) }
            } else {
                answer(frame)
            }
        }
        open()
        compose.onNodeWithContentDescription("Add photos or files").performClick()
        text("Files").performClick()
        app.waitUntil {
            val draft = saved()?.draft ?: return@waitUntil false
            draft.field.tiles.size == 1
        }
        ready()
        send().performClick()
        await("New workspace")
        app.closeKeyboard()
        compose.onNodeWithContentDescription("Back").performClick()
        await("Setting up…")
        compose.runOnIdle { workspace.state = WorkspaceState.Running }
        app.waitUntil { release != null }
        val sent = app.cloud.prompts.sent
        assertTrue(sent.isEmpty())
        compose.runOnIdle {
            app.cloud.answers["WORKSPACE_REQUEST"] = answer
            checkNotNull(release)()
        }
        app.waitUntil { sent.isNotEmpty() }
        val prompt = sent.single()
        assertEquals(words, prompt.shown)
        assertEquals(1, prompt.attachments?.jsonArray?.size)
        val made = checkNotNull(saved()).made.values.single()
        assertEquals(made.chat.chatId, prompt.chat.id)
        await("Plan, ask, build…")
    }

    @Test
    fun anImportedFileAndNewWordsMoveToTheRealField() {
        receipt()
        val other = OtherApp(compose.activity.cacheDir)
        app.resolver = other.resolver
        val file = other.offer("Notes".toByteArray(), "notes.txt", "text/plain")
        setup.windows = FakeWindows(compose.activity).apply { chosen = listOf(file.uri) }
        open()
        send().performClick()
        await("New workspace")
        field().performTextInput("Keep the notes")
        compose.onNodeWithContentDescription("Add photos or files").performClick()
        text("Files").performClick()
        app.waitUntil {
            saved()
                ?.pending
                ?.values
                ?.singleOrNull()
                ?.field
                ?.tiles
                ?.size == 1
        }
        compose.runOnIdle { workspace.state = WorkspaceState.Running }
        compose.mainClock.advanceTimeBy(6000)
        await("New library")
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        val made = requireNotNull(saved()).made.values.single()
        app.waitUntil { app.drafts[made.chat].tiles.size == 1 }
        assertEquals("Keep the notes", app.drafts[made.chat].words.text)
        assertEquals(
            listOf(words),
            app.cloud.prompts.sent
                .map { it.text },
        )
    }

    @Test
    fun aSwitchedOrganizationCannotReceiveAnotherStartsPrompt() {
        val team = UUID.randomUUID().toString()
        val me = SampleAccount.me(team)
        val list = me.getValue("organizations").jsonArray
        val other = JsonObject(list.last().jsonObject + ("name" to JsonPrimitive("Team")))
        val reply = JsonObject(me + ("organizations" to JsonArray(listOf(list.first(), other))))
        app.cloud.routes["GET /v1/me"] = { reply }
        val path = "GET /v1/cloud-v2/workspaces"
        val get = app.cloud.routes.getValue(path)
        app.cloud.routes[path] = {
            if (it.query["organizationId"] == team) buildJsonObject { putJsonArray("workspaces") {} } else get(it)
        }
        receipt()
        open()
        send().performClick()
        await("New workspace")
        field().performTextInput("Stay here")
        app.waitUntil {
            saved()
                ?.pending
                ?.values
                ?.singleOrNull()
                ?.field
                ?.words
                ?.text == "Stay here"
        }
        app.closeKeyboard()
        compose.pressBack()
        await("Setting up…")
        compose.onNodeWithContentDescription("Account and organization").performClick()
        text("Team").performClick()
        app.waitUntil { (app.home.place.value as? AccountPlace.Inside)?.organization?.id == team }
        text("New workspace").assertDoesNotExist()
        compose.onNodeWithContentDescription("Account and organization").performClick()
        text("Zeros").performClick()
        await("Setting up…")
        text("New workspace").performClick()
        app.waitUntil { field().isDisplayed() }
        field().assertTextContains("Stay here")
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
    }

    @Test
    fun aRefusedBranchAndLaterWordsCanBeRecoveredSeparately() {
        val answer = CompletableDeferred<Unit>()
        app.cloud.routes[create] = {
            answer.await()
            throw SampleRefusal(404, "repository_branch_not_found")
        }
        open()
        text("Library").performClick()
        compose.onNode(hasText("Start from", substring = true)).performClick()
        text("next").performClick()
        ready()
        send().performClick()
        await("New workspace")
        field().performTextInput("Further edits")
        app.waitUntil {
            saved()
                ?.pending
                ?.values
                ?.singleOrNull()
                ?.field
                ?.words
                ?.text == "Further edits"
        }
        answer.complete(Unit)
        await("Move to draft")
        text(words).assertIsDisplayed()
        field().assertTextContains("Further edits")
        compose.mainClock.advanceTimeBy(500)
        text("Move to draft").performClick()
        await("Branch next is gone.")
        field().assertTextContains(words)
        assertEquals(
            "Further edits",
            saved()
                ?.pending
                ?.values
                ?.singleOrNull()
                ?.field
                ?.words
                ?.text,
        )
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
        assertEquals(1, app.cloud.requests.count { it.route == create })
    }

    @Test
    fun missingBranchWithDetailsReturnsToThePicker() = missingBranch(true)

    @Test
    fun missingBranchOnOlderServersUsesTheOneExplicitSelection() = missingBranch(false)

    private fun missingBranch(details: Boolean) {
        app.cloud.routes[create] = {
            val fields =
                buildJsonObject {
                    if (details) {
                        put(
                            "details",
                            buildJsonObject {
                                put("branch", "next")
                                put("repository", "sample/library")
                            },
                        )
                    }
                }
            throw SampleRefusal(404, "repository_branch_not_found", fields = fields)
        }
        open()
        text("Library").performClick()
        compose.onNode(hasText("Start from", substring = true)).performClick()
        text("next").performClick()
        ready()
        send().performClick()
        await("Branch next is gone.")
        field().assertTextContains(words)
        send().assertIsNotEnabled()
        text("Pick another").performClick()
        await("Branches")
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
        assertEquals(1, app.cloud.requests.count { it.route == create })
    }

    @Test
    fun signOutForgetsThePendingCreationAndRejectsALateReceipt() {
        val gate = CompletableDeferred<Unit>()
        app.cloud.routes[create] = {
            gate.await()
            buildJsonObject { put("workspace", workspace.document()) }
        }
        open()
        send().performClick()
        await("New workspace")
        app.waitUntil { app.cloud.requests.any { it.route == create } }
        compose.pressBack()
        await("Setting up…")
        compose.onNodeWithContentDescription("Account and organization").performClick()
        text("Settings").performClick()
        text("Sign out").performClick()
        val folder = requireNotNull(app.disk).files(account).parentFile!!
        app.waitUntil { !folder.exists() }
        gate.complete(Unit)
        compose.mainClock.advanceTimeBy(6000)
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
        assertTrue(!folder.exists())
    }

    @Test
    fun aLostResponseCanOnlyReplayTheSameIntent() {
        var requests = 0
        app.cloud.routes[create] = {
            requests++
            throw IOException()
        }
        open()
        send().performClick()
        await("New workspace")
        app.waitUntil { requests > 0 }
        app.waitUntil {
            saved()
                ?.pending
                ?.values
                ?.singleOrNull()
                ?.stage == build.zeros.core.create.CreateStage.Checking
        }
        compose.mainClock.advanceTimeBy(6000)
        app.waitUntil { requests >= 2 }
        val sent = app.cloud.requests.filter { it.route == create }
        assertTrue(sent.all { it.body == sent.first().body })
        val ids =
            sent.map { request ->
                request.headers.entries
                    .single { it.key.equals("Idempotency-Key", true) }
                    .value
            }
        assertTrue(ids.distinct().size == 1)
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
    }
}
