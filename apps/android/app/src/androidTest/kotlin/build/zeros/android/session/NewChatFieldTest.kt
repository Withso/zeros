package build.zeros.android.session

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleApp
import build.zeros.android.pressBack
import build.zeros.android.session.workspace.pictureWithDialogs
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.time.Instant

@RunWith(AndroidJUnit4::class)
class NewChatFieldTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val workspace = app.cloud.running
    private val field = compose.onNode(hasSetTextAction())
    private val more = compose.onNodeWithContentDescription("More")
    private val name = compose.onNodeWithText(workspace.name)
    private val empty = compose.onNodeWithText("No messages yet")

    private fun enter() {
        app.waitUntil { name.isDisplayed() }
        name.performClick()
        app.waitUntil { field.isDisplayed() }
        compose.waitForIdle()
    }

    private fun newChat() {
        app.waitUntil { empty.isDisplayed() }
        compose.waitForIdle()
        field.assertIsFocused()
    }

    @Test
    fun theMenuOpensANewChatForWritingOnlyOnce() {
        app.start()
        enter()
        field.assertIsNotFocused()
        more.performClick()
        compose.onNodeWithText("New chat").performClick()
        val close = compose.onNodeWithContentDescription("Close")
        app.waitUntil { close.isDisplayed() }
        field.assertIsFocused()
        Screenshots.save(compose.pictureWithDialogs(), "session-007-menu")
        compose.pressBack()
        field.assertIsNotFocused()
        close.performClick()
        app.waitUntil { more.isDisplayed() }
        field.assertIsNotFocused()
        more.performClick()
        compose.pressBack()
        field.assertIsNotFocused()
        name.performClick()
        compose.onNodeWithText("All chats").performClick()
        compose.pressBack()
        field.assertIsNotFocused()
        compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        compose.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        compose.waitForIdle()
        field.assertIsNotFocused()
    }

    @Test
    fun comingFromHomeOpensAnEmptyChatEachVisit() {
        workspace.chats = emptyList()
        app.start()
        enter()
        newChat()
        Screenshots.save(compose.pictureWithDialogs(), "composer-006-home")
        app.closeKeyboard()
        field.assertIsNotFocused()
        compose.onNodeWithContentDescription("Back").performClick()
        app.waitUntil { compose.onNodeWithText(app.cloud.asleep.name).isDisplayed() }
        enter()
        newChat()
    }

    @Test
    fun clearOpensAnEmptyFieldEvenWhenThereWasText() {
        app.start()
        enter()
        field.performClick().performTextInput("/clear")
        compose.onNodeWithContentDescription("Send").performClick()
        newChat()
        field.assertTextContains("")
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
    }

    @Test
    fun finishingSetupUnderAMenuLeavesTheFieldAlone() {
        app.cloud.make(workspace, since = Instant.now().minusSeconds(34))
        app.start()
        enter()
        field.assertIsNotFocused()
        more.performClick()
        val newChat = compose.onNodeWithText("New chat")
        newChat.assertIsDisplayed()
        compose.runOnIdle { app.cloud.wake(workspace) }
        app.waitUntil { app.cloud.isConnected(workspace) }
        newChat.assertIsDisplayed()
        Screenshots.save(compose.pictureWithDialogs(), "setup-under-menu")
        compose.pressBack()
        app.waitUntil { empty.isDisplayed() }
        field.assertIsNotFocused()
        field.performClick().assertIsFocused()
    }

    @Test
    fun clearWhileCreatingKeepsADismissedKeyboardClosed() {
        app.cloud.make(workspace, since = Instant.now())
        app.start()
        enter()
        field.performClick().performTextInput("/clear")
        app.closeKeyboard()
        val previous =
            app.drafts.all.value.keys
                .single()
        compose.onNodeWithContentDescription("Send").performClick()
        compose.waitForIdle()
        field.assertTextContains("").assertIsNotFocused()
        assertTrue(previous !in app.drafts.all.value)
        app.cloud.wake(workspace)
        newChat()
    }

    @Test
    fun aFirstChatWaitsForItsWorkspace() {
        app.cloud.make(workspace, since = Instant.now().minusSeconds(34))
        app.start()
        enter()
        field.assertIsNotFocused()
        Screenshots.save(compose.pictureWithDialogs(), "session-088-making")
        app.cloud.wake(workspace)
        newChat()
    }
}
