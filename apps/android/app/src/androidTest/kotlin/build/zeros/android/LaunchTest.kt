package build.zeros.android

import android.content.Intent
import android.content.pm.ActivityInfo
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.core.net.toUri
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.access.SignInAnswerActivity
import build.zeros.design.ZerosColors
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The app itself, on a phone where nobody is signed in. */
@RunWith(AndroidJUnit4::class)
class LaunchTest {
    @get:Rule
    val compose = createAndroidComposeRule<MainActivity>()

    private fun waitForTheWayIn() {
        compose.waitUntil(WAIT) { compose.onAllNodesWithText("Continue").fetchSemanticsNodes().isNotEmpty() }
    }

    @Test
    fun opensOnTheMarkAndTheWayIn() {
        waitForTheWayIn()
        compose.onNodeWithContentDescription("Zeros Alpha").assertIsDisplayed()

        val picture = compose.onRoot().captureToImage()
        assertEquals(ZerosColors.bg1, picture.toPixelMap()[0, picture.height / 2])
        Screenshots.save(picture.asAndroidBitmap(), "launch")
    }

    /** As after a change of the font size. */
    @Test
    fun theStartPlaysOnlyOnce() {
        waitForTheWayIn()
        compose.mainClock.autoAdvance = false
        compose.activityRule.scenario.recreate()
        compose.mainClock.advanceTimeBy(100)
        val button = compose.onNodeWithText("Continue").captureToImage().toPixelMap()
        assertEquals(ZerosColors.fg1, button[button.width / 2, 4])
    }

    @Test
    fun anAnswerNobodyWaitsForSaysNothing() {
        waitForTheWayIn()
        val screen = compose.activity
        val answer = "https://app-alpha.zeros.build/auth/android/callback?code=stray&state=stray".toUri()
        screen.startActivity(Intent(Intent.ACTION_VIEW, answer, screen, SignInAnswerActivity::class.java))
        compose.waitForIdle()
        compose.onNodeWithText("Continue").assertIsEnabled()
        compose.onNodeWithText("Sign-in didn’t finish").assertDoesNotExist()
        assertFalse(screen.isFinishing)
    }

    /** With another launch mode, a tap on the app's icon closes the sign-in page that is open above the screen. */
    @Test
    fun comingBackThroughTheIconKeepsTheSignInPage() {
        val screen = compose.activity
        val info = screen.packageManager.getActivityInfo(screen.componentName, 0)
        assertEquals(ActivityInfo.LAUNCH_MULTIPLE, info.launchMode)
    }

    private companion object {
        const val WAIT = 10_000L
    }
}
