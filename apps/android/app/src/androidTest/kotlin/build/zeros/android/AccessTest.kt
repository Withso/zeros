package build.zeros.android

import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.click
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.core.AccountUser
import build.zeros.core.MeResponse
import build.zeros.core.auth.AuthFailure
import build.zeros.core.auth.SignInFlow.Step
import build.zeros.core.auth.SignInState
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosQuiet
import build.zeros.design.ZerosTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant

@RunWith(AndroidJUnit4::class)
class AccessTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private var state by mutableStateOf<SignInState>(SignInState.SignedOut())
    private var step by mutableStateOf<Step>(Step.Idle)
    private var isOnline by mutableStateOf(true)
    private var isBusy by mutableStateOf(false)
    private val done = mutableListOf<String>()

    private fun show(isFresh: Boolean = false) {
        compose.useAppWindow()
        compose.setContent {
            ZerosTheme {
                ZerosRoot(
                    state = state,
                    step = step,
                    isOnline = isOnline,
                    isFresh = isFresh,
                    isBusy = isBusy,
                    onContinue = { done += "continue" },
                    onRetry = { done += "retry" },
                    onSignOut = { done += "sign out" },
                    onSignInAgain = { done += "sign in again" },
                    onRestoreAccount = { done += "restore" },
                    onUpdate = { done += "update" },
                    onLeave = { done += "leave" },
                ) { person -> ZerosQuiet(person.email, action = "Go on", onAction = { done += "go on" }) }
            }
        }
    }

    private fun save(name: String) = Screenshots.save(compose.onRoot().captureToImage().asAndroidBitmap(), name)

    @Test
    fun welcomeHasTheMarkAndOneWayIn() {
        show()
        compose.onNodeWithContentDescription("Zeros Alpha").assertIsDisplayed()
        compose.onNodeWithText("Privacy").assertIsDisplayed()
        save("access-01-welcome")
        compose.onNodeWithText("Continue").performClick()
        assertEquals(listOf("continue"), done)
    }

    @Test
    fun theButtonShowsASignInUnderWay() {
        compose.mainClock.autoAdvance = false
        step = Step.Finishing
        show()
        compose.mainClock.advanceTimeBy(700)
        compose.onNodeWithText("Signing in…").assertIsNotEnabled()
        save("access-04-signing-in")
    }

    @Test
    fun oneNoticeAtATimeSaysWhatHappened() {
        show()
        state = SignInState.SignedOut(endedElsewhere = true)
        compose.onNodeWithText("Signed out from another device").assertIsDisplayed()
        save("access-08-signed-out")
        isOnline = false
        compose.onNodeWithText("Offline").assertIsDisplayed()
        compose.onNodeWithText("Signed out from another device").assertDoesNotExist()
        save("access-12-offline")
        step = Step.Failed
        compose.onNodeWithText("Sign-in didn’t finish").assertIsDisplayed()
        compose.onNodeWithText("Offline").assertDoesNotExist()
        save("access-05-failed")
        step = Step.Starting
        compose.onNodeWithText("Sign-in didn’t finish").assertDoesNotExist()
    }

    @Test
    fun onlyAnUpdateClosesTheUpdateCard() {
        state = SignInState.Closed(AuthFailure(AuthFailure.Reason.UpgradeRequired))
        show()
        compose.onNodeWithText("Update Zeros").assertIsDisplayed()
        Screenshots.save(compose.onNode(isDialog()).captureToImage().asAndroidBitmap(), "access-07-update")
        compose.onNodeWithText("Update").performClick()
        compose.onNode(isDialog()).performTouchInput { click(topLeft) }
        compose.pressBack(dialog = compose.onNode(isDialog()))
        compose.onNodeWithText("Update Zeros").assertIsDisplayed()
        assertEquals(listOf("update", "leave"), done)
    }

    @Test
    fun aSignInThatDoesNotOpenHasAWayOn() {
        state = SignInState.Closed(AuthFailure(AuthFailure.Reason.Unavailable))
        show()
        compose.onNodeWithText("Couldn’t check your account").assertIsDisplayed()
        save("access-14-not-checked")
        compose.onNodeWithText("Try again").performClick()
        compose.onNodeWithText("Sign out").performClick()
        assertEquals(listOf("retry", "sign out"), done)
        isBusy = true
        compose.onNodeWithText("Try again").assertIsNotEnabled()
        compose.onNodeWithText("Sign out").assertIsNotEnabled()
        isBusy = false
        isOnline = false
        compose.onNodeWithText("Offline").assertIsDisplayed()
    }

    @Test
    fun aSignInThatTheServerTurnedDownStartsAgain() {
        state = SignInState.Closed(AuthFailure(AuthFailure.Reason.Refused))
        show()
        compose.onNodeWithText("Couldn’t check your account").assertIsDisplayed()
        compose.onNodeWithText("Privacy").assertIsDisplayed()
        save("access-15-sign-in-again")
        compose.onNodeWithText("Sign in again").performClick()
        assertEquals(listOf("sign in again"), done)
    }

    @Test
    fun anAccountThatWaitsForItsDeletionCanBeKeptOrLeft() {
        state = SignInState.DeletionScheduled("ada@example.invalid", Instant.parse("2026-12-26T10:00:00Z"))
        show()
        compose.onNodeWithText("Restore account").performClick()
        step = Step.Browser
        compose.onNodeWithText("Couldn’t restore your account").assertDoesNotExist()
        step = Step.Failed
        compose.onNodeWithText("Couldn’t restore your account").assertIsDisplayed()
        compose.onNodeWithText("Restore account").assertIsEnabled()
        compose.onNodeWithContentDescription("Account and organization").performClick()
        compose.onNodeWithText("Settings").performClick()
        compose.onNodeWithText("Sign out").performClick()
        assertEquals(listOf("restore", "sign out"), done)
    }

    @Test
    fun theStartWeavesOnceAndUncoversTheApp() {
        compose.mainClock.autoAdvance = false
        state = SignInState.Starting
        show(isFresh = true)
        compose.mainClock.advanceTimeBy(300)
        val still = tiles()
        save("start-1-still")
        compose.mainClock.advanceTimeBy(300)
        assertNotEquals(still, tiles())
        save("start-2-weaving")
        // Longer than the whole start, but nobody knows yet who is signed in.
        compose.mainClock.advanceTimeBy(3_000)
        assertEquals(still, tiles())

        state = SignInState.SignedIn(ME, checked = true)
        compose.mainClock.advanceTimeBy(120)
        save("start-3-fading")
        compose.mainClock.advanceTimeBy(500)
        compose.onNodeWithText("Go on").performClick()
        assertNotEquals(still, tiles())
        assertEquals(listOf("go on"), done)
    }

    @Test
    fun theUpdateCardWaitsForTheStart() {
        compose.mainClock.autoAdvance = false
        state = SignInState.Closed(AuthFailure(AuthFailure.Reason.UpgradeRequired))
        show(isFresh = true)
        compose.mainClock.advanceTimeBy(500)
        compose.onNodeWithText("Update Zeros").assertDoesNotExist()
        compose.mainClock.advanceTimeBy(1_500)
        compose.onNodeWithText("Update Zeros").assertIsDisplayed()
    }

    @Test
    fun aTapSkipsTheStart() {
        compose.mainClock.autoAdvance = false
        show(isFresh = true)
        compose.mainClock.advanceTimeBy(100)
        compose.onRoot().performTouchInput {
            down(topCenter)
            up()
        }
        compose.mainClock.advanceTimeBy(500)
        compose.onNodeWithText("Continue").performClick()
        assertEquals(listOf("continue"), done)
    }

    /** Which of the 16 tiles in the middle of the screen are light. */
    private fun tiles(): List<Boolean> {
        val picture = compose.onRoot().captureToImage()
        val pixels = picture.toPixelMap()
        val tile = compose.density.density * 24
        return List(16) {
            val x = picture.width / 2 + (it % 4 - 1.5f) * tile
            val y = picture.height / 2 + (it / 4 - 1.5f) * tile
            pixels[x.toInt(), y.toInt()] != ZerosColors.bg1
        }
    }

    private companion object {
        val ME = MeResponse(AccountUser("1", "dana@example.invalid", "Dana", null), emptyList())
    }
}
