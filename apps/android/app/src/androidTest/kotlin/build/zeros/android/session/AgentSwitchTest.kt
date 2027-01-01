package build.zeros.android.session

import android.content.Intent
import android.graphics.Bitmap
import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.core.graphics.createBitmap
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleChat
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.android.session.composer.OtherApp
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WireJson
import build.zeros.core.composer.TileState
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CompletableDeferred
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
import java.io.ByteArrayOutputStream
import java.time.Instant
import java.util.concurrent.CountDownLatch

@RunWith(AndroidJUnit4::class)
class AgentSwitchTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val workspace = app.cloud.running
    private val field = compose.onNode(hasSetTextAction())
    private val original = workspace.chats.first()

    private fun tap(text: String) {
        val nodes = compose.onAllNodesWithText(text, useUnmergedTree = true)
        app.waitUntil { nodes.fetchSemanticsNodes().any { it.layoutInfo.isPlaced } }
        nodes[nodes.fetchSemanticsNodes().indexOfFirst { it.layoutInfo.isPlaced }].performClick()
        compose.waitForIdle()
    }

    private fun open() {
        app.cloud.routes[OPTIONS] = { agentOptions(workspace.id) }
        app.start()
        tap(workspace.name)
        app.waitUntil { field.isDisplayed() }
        field.performClick()
    }

    private fun agents() {
        tap("Haiku 4.5")
        tap("Claude Code")
    }

    private fun switch() {
        tap("Cursor")
        app.waitUntil { compose.onNodeWithText("zeros · New chat").isDisplayed() }
        compose.waitForIdle()
    }

    private fun backToOriginal() {
        tap(workspace.name)
        tap(original.title)
        app.waitUntil { compose.onNodeWithText("zeros · ${original.title}").isDisplayed() }
    }

    @Test
    fun theAgentPickerPutsClaudeAboveCodexWhenBothAreConnected() {
        open()
        app.cloud.routes[OPTIONS] = { agentOptions(workspace.id, codex = true) }
        agents()

        fun top(name: String) =
            compose
                .onAllNodesWithText(name, useUnmergedTree = true)
                .fetchSemanticsNodes()
                .first {
                    it.layoutInfo.isPlaced
                }.boundsInRoot.top
        assertTrue(top("Claude Code") < top("Codex"))
        assertTrue(top("Codex") < top("Cursor"))
    }

    @Test
    fun anotherAgentTakesTheDraftAndItsPills() {
        open()
        field.performTextInput("Look at @run-s")
        tap("run-stream.tsx")
        agents()
        Screenshots.save(compose.pictureWithDialogs(), "composer-070-switch")
        switch()
        val draft =
            app.drafts.all.value.entries
                .single()
        assertTrue(draft.key.chatId != original.id)
        assertEquals(1, draft.value.words.pills.size)
        field.assertIsFocused()
        Screenshots.save(compose.pictureWithDialogs(), "composer-006-after-switch")
        val shown = field.fetchSemanticsNode().config
        val text = shown[SemanticsProperties.EditableText].text
        assertTrue("run-stream.tsx" in text.filter { it.isLetterOrDigit() || it in ".-" })
        assertEquals(shown[SemanticsProperties.EditableText].length, shown[SemanticsProperties.TextSelectionRange].end)
        compose.onNodeWithText("Auto").assertExists()
        backToOriginal()
        field.assertTextContains("")
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
    }

    private fun share(text: String) {
        app.cloud.routes[OPTIONS] = { agentOptions(workspace.id) }
        app.start()
        app.waitUntil { compose.onNodeWithText(workspace.name).isDisplayed() }
        val shortcut = "cloud/${SampleAccount.ORGANIZATION}/${workspace.id}/${original.id}"
        val share =
            Intent(Intent.ACTION_SEND)
                .setType("text/plain")
                .putExtra(Intent.EXTRA_SHORTCUT_ID, shortcut)
                .putExtra(Intent.EXTRA_TEXT, text)
        compose.runOnUiThread { app.share.take(share) }
    }

    @Test
    fun planBelongsToTheWorkspaceEvenWithMatchingChatIds() {
        val other = app.cloud.asleep
        other.chats =
            listOf(
                SampleChat(
                    original.id,
                    "Separate chat",
                    Instant.now(),
                    listOf(SampleMessages.person("Other message")),
                ),
            )
        open()
        field.performTextInput("/plan")
        compose.onNodeWithContentDescription("Send").performClick()
        field.performTextInput("Only here")
        compose.onNodeWithText("Plan").assertExists()
        compose.onNodeWithContentDescription("Back").performClick()
        app.cloud.routes[OPTIONS] = { agentOptions(other.id) }
        tap(other.name)
        app.waitUntil { field.isDisplayed() }
        field.performClick().performTextInput("Elsewhere")
        compose.onNodeWithText("Plan").assertDoesNotExist()
        tap("Haiku 4.5")
        compose.onNodeWithText("Full access").assertExists()
    }

    @Test
    fun aStalledShareLeavesTheWordsSendable() = sharePhoto(stalled = true)

    @Test
    fun aSharedPictureBelongsWithItsWordsEvenBeforeItHasAName() {
        val move = CompletableDeferred<Unit>()
        app.store.beforeDraftMove = { move.await() }
        sharePhoto(stalled = false)
        app.waitUntil { pictureReady() }
        assertEquals(
            original.id,
            app.drafts.all.value.keys
                .single()
                .chatId,
        )
        move.complete(Unit)
        assertMovedPicture()
    }

    @Test
    fun theSharedPictureFinishesUploadingInTheNewChat() {
        val answer = app.cloud.answers.getValue("WORKSPACE_REQUEST")
        var finish: (() -> Unit)? = null
        app.cloud.answers["WORKSPACE_REQUEST"] = { frame ->
            if (frame.text("op") == "attachment.write") finish = { answer(frame) } else answer(frame)
        }
        sharePhoto(stalled = false)
        app.waitUntil { finish != null && compose.onNodeWithText("zeros · New chat").isDisplayed() }
        assertNotEquals(
            original.id,
            app.drafts.all.value.keys
                .single()
                .chatId,
        )
        assertFalse(pictureReady())
        compose.runOnIdle { checkNotNull(finish).invoke() }
        assertMovedPicture()
    }

    private fun sharePhoto(stalled: Boolean) {
        val provider = OtherApp(compose.activity.cacheDir.resolve("picture"))
        app.resolver = provider.resolver
        val out = ByteArrayOutputStream()
        createBitmap(32, 32).compress(Bitmap.CompressFormat.JPEG, 90, out)
        val photo = provider.offer(out.toByteArray(), "view.jpg", "image/jpeg")
        val looked = CountDownLatch(1)
        val release = CountDownLatch(1)
        provider.beforeQuery = {
            looked.countDown()
            release.await()
        }
        app.cloud.routes[OPTIONS] = { agentOptions(workspace.id) }
        app.start()
        app.waitUntil { compose.onNodeWithText(workspace.name).isDisplayed() }
        val intent =
            Intent(Intent.ACTION_SEND)
                .setType("image/jpeg")
                .putExtra(Intent.EXTRA_STREAM, photo.uri)
                .putExtra(
                    Intent.EXTRA_SHORTCUT_ID,
                    "cloud/${SampleAccount.ORGANIZATION}/${workspace.id}/${original.id}",
                )
        try {
            compose.runOnUiThread { app.share.take(intent) }
            app.waitUntil { field.isDisplayed() && looked.count == 0L }
            field.performTextInput("Use this picture")
            agents()
            tap("Cursor")
            if (stalled) {
                compose.mainClock.advanceTimeBy(180_000)
                compose.waitForIdle()
                compose.onNodeWithContentDescription("Send").assertIsEnabled()
                compose.onNodeWithText("Couldn’t upload", substring = true, useUnmergedTree = true).assertExists()
                field.assertTextContains("Use this picture")
                compose.onNodeWithContentDescription("Send").performClick()
                app.waitUntil {
                    app.cloud.prompts.sent
                        .isNotEmpty()
                }
                assertEquals(
                    1,
                    app.drafts.all.value.values
                        .single()
                        .tiles.size,
                )
                release.countDown()
                compose
                    .onNodeWithContentDescription(
                        "Couldn’t upload",
                        substring = true,
                    ).performTouchInput { longClick() }
                tap("Try again")
                app.waitUntil {
                    app.drafts.all.value.values
                        .singleOrNull()
                        ?.tiles
                        ?.singleOrNull()
                        ?.state is TileState.Ready
                }
                assertEquals(1, app.cloud.frames.count { it.text("op") == "attachment.write" })
                assertEquals(1, app.cloud.prompts.sent.size)
                return
            }
        } finally {
            release.countDown()
        }
    }

    private fun pictureReady() =
        app.drafts.all.value.values
            .singleOrNull()
            ?.tiles
            ?.singleOrNull()
            ?.state is TileState.Ready

    private fun assertMovedPicture() {
        app.waitUntil { compose.onNodeWithText("zeros · New chat").isDisplayed() && pictureReady() }
        val (chat, message) =
            app.drafts.all.value.entries
                .single()
        assertNotEquals(original.id, chat.chatId)
        assertEquals("cursor", message.choice?.agent)
        assertEquals("Use this picture", message.words.text)
        field.assertTextContains("Use this picture")
        assertEquals(1, app.cloud.frames.count { it.text("op") == "attachment.write" })
    }

    @Test
    fun aFirstTurnKeepsItsAgentWhileTheChatListIsLate() {
        workspace.chats = emptyList()
        open()
        val history = "POST /v1/cloud-v2/workspaces/{id}/history"
        val respond = app.cloud.routes.getValue(history)
        val ready = CompletableDeferred<Unit>()
        app.cloud.routes[history] = { request ->
            if (request.body.text("op") == "chats.list") ready.await()
            respond(request)
        }
        val send = compose.onNodeWithContentDescription("Send")

        fun posts() = app.cloud.requests.filter { it.path.endsWith("/prompts") && it.method == "POST" }
        field.performTextInput("Start here")
        send.performClick()
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        app.cloud.status(workspace.chats.first(), LiveState.Idle)
        compose.waitForIdle()
        field.performClick().performTextInput("Also this")
        agents()
        tap("Cursor")
        assertNotEquals(
            posts().first().body.text("chatId"),
            app.drafts.all.value.keys
                .single()
                .chatId,
        )
        send.performClick()
        app.waitUntil { posts().size == 2 }
        ready.complete(Unit)
        assertEquals(listOf("claude", "cursor"), posts().map { it.body.text("agentId") })
        assertEquals(2, posts().map { it.body.text("chatId") }.distinct().size)
    }

    @Test
    fun sharedWordsStayInTheNewChatIfTheLastAgentWasDisconnected() {
        share("Look at the easing")
        app.waitUntil { field.isDisplayed() }
        agents()
        app.cloud.routes[OPTIONS] = { noAgents(workspace.id) }
        switch()
        app.waitUntil { compose.onNodeWithText("No agent").isDisplayed() }
        compose.onNodeWithContentDescription("Send").assertIsNotEnabled().performClick()
        field.assertTextContains("Look at the easing")
        assertTrue(app.cloud.requests.none { it.method == "POST" && it.path.endsWith("/prompts") })
    }

    @Test
    fun aSharedLongTextKeepsItsUploadWhenTheAgentChanges() {
        share("Some shared text. ".repeat(200))
        app.waitUntil {
            app.drafts.all.value.values
                .singleOrNull()
                ?.tiles
                ?.singleOrNull()
                ?.state is TileState.Ready
        }
        val before =
            app.drafts.all.value.values
                .single()
        agents()
        switch()
        val after =
            app.drafts.all.value.entries
                .single()
        assertTrue(after.key.chatId != original.id)
        assertEquals("cursor", after.value.choice?.agent)
        assertEquals(before.copy(choice = after.value.choice), after.value)
        assertEquals(1, app.cloud.frames.count { it.text("op") == "attachment.write" })
    }

    @Test
    fun switchingDuringAnEditKeepsTheOriginalAndTheDraftBehindIt() {
        open()
        field.performTextInput("Separate draft")
        val old = "how does the run stream loader work on iOS?"
        compose.onNodeWithText(old).performTouchInput { longClick() }
        tap("Edit and send again")
        app.waitUntil { compose.onNode(hasText(old) and hasSetTextAction()).isDisplayed() }
        field.performTextReplacement("and on Android?")
        agents()
        switch()
        field.assertTextContains("and on Android?")
        backToOriginal()
        field.assertTextContains("Separate draft")
        compose.onNodeWithText(old).assertExists()
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
    }

    @Test
    fun choosingAnAgentTakesTheRefusedMessageOutOfTheQueue() {
        app.cloud.routes["POST /v1/cloud-v2/workspaces/{id}/prompts"] = {
            throw SampleRefusal(409, "agent_login_required", "Connect your claude account", "claude")
        }
        open()
        field.performTextInput("Look again")
        app.waitUntil { compose.onNodeWithText("Haiku 4.5").isDisplayed() }
        compose.onNodeWithContentDescription("Send").performClick()
        app.waitUntil { compose.onNodeWithText("Choose an agent").isDisplayed() }
        app.closeKeyboard()
        compose.mainClock.advanceTimeBy(600)
        Screenshots.save(compose.pictureWithDialogs(), "session-097-refused")
        compose.onNodeWithText("Choose an agent").performClick()
        switch()
        field.assertTextContains("Look again").assertIsFocused()
        backToOriginal()
        field.assertTextContains("")
        compose.onNodeWithText("Look again").assertDoesNotExist()
        assertEquals(1, app.cloud.requests.count { it.method == "POST" && it.path.endsWith("/prompts") })
    }
}

internal const val OPTIONS = "GET /v1/cloud-v2/workspaces/{id}/agent-options"

internal fun agentOptions(
    workspace: String,
    codex: Boolean = false,
    cursor: Boolean = true,
): kotlinx.serialization.json.JsonObject {
    val none = """null,"models":[]"""
    val code = if (codex) """"gpt","models":[{"id":"gpt","label":"GPT","effortLevels":[]}]""" else none
    val auto = if (cursor) """"default","models":[{"id":"default","label":"Auto","effortLevels":[]}]""" else none
    return WireJson
        .parseToJsonElement(
            """
                {"workspaceId":"$workspace","agents":[
                  {"id":"codex","name":"Codex","available":$codex,"defaultModel":$code},
                  {"id":"claude","name":"Claude","available":true,"defaultModel":"claude-haiku-4-5",
                   "models":[{"id":"claude-haiku-4-5","label":"Claude Haiku 4.5","effortLevels":[]}]},
                  {"id":"cursor","name":"Cursor","available":$cursor,"defaultModel":$auto}
                ],"permissionModes":[{"id":"bypass","label":"Full access"},{"id":"plan","label":"Plan"}],
                "defaultPermissionMode":"bypass"}
                """,
        ).jsonObject
}
