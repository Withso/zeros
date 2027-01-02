package build.zeros.android.home

import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleApp
import build.zeros.android.session.workspace.pictureWithDialogs
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith

/** Search where the keyboard leaves little room: on a phone on its side, in half of a screen, in the largest type. */
@RunWith(AndroidJUnit4::class)
class SearchLowWindowTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val name = app.cloud.running.name
    private val field = compose.onNode(hasSetTextAction())
    private val profile = compose.onNodeWithContentDescription("Account and organization")

    private fun search(
        size: DpSize,
        words: String,
    ) {
        app.screenSize = size
        app.start()
        app.waitUntil { compose.onNodeWithText(name).isDisplayed() }
        compose.onNodeWithContentDescription("Search").performClick()
        app.waitUntil { field.isDisplayed() }
        if (words.isEmpty()) return
        profile.assertIsDisplayed()
        field.performTextInput(words)
        app.keyboard = 200.dp
        compose.waitForIdle()
    }

    /** All of it, above the field. */
    private fun see(
        text: String,
        picture: String,
    ) {
        Screenshots.save(compose.pictureWithDialogs(), "search-low-$picture")
        val line = compose.onNode(hasText(text))
        val place = line.getUnclippedBoundsInRoot()
        assertEquals(place, line.getBoundsInRoot())
        val edge = field.getUnclippedBoundsInRoot().top
        assertTrue("$place ends before $edge", place.bottom <= edge)
    }

    @Test
    fun anAnswerHasRoomOnItsSide() {
        search(DpSize(720.dp, 411.dp), name.take(3))
        see(name, "side")
        app.keyboard = 0.dp
        compose.waitForIdle()
        profile.assertIsDisplayed()
    }

    @Test
    fun noAnswerSaysSoInHalfAScreen() {
        search(DpSize(411.dp, 460.dp), "zzzz")
        see("No results for “zzzz”", "half")
    }

    @Test
    fun theHintEndsWithASignThatItGoesOn() {
        app.fontScale = 2f
        search(DpSize(320.dp, 640.dp), "")
        val layouts = mutableListOf<TextLayoutResult>()
        compose
            .onNodeWithText("Agents and workspaces…", useUnmergedTree = true)
            .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { assertTrue(it(layouts)) }
        assertTrue(layouts.single().isLineEllipsized(0))
    }
}
