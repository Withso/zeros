package build.zeros.android.session.above

import androidx.activity.ComponentActivity
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SamplePrompts
import build.zeros.android.cloud.SampleScenes
import build.zeros.android.cloud.SampleWorkspace
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import java.io.IOException

/** A session on screen, with the real core and a server in memory. */
abstract class AboveFlow {
    internal val compose = createAndroidComposeRule<ComponentActivity>()
    internal val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    internal val workspace = app.cloud.running
    internal val chat = workspace.chats.first()
    protected val field = compose.onNode(hasSetTextAction())
    internal val prompts get() = app.cloud.prompts.sent
    private val scope = MainScope()
    private val scenes = SampleScenes(app.cloud, scope)

    internal open val restoration: StateRestorationTester? = null

    @Before
    fun openHome() {
        app.start(restoration)
        waitFor(hasText(workspace.name))
    }

    @After
    fun end() = scope.cancel()

    protected fun waitFor(what: SemanticsMatcher) {
        app.waitUntil { compose.onAllNodes(what).fetchSemanticsNodes().isNotEmpty() }
    }

    protected fun waitUntilGone(what: SemanticsMatcher) {
        app.waitUntil { compose.onAllNodes(what).fetchSemanticsNodes().isEmpty() }
    }

    internal fun open(workspace: SampleWorkspace = this.workspace) {
        compose.onNodeWithText(workspace.name).performClick()
        waitFor(hasText(workspace.name) and hasText(workspace.repository.substringAfter('/'), substring = true))
        waitFor(hasSetTextAction())
    }

    protected fun missFirstRead(
        visible: Boolean = true,
        stopped: Boolean = false,
    ): () -> Unit {
        val path = "GET /v1/cloud-v2/workspaces/{id}/prompts"
        val list = app.cloud.routes.getValue(path)
        app.cloud.routes[path] = { throw IOException() }
        if (visible) {
            val state = if (stopped) "cancelled" else "running"
            app.cloud.say(chat, SampleMessages.person("Mac", "mac", state))
            receipt("mac", "Mac", if (stopped) "cancelled" else "accepted")
        }
        return { app.cloud.routes[path] = list }
    }

    /** The outbox has the receipt, even when its transcript has not reached this phone. */
    protected fun receipt(
        id: String,
        text: String,
        state: String,
    ) {
        val body =
            buildJsonObject {
                put("userMessageId", id)
                putJsonArray("prompt") {
                    addJsonObject {
                        put("type", "text")
                        put("text", text)
                    }
                }
            }
        prompts += SamplePrompts.Prompt(chat, body, prompts.size + 1, 0, workspace.state).also { it.state = state }
    }

    protected fun selectFilteredChat(name: String) {
        // The same row can already be in the unfiltered list, below the sheet's button.
        val row = hasText(name) and isToggleable()
        waitFor(row)
        waitUntilGone(isToggleable() and !hasText(name))
        // The keyboard moves the button independently of the sheet lifting the search results.
        var previous: Pair<Rect, Rect>? = null
        app.waitUntil {
            val result = compose.onNode(row).fetchSemanticsNode().boundsInRoot
            val button = compose.onNodeWithText("Add 1 chat").fetchSemanticsNode().boundsInRoot
            val current = result to button
            val still = current == previous
            previous = current
            still && !result.isEmpty && !button.isEmpty && result.bottom <= button.top
        }
        compose.onNode(row).performClick().assertIsOn()
        waitFor(hasText("Add 1 chat") and isEnabled())
        press("Add 1 chat")
        waitUntilGone(hasText("Add 1 chat"))
        waitFor(hasText(name) and !isToggleable())
    }

    protected fun write(words: String) {
        field.performClick()
        field.performTextInput(words)
        compose.waitForIdle()
    }

    protected fun send(words: String) {
        write(words)
        press("Send")
    }

    protected val waitingMessage =
        SemanticsMatcher("Waiting message") {
            it.config.getOrNull(SemanticsActions.OnLongClick)?.label == "More for this message"
        }

    protected fun holdWaitingMessage() {
        waitFor(waitingMessage)
        compose.mainClock.advanceTimeBy(600)
        compose.onNode(waitingMessage).performTouchInput { longClick() }
        compose.waitForIdle()
    }

    /** An icon by its name, or a button by its word. A card takes a tap only when it stood for a moment. */
    protected fun press(name: String) {
        val button = (hasContentDescription(name) or hasText(name)) and hasClickAction()
        waitFor(button)
        compose.mainClock.advanceTimeBy(600)
        compose.onNode(button).performClick()
        compose.waitForIdle()
    }

    /** The button [name] that stands in the same row as [words]. */
    protected fun pressIn(
        words: String,
        name: String,
    ) {
        val button = hasContentDescription(name) and hasClickAction()
        val row = compose.onNodeWithText(words).fetchSemanticsNode().boundsInRoot
        val all = compose.onAllNodes(button)
        val index = all.fetchSemanticsNodes().indexOfFirst { it.boundsInRoot.center.y in row.top..row.bottom }
        all[index].performClick()
        compose.waitForIdle()
    }

    protected fun play(scene: String) {
        app.waitUntil { app.cloud.isConnected(workspace) }
        compose.runOnIdle { scenes.play(scene) }
    }
}
