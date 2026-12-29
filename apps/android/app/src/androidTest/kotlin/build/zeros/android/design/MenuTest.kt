package build.zeros.android.design

import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEqualTo
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.endSwipe
import build.zeros.android.pressBack
import build.zeros.android.swipeBack
import build.zeros.android.tellKeyboard
import build.zeros.android.useAppWindow
import build.zeros.design.R
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosMenu
import build.zeros.design.ZerosMenuAnchor
import build.zeros.design.ZerosMenuBack
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosMenuLine
import build.zeros.design.ZerosMenuRole
import build.zeros.design.zerosMenuButton
import build.zeros.design.zerosMenuClears
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** A menu that belongs to a button at the bottom of the screen, with every kind of row. */
@RunWith(AndroidJUnit4::class)
class MenuTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private enum class Page { Model, Effort }

    private var page by mutableStateOf<Page?>(null)
    private var isFast by mutableStateOf(false)
    private var side by mutableStateOf(Alignment.BottomStart)

    /** Something of the app lies over the menu, and takes Back. */
    private var isCovered by mutableStateOf(false)
    private var uncovered = 0

    @Before
    fun show() {
        compose.useAppWindow()
        compose.setContent {
            val anchor = remember { ZerosMenuAnchor() }
            Box(Modifier.fillMaxSize().background(ZerosColors.bg1)) {
                Box(
                    Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .height(FIELD)
                        .zerosMenuClears(anchor),
                ) {
                    Box(
                        Modifier
                            .align(side)
                            .offset(x = if (side == Alignment.BottomStart) 48.dp else (-48).dp)
                            .size(80.dp, 40.dp)
                            .background(ZerosColors.bg4)
                            .zerosMenuButton(anchor),
                    )
                }
                ZerosMenu(
                    page = page,
                    name = { it.name },
                    onPage = { page = it },
                    parent = { if (it == Page.Effort) Page.Model else null },
                    anchor = anchor,
                    hasChecks = { it == Page.Effort },
                ) {
                    when (it) {
                        Page.Model -> Model()
                        Page.Effort -> Effort()
                    }
                }
                if (isCovered) BackHandler { uncovered++ }
            }
        }
    }

    @Composable
    private fun Model() {
        ZerosMenuItem("Effort", { page = Page.Effort }, role = ZerosMenuRole.Opens, value = "High")
        ZerosMenuItem(
            "Fast mode",
            { isFast = !isFast },
            icon = R.drawable.ic_search,
            role = ZerosMenuRole.Switch(isFast, isDrawn = true),
            note = "Same model, quicker answers",
        )
        ZerosMenuItem("Not here", {}, icon = R.drawable.ic_search, isEnabled = false, note = "Only on a Mac")
        ZerosMenuLine()
        ZerosMenuItem("Remove", { page = null }, icon = R.drawable.ic_clear, isDanger = true)
    }

    @Composable
    private fun Effort() {
        ZerosMenuBack("Effort", "Back", { page = Page.Model })
        listOf("Low", "High").forEach {
            ZerosMenuItem(it, { page = null }, role = ZerosMenuRole.Choice(it == "High"))
        }
    }

    private fun open(next: Page = Page.Model): DpRect {
        page = next
        return menu()
    }

    private fun menu() =
        compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.PaneTitle)).getUnclippedBoundsInRoot()

    private fun screen() = compose.onRoot().getUnclippedBoundsInRoot()

    private fun row(text: String) = compose.onNodeWithText(text, substring = true)

    private fun save(name: String) {
        compose.waitForIdle()
        Screenshots.save(compose.onRoot().captureToImage().asAndroidBitmap(), "menu-$name")
    }

    @Test
    fun itOpensUpwardsAndLeavesTheFieldFree() {
        val menu = open()
        menu.left.assertIsEqualTo(48.dp, "where the button starts")
        menu.bottom.assertIsEqualTo(screen().bottom - FIELD - 8.dp, "above the field")
        save("up")
        val next = open(Page.Effort)
        next.bottom.assertIsEqualTo(menu.bottom, "the next menu at the same place")
        save("next")
    }

    @Test
    fun atTheRightItEndsWithItsButton() {
        side = Alignment.BottomEnd
        open().right.assertIsEqualTo(screen().right - 48.dp, "where the button ends")
        save("right")
    }

    @Test
    fun aRowWithASecondLineIsHigher() {
        open()

        fun top(text: String) = row(text).getUnclippedBoundsInRoot().top
        (top("Fast mode") - top("Effort")).assertIsEqualTo(44.dp, "one line")
        (top("Not here") - top("Fast mode")).assertIsEqualTo(54.dp, "two lines")
    }

    @Test
    fun aScreenReaderHearsTheWholeRow() {
        open()
        compose.onNodeWithText("Effort, High").assertIsDisplayed()
        compose.onNodeWithText("Not here, Only on a Mac").assertIsNotEnabled()
        val fast = compose.onNodeWithText("Fast mode, Same model, quicker answers")
        fast.assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Switch)).assertIsOff()
        fast.performClick().assertIsOn()
        save("switched")
    }

    @Test
    fun backLeadsToTheMenuBeforeAndThenAway() {
        open(Page.Effort)
        compose.swipeBack(.6f)
        save("swiping")
        compose.endSwipe()
        row("Remove").assertIsDisplayed()
        compose.pressBack()
        assertEquals(null, page)
        row("Remove").assertDoesNotExist()
    }

    /** Android asks what comes before the keyboard, and only then the rest. */
    @Test
    fun overTheKeyboardItTakesBackFirst() {
        compose.tellKeyboard(isShown = true)
        open(Page.Effort)
        isCovered = true
        compose.swipeBack(.6f)
        save("swiping-keyboard")
        compose.endSwipe(turnsRound = true)
        assertEquals(Page.Effort, page)
        compose.swipeBack(.6f)
        compose.endSwipe()
        assertEquals(Page.Model, page)
        compose.pressBack()
        assertEquals(null, page)
        assertEquals(0, uncovered)
        compose.pressBack()
        assertEquals(1, uncovered)
    }

    @Test
    fun belowSomethingWithItsOwnKeyboardItWaits() {
        compose.tellKeyboard(isShown = true)
        open()
        isCovered = true
        compose.tellKeyboard(isShown = false)
        compose.tellKeyboard(isShown = true)
        compose.pressBack()
        assertEquals(1, uncovered)
        assertEquals(Page.Model, page)
    }

    @Test
    fun aTapBesideItClosesIt() {
        open()
        compose.onRoot().performTouchInput { click(Offset(centerX, 100.dp.toPx())) }
        row("Remove").assertDoesNotExist()
    }

    private companion object {
        val FIELD = 140.dp
    }
}
