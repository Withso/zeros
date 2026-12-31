package build.zeros.android.session.above

import android.content.ClipData
import android.content.ClipboardManager
import android.util.Base64
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.android.Screenshots
import build.zeros.android.pressBack
import build.zeros.android.session.composer.FILM
import build.zeros.android.session.composer.OtherApp
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.live.LiveState
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ShortMenuFlowTest : AboveFlow() {
    private val other =
        OtherApp(
            InstrumentationRegistry
                .getInstrumentation()
                .targetContext.cacheDir
                .resolve("short-files"),
        )

    init {
        app.screenSize = DpSize(320.dp, 600.dp)
        app.fontScale = 2f
        app.resolver = other.resolver
    }

    private fun begin() {
        open()
        write("Check")
        app.keyboard = 281.dp
        compose.waitForIdle()
    }

    private fun checkMenu(
        name: String,
        vararg actions: String,
    ) {
        val card = SemanticsMatcher.keyIsDefined(SemanticsProperties.PaneTitle)
        waitFor(card)
        compose.mainClock.advanceTimeBy(600)
        Screenshots.save(compose.pictureWithDialogs(), "short-$name")
        val menu = compose.onNode(card).getUnclippedBoundsInRoot()
        assertTrue("$menu", menu.top >= 44.dp && menu.bottom <= 319.dp)
        if (name == "movie") compose.onNodeWithText("Remove").assertIsDisplayed()
        for (action in actions) {
            val row = compose.onNodeWithText(action, substring = true)
            row.performScrollTo().assertIsDisplayed()
            val bounds = row.getUnclippedBoundsInRoot()
            assertTrue(
                "$action $bounds within $menu",
                bounds.top >= menu.top - 1.dp && bounds.bottom <= menu.bottom + 1.dp,
            )
        }
    }

    @Test
    fun allMovieActionsFitAboveTheKeyboard() {
        begin()
        val uri = other.offer(Base64.decode(FILM, Base64.DEFAULT), "steps.mp4", "video/mp4").uri
        val clipboard = requireNotNull(compose.activity.getSystemService(ClipboardManager::class.java))
        clipboard.setPrimaryClip(ClipData.newUri(other.resolver, "steps.mp4", uri))
        field.performSemanticsAction(SemanticsActions.PasteText)
        val tile =
            SemanticsMatcher.keyIsDefined(SemanticsActions.OnLongClick) and
                hasContentDescription("steps.mp4", substring = true)
        waitFor(tile)
        compose.onNode(tile).performSemanticsAction(SemanticsActions.OnLongClick)
        checkMenu("movie", "Open", "Use as pictures", "Remove")
    }

    @Test
    fun planAndFastLeaveTheModelReadable() {
        begin()
        press("Opus 5.6")
        compose.onNodeWithText("Full access").performScrollTo().performClick()
        compose.onNodeWithText("Plan, Reads and plans, changes nothing").performScrollTo().performClick()
        waitFor(hasText("Plan"))
        press("Opus 5.6")
        compose.onNodeWithText("Fast").performScrollTo().performClick()
        compose.pressBack()
        compose.runOnIdle { app.cloud.status(chat, LiveState.Working) }
        waitFor(hasContentDescription("Stop the agent"))
        compose.waitForIdle()
        compose.onNode(hasContentDescription("Fast")).assertIsDisplayed()
        Screenshots.save(compose.pictureWithDialogs(), "short-plan-fast")
        for (name in listOf("Opus 5.6", "Plan")) {
            val layouts = mutableListOf<TextLayoutResult>()
            compose
                .onNodeWithText(name, useUnmergedTree = true)
                .assertIsDisplayed()
                .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { check(it(layouts)) }
            assertTrue(name, layouts.single().getLineEnd(0, visibleEnd = true) >= 4)
        }
    }

    @Test
    fun modelActionsScrollAboveTheKeyboard() {
        begin()
        compose.onNodeWithText("Opus 5.6").performClick()
        checkMenu("model", "Claude Code", "Effort", "Full access")
    }
}
