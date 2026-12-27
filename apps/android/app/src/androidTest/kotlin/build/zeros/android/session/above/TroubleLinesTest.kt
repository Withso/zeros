package build.zeros.android.session.above

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.session.SessionSamples
import build.zeros.design.ZerosPill
import build.zeros.session.above.AboveNotice
import build.zeros.session.above.NotSavedCard
import build.zeros.session.above.NotSureIfStoppedCard
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The pills and small cards of stopping and sending, under the number of their drawing. */
@RunWith(AndroidJUnit4::class)
class TroubleLinesTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val stage by lazy { AboveStage(compose, SessionSamples.finished) }

    @Before
    fun open() = stage.open()

    private fun notice(
        name: String,
        notice: AboveNotice,
        words: String,
    ) {
        stage.show(notice = { ZerosPill(notice.words) }) {}
        compose.onNodeWithText(words).assertIsDisplayed()
        stage.screenshot("session-$name")
    }

    @Test
    fun theNotices() {
        notice("105-finished", AboveNotice.AlreadyFinished, "Already finished")
        notice("107-newer-turn", AboveNotice.NewerTurnRuns, "A newer turn runs")
        notice("127-cloud-off", AboveNotice.CloudIsOff, "Cloud workspaces are off")
    }

    @Test
    fun notSureIfItStopped() {
        var checks = 0
        stage.behind = SessionSamples.running
        stage.show(isNew = true) { NotSureIfStoppedCard({ checks++ }) }
        compose.onNodeWithText("Not sure if it stopped").assertIsDisplayed()
        stage.screenshot("session-106-not-sure")
        stage.press("Check")
        assertEquals("the card just came", 0, checks)
        stage.letStand()
        stage.press("Check")
        assertEquals(1, checks)
    }

    @Test
    fun theMessageCouldNotBeKept() {
        var tries = 0
        stage.show(words = "also update the design gallery") { NotSavedCard({ tries++ }) }
        compose.onNodeWithText("Phone is full, not saved").assertIsDisplayed()
        stage.screenshot("session-147-not-saved")
        stage.press("Try again")
        assertEquals(1, tries)
    }
}
