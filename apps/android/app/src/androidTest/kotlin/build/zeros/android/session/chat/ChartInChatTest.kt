package build.zeros.android.session.chat

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LocalRippleConfiguration
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.OnPhone
import build.zeros.android.Screenshots
import build.zeros.android.session.SessionSamples
import build.zeros.android.useAppWindow
import build.zeros.core.turns.Activity
import build.zeros.core.turns.Working
import build.zeros.design.ZerosTheme
import build.zeros.session.SessionFrame
import build.zeros.session.chat.ChatMessages
import build.zeros.session.chat.ChatScreens
import build.zeros.session.chat.rememberOpenedChat
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** A chart that an agent shows, among the words of its answer. */
@RunWith(AndroidJUnit4::class)
class ChartInChatTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    @OptIn(ExperimentalMaterial3Api::class)
    private fun show(content: @Composable () -> Unit) {
        compose.useAppWindow()
        compose.setContent {
            // What a tap leaves behind goes by the phone's own clock, which no test can wait for.
            ZerosTheme { CompositionLocalProvider(LocalRippleConfiguration provides null, content) }
        }
    }

    /** The approved frame: the words of the answer, and below them what the agent showed. */
    private fun showChat() {
        val answer =
            ChatSamples.said("It fell from 1.9 to 0.8 seconds in ten builds. The big step came with the saved list.")
        val items =
            ChatSamples.messages(
                ChatSamples.asked("show me how the start time changed over the last builds"),
                ChatSamples.group(Activity.Ran to 1, Activity.Explored to 2),
                answer,
                ChatSamples.said("Start time", ChartTest.START, isAnswer = false),
                ChatSamples.end(answer),
            )
        show {
            OnPhone {
                val chat = rememberOpenedChat("chat", EmptyWorkspace, FakeChat(), clock = { ChatSamples.NOW })
                chat.state = items
                ChatScreens(chat, "Working rows", asleep = {}) {
                    SessionFrame(
                        title = SessionSamples.title,
                        onBack = {},
                        onSessions = {},
                        onMore = {},
                        isCovered = false,
                        field = { SessionSamples.Field() },
                    ) { padding -> ChatMessages(chat, padding) }
                }
            }
        }
    }

    private fun box(words: String) = compose.onNodeWithContentDescription(words, substring = true)

    private fun save(name: String) {
        compose.waitForIdle()
        Screenshots.save(compose.onRoot().captureToImage().asAndroidBitmap(), "session-$name")
    }

    @Test
    fun aChartInTheChat() {
        showChat()
        save("018")
        box("Start time, in seconds. Chart, 1.9 at 998, 0.8 at 1007").assertIsDisplayed()
        compose.onNodeWithText("It fell from 1.9", substring = true).assertIsDisplayed()
    }

    @Test
    fun aTapShowsTheNumbers() {
        showChat()
        box("Start time").performClick()
        save("018-numbers")
        for (word in listOf("Start time, in seconds", "Build", "Seconds", "1003", "1.3")) {
            compose.onNodeWithText(word, useUnmergedTree = true).assertIsDisplayed()
        }
        compose.onNodeWithText("From the answer of", substring = true).assertIsDisplayed()
        compose.onNodeWithContentDescription("Copy the table").assertIsDisplayed()
        compose.onNodeWithContentDescription("Close").performClick()
        compose.waitForIdle()
        box("Start time").assertIsDisplayed()
    }

    @Test
    fun aLongPressOpensTheMenuAndNotTheNumbers() {
        showChat()
        box("Start time").performTouchInput { longClick() }
        compose.onNodeWithText("Copy").assertIsDisplayed()
        compose.onNodeWithText("Seconds").assertDoesNotExist()
    }
}
