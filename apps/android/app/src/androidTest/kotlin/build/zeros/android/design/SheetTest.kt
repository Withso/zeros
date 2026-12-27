package build.zeros.android.design

import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEqualTo
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.pressBack
import build.zeros.android.useAppWindow
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosSheet
import build.zeros.design.ZerosSmallSheet
import build.zeros.design.ZerosTheme
import build.zeros.design.ZerosType
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class SheetTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private var steps by mutableStateOf<String?>(null)
    private var name by mutableStateOf<String?>(null)

    @Before
    fun show() {
        compose.useAppWindow()
        compose.setContent {
            ZerosTheme {
                Box(Modifier.fillMaxSize().background(ZerosColors.bg1)) {
                    ZerosSheet(steps, title = { it }, onClose = { steps = null }) {
                        items(
                            40,
                        ) { row -> Text("Step $row", Modifier.fillMaxWidth().padding(9.dp), style = ZerosType.body) }
                    }
                    ZerosSmallSheet(name, title = { it }, onClose = { name = null }) {
                        Text("The name", Modifier.height(100.dp).padding(horizontal = 16.dp))
                    }
                }
            }
        }
    }

    private fun save(name: String) {
        compose.waitForIdle()
        Screenshots.save(compose.onRoot().captureToImage().asAndroidBitmap(), "sheet-$name")
    }

    private fun screen() = compose.onRoot().getUnclippedBoundsInRoot()

    /** The round button stands 22 below the edge of the sheet. */
    private fun shown() =
        screen().bottom - compose.onNodeWithContentDescription("Close").getUnclippedBoundsInRoot().top + 22.dp

    private fun list() = compose.onNode(hasScrollToIndexAction())

    @Test
    fun itOpensAboutHalfHighAndPullsUp() {
        steps = "Ran 3 commands"
        shown().assertIsEqualTo(screen().height * 474 / 892, "about half of the screen", 1.dp)
        save("half")
        list().performTouchInput { swipeUp(centerY, centerY - 400.dp.toPx()) }
        val bar = screen().bottom - shown()
        assertTrue("up to the status bar, but it ends at $bar", bar < 60.dp)
        save("pulled-up")
        list().performTouchInput { swipeUp() }
        compose.onNodeWithText("Ran 3 commands").assertIsDisplayed()
        save("scrolled")
    }

    @Test
    fun aScreenReaderMovesItWithoutPulling() {
        steps = "Ran 3 commands"
        val half = shown()
        compose.onNodeWithContentDescription("Show more").performSemanticsAction(SemanticsActions.Expand)
        assertTrue(shown() > half)
        compose.onNodeWithContentDescription("Show less").performSemanticsAction(SemanticsActions.Collapse)
        shown().assertIsEqualTo(half, "half again", 1.dp)
    }

    @Test
    fun theButtonBackATapBesideItAndASwipeCloseIt() {
        val ways =
            listOf<() -> Unit>(
                { compose.onNodeWithContentDescription("Close").performClick() },
                { compose.pressBack() },
                { compose.onRoot().performTouchInput { click(Offset(centerX, 100.dp.toPx())) } },
                { compose.onNodeWithText("Ran 3 commands").performTouchInput { swipeDown(centerY, 900.dp.toPx()) } },
            )
        for ((number, way) in ways.withIndex()) {
            steps = "Ran $number commands"
            compose.onNodeWithText("Ran $number commands").assertIsDisplayed()
            way()
            compose.waitForIdle()
            assertEquals("way $number", null, steps)
            compose.onNodeWithText("Ran $number commands").assertDoesNotExist()
        }
    }

    @Test
    fun aSmallOneIsAsHighAsItsContent() {
        name = "Rename chat"
        assertTrue(shown() in 172.dp..230.dp)
        save("small")
        compose.pressBack()
        assertEquals(null, name)
    }

    @Test
    fun aLongTitleBeginsNextToTheButton() {
        steps = "Searched for the place where the height of a row is set and changed"
        save("long-title")
        val close = compose.onNodeWithContentDescription("Close").getUnclippedBoundsInRoot().right
        val title = compose.onNodeWithText(checkNotNull(steps)).getUnclippedBoundsInRoot().left
        (title - close).assertIsEqualTo(12.dp, "next to the button")
    }
}
