package build.zeros.android

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performMouseInput
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.width
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.design.ZerosColors
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import kotlin.math.abs

/** Where the parts of the field stand on the pages of a new session and a new chat. */
@RunWith(AndroidJUnit4::class)
class NewSessionPlacesTest {
    private val stage = CreationStage()

    @get:Rule val rules = stage.rules

    private val DpRect.middle: Dp get() = (left + right) / 2

    private fun assertNear(
        expected: Dp,
        actual: Dp,
    ) = assertEquals(expected.value, actual.value, 1.2f)

    /** A phone draws a color with one step more or less. */
    private val Color.isCursor: Boolean
        get() = abs(red - ZerosColors.accent.red) < .01f && abs(blue - ZerosColors.accent.blue) < .01f

    @Test
    fun thePageGivesTheFieldMoreRoomThanAChat() =
        with(stage) {
            start()
            write("")
            see("zeros")
            val width =
                compose
                    .onAllNodes(isRoot())
                    .onFirst()
                    .getUnclippedBoundsInRoot()
                    .width
            assertNear(32.dp, field().getUnclippedBoundsInRoot().left)
            assertNear(40.dp, button("Add photos or files").getUnclippedBoundsInRoot().middle)
            assertNear(width - 82.dp, button("Dictate").getUnclippedBoundsInRoot().middle)
            assertNear(width - 39.dp, button("Send").getUnclippedBoundsInRoot().middle)
        }

    @Test
    fun theMenuOfTheSlidersCoversTheEdgeOfTheField() =
        with(stage) {
            start()
            write()
            ready()
            val send = button("Send").getUnclippedBoundsInRoot()
            tap("zeros")
            see("Project, zeros")
            val menu = compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.PaneTitle))
            val place = menu.getUnclippedBoundsInRoot()
            assertNear(52.dp, place.left)
            assertNear((send.top + send.bottom) / 2 - 59.dp, place.bottom)
        }

    /** The sliders have a place of their own for their menu. The model in the field of a chat keeps its own, too. */
    @Test
    fun theMenuOfTheModelStaysWhileTheWorkspaceIsMade() =
        with(stage) {
            start()
            write()
            begin()
            field().performClick()
            app.keyboard = 281.dp
            val model = text("Opus 5.6")
            app.waitUntil { model.isDisplayed() }
            val button = model.getUnclippedBoundsInRoot()
            model.performClick()
            val menu = compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.PaneTitle))
            app.waitUntil { menu.isDisplayed() }
            compose.waitForIdle()
            val place = menu.getUnclippedBoundsInRoot()
            assertNear(button.left - 4.dp, place.left)
            assertNear(button.top - 36.5.dp, place.bottom)
        }

    @Test
    fun withoutKeyboardTheFieldStandsWhereAChatHasIt() =
        with(stage) {
            start()
            write()
            app.keyboard = 281.dp
            ready()
            val above = button("Send").getUnclippedBoundsInRoot().bottom
            app.keyboard = 0.dp
            ready()
            // 8 above the keyboard, and 4 above Android's own bar, which is 24 high.
            assertNear(above + (281 + 8 - 24 - 4).dp, button("Send").getUnclippedBoundsInRoot().bottom)
        }

    /** At the end of the grey words it would look as if they were written. */
    @Test
    fun theCursorStandsBeforeTheHint() =
        with(stage) {
            start()
            write("")
            see("zeros")
            val picture = field().captureToImage().toPixelMap()
            val cursor =
                (0 until picture.width).first { x ->
                    (0 until picture.height).any { y -> picture[x, y].isCursor }
                }
            assertNear(0.dp, with(compose.density) { cursor.toDp() })
            val hint = compose.onNodeWithText(hint, useUnmergedTree = true).getUnclippedBoundsInRoot()
            assertNear(field().getUnclippedBoundsInRoot().left + 2.dp, hint.left)
        }

    @OptIn(ExperimentalTestApi::class)
    @Test
    fun theSlidersAnswerInsideRoundCorners() =
        with(stage) {
            start()
            write("")
            see("zeros")
            val sliders = text("zeros")
            val idle = sliders.captureToImage().toPixelMap()
            sliders.performMouseInput { enter(center) }
            compose.mainClock.advanceTimeByFrame()
            val hovered = sliders.captureToImage().toPixelMap()
            val inside = Offset(idle.width / 2f, 4f)
            assertEquals(idle[1, 1], hovered[1, 1])
            assertNotEquals(idle[inside.x.toInt(), inside.y.toInt()], hovered[inside.x.toInt(), inside.y.toInt()])
        }
}
