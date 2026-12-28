package build.zeros.android.session

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEqualTo
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.OnPhone
import build.zeros.android.Screenshots
import build.zeros.android.useAppWindow
import build.zeros.core.turns.Working
import build.zeros.design.ZerosCard
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosPill
import build.zeros.design.ZerosTheme
import build.zeros.design.ZerosType
import build.zeros.session.SessionFrame
import build.zeros.session.SessionMark
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The places of the screen that every session has, with stand-ins in them. */
@RunWith(AndroidJUnit4::class)
class SessionFrameTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val done = mutableListOf<String>()
    private var title by mutableStateOf(SessionSamples.title)
    private var hasOthers by mutableStateOf(true)
    private var isCovered by mutableStateOf(false)
    private var canWrite by mutableStateOf(true)
    private var notice by mutableStateOf<(@Composable () -> Unit)?>(null)
    private var hasCard by mutableStateOf(false)
    private var cardHeight by mutableStateOf(Dp.Unspecified)
    private var keyboard by mutableStateOf(0.dp)
    private var fontScale by mutableStateOf<Float?>(null)

    /** What the messages leave free above them. */
    private var free = 0.dp

    @Before
    fun show() {
        compose.useAppWindow()
        compose.setContent {
            ZerosTheme {
                OnPhone(keyboard) {
                    val density = LocalDensity.current
                    CompositionLocalProvider(
                        LocalDensity provides Density(density.density, fontScale ?: density.fontScale),
                    ) {
                        Frame()
                    }
                }
            }
        }
    }

    @Composable
    private fun Frame() {
        SessionFrame(
            title = title,
            onBack = { done += "back" },
            onSessions = if (hasOthers) ({ done += "chats" }) else null,
            onMore = { done += "more" },
            isCovered = isCovered,
            notice = notice,
            above = {
                if (hasCard) {
                    ZerosCard(Modifier.padding(bottom = 6.dp).height(cardHeight)) { Text(CARD, style = ZerosType.text) }
                }
            },
            field = if (canWrite) ({ Field() }) else null,
        ) {
            free = it.calculateTopPadding()
            Text(
                MESSAGE,
                Modifier.fillMaxSize().padding(it).wrapContentHeight(Alignment.Bottom),
                style = ZerosType.body,
            )
        }
    }

    @Composable
    private fun Field() {
        ZerosCard(padding = 0.dp) {
            Box(Modifier.fillMaxWidth().height(48.dp).padding(horizontal = 16.dp), Alignment.CenterStart) {
                Text("Send follow up", color = ZerosColors.fg3, style = ZerosType.body)
            }
        }
    }

    private fun save(name: String) {
        compose.waitForIdle()
        Screenshots.save(compose.onRoot().captureToImage().asAndroidBitmap(), "session-frame-$name")
    }

    private fun top(text: String) = compose.onNodeWithText(text).getUnclippedBoundsInRoot().top

    @Test
    fun theBarLeadsBackToTheChatsAndToTheMenu() {
        save("plain")
        compose.onNodeWithContentDescription("Back").performClick()
        compose.onNodeWithText(title.name).performClick()
        compose.onNodeWithContentDescription("More").performClick()
        assertEquals(listOf("back", "chats", "more"), done)
    }

    @Test
    fun aSingleChatHasNoList() {
        compose.onNodeWithText(title.name).assertHasClickAction()
        hasOthers = false
        compose.onNodeWithText(title.name).assertHasNoClickAction()
        save("single")
    }

    @Test
    fun aLongNameLosesItsEndAndKeepsItsMark() {
        title = title.copy(name = "A name that is much longer than the screen is wide", mark = SessionMark.NeedsYou)
        compose
            .onNodeWithText(title.name)
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Needs you"))
        save("needs-you")
        title = title.copy(name = "Working rows", mark = SessionMark.Working)
        compose
            .onNodeWithText(title.name)
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Working"))
    }

    @Test
    fun aNoticeStandsBelowTheBarOnOneLine() {
        var retries = 0
        notice = { ZerosPill("Couldn’t load more", action = "Try again") { retries++ } }
        compose.onNodeWithText("Try again", useUnmergedTree = true).assertIsDisplayed().performClick()
        assertEquals(1, retries)
        save("notice")
        notice = { ZerosPill("“Snapshots on both phones and in the gallery of the web app", end = "” closed") }
        compose.onNodeWithText("” closed", useUnmergedTree = true).assertIsDisplayed()
        save("notice-long")
    }

    @Test
    fun theMessagesLeaveANoticeAsMuchRoomAsItNeeds() {
        var name by mutableStateOf("Chat")
        notice = { ZerosPill(name, Modifier.testTag("notice"), end = " closed", action = "Undo") {} }

        fun gap(): Dp {
            compose.waitForIdle()
            val bounds = compose.onNodeWithTag("notice").getUnclippedBoundsInRoot()
            return free - (bounds.bottom - bounds.top)
        }
        gap().assertIsEqualTo(4.dp, "the gap")
        fontScale = 2f
        gap().assertIsEqualTo(4.dp, "the gap in large text")
        name = "Snapshots on both phones and in the gallery of the web app"
        gap().assertIsEqualTo(4.dp, "the gap below several lines")
        save("notice-large")
        name = "Chat"
        fontScale = 1f
        gap().assertIsEqualTo(4.dp, "the gap")
        assertEquals(48.dp, free)
        notice = null
        compose.waitForIdle()
        assertEquals(4.dp, free)
    }

    @Test
    fun aCardStandsOnTheField() {
        hasCard = true
        val field = compose.onNodeWithText("Send follow up").getUnclippedBoundsInRoot().top - FIELD_INSET
        val card = compose.onNodeWithText(CARD).getUnclippedBoundsInRoot().bottom + 14.dp
        (field - card).assertIsEqualTo(6.dp, "between the card and the field")
        save("card")
    }

    /** As on a phone that lies on its side. */
    @Test
    fun theFieldStaysHoweverMuchTheCardsNeed() {
        cardHeight = 2_000.dp
        hasCard = true
        compose.onNodeWithText("Send follow up").assertIsDisplayed()
        compose.onNodeWithText(CARD).assertIsDisplayed()
        compose.onNodeWithText(title.name).assertIsDisplayed()
        keyboard = KEYBOARD
        compose.onNodeWithText("Send follow up").assertIsDisplayed()
    }

    @Test
    fun withoutAFieldTheMessagesReachFurtherDown() {
        val before = top(MESSAGE)
        canWrite = false
        compose.onNodeWithText("Send follow up").assertDoesNotExist()
        assertEquals(true, top(MESSAGE) > before)
        save("no-field")
    }

    @Test
    fun theFieldStandsOnTheKeyboard() {
        // [OnPhone] draws in a root of its own, with the size of the test's.
        val height = compose.onAllNodes(isRoot()).fetchSemanticsNodes().maxOf { it.size.height }
        val screen = with(compose.density) { height.toDp() }
        val place = { compose.onNodeWithText("Send follow up").getUnclippedBoundsInRoot() }
        val low = place()
        (screen - low.bottom).assertIsEqualTo(
            24.dp + 4.dp + FIELD_INSET,
            "between the words and the end of the screen",
        )
        keyboard = KEYBOARD
        val high = place()
        (screen - high.bottom).assertIsEqualTo(
            KEYBOARD + 8.dp + FIELD_INSET,
            "between the words and the end of the screen",
        )
        (low.left - high.left).assertIsEqualTo(4.dp, "further to the side")
        save("keyboard")
    }

    @Test
    fun aCardWithoutAFieldStandsOnTheKeyboard() {
        hasCard = true
        canWrite = false
        val screen = compose.onAllNodes(isRoot()).fetchSemanticsNodes().maxOf { it.size.height }
        val low = { compose.onNodeWithText(CARD).getUnclippedBoundsInRoot().bottom + 14.dp }
        val below = { with(compose.density) { screen.toDp() } - low() }
        below().assertIsEqualTo(24.dp + 14.dp, "between the card and the end of the screen")
        keyboard = KEYBOARD
        compose.waitForIdle()
        below().assertIsEqualTo(KEYBOARD + 8.dp, "between the card and the keyboard")
        save("keyboard-card")
    }

    @Test
    fun belowAMenuNothingCanBeReached() {
        isCovered = true
        compose.onNodeWithContentDescription("Back").assertDoesNotExist()
        compose.onNodeWithText("Send follow up").assertDoesNotExist()
    }

    private companion object {
        const val MESSAGE = "All 51 tests pass."
        const val CARD = "2 queued messages"

        val KEYBOARD = 281.dp

        /** Between the edge of the field and its words. */
        val FIELD_INSET = 13.3.dp
    }
}
