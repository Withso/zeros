package build.zeros.android.session.workspace

import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.OnPhone
import build.zeros.android.Screenshots
import build.zeros.android.session.SessionSamples
import build.zeros.core.changes.TurnPullRequest
import build.zeros.core.home.PullRequestState
import build.zeros.core.pulls.CheckOutcome
import build.zeros.core.pulls.MergeFailure
import build.zeros.core.pulls.MergeOffer
import build.zeros.core.pulls.PullRequestCheck
import build.zeros.core.pulls.PullRequestFailure
import build.zeros.core.pulls.PullRequestPageState
import build.zeros.core.pulls.PullRequestStanding
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.session.SessionFrame
import build.zeros.session.workspace.TurnChangesBox
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Draws the pull request in every state, the drawn ones under their number. */
@RunWith(AndroidJUnit4::class)
class PullsFramesTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val stage = WorkspaceStage(compose)
    private val pulls = FakePulls()

    @After
    fun restoreText() = compose.useTextSizeOfThePhone()

    @Before
    fun useDrawnText() = compose.useTextSize(DRAWN_TEXT)

    private fun show(content: @Composable () -> Unit) = stage.show { OnPhone { content() } }

    /**
     * The page, its shade and the question in the middle. A picture of a window of its own holds only the window, or
     * the page instead of it where there is no screen, so both views draw themselves.
     */
    private fun saveQuestion(name: String) {
        compose.waitForIdle()
        val dialog = (compose.onNode(isDialog()).fetchSemanticsNode().root as ViewRootForTest).view
        val page = compose.activity.window.decorView
        val picture = Bitmap.createBitmap(page.width, page.height, Bitmap.Config.ARGB_8888)
        compose.runOnUiThread {
            with(Canvas(picture)) {
                page.draw(this)
                drawColor(android.graphics.Color.argb(SHADE, 0, 0, 0))
                translate((width - dialog.width) / 2f, (height - dialog.height) / 2f)
                dialog.draw(this)
            }
        }
        Screenshots.save(picture, "session-$name")
    }

    @Test
    fun drawnPages() {
        pulls.show(PullsSamples.open)
        show { pulls.Page() }
        stage.save("112")

        pulls.conflictingFiles = listOf("Sources/ActivityLead.swift")
        pulls.show(PullsSamples.needsAttention)
        stage.save("113")

        pulls.show(PullsSamples.ready)
        stage.save("114")

        compose.onNodeWithText("Merge").performClick()
        saveQuestion("150")
    }

    @Test
    fun otherWaysToMerge() {
        pulls.show(PullsSamples.ready)
        show { pulls.Page() }
        compose.onNodeWithContentDescription("More ways to merge").performClick()
        stage.save("pull-ways")
    }

    @Test
    fun logOfACheck() {
        pulls.show(PullsSamples.needsAttention)
        show { pulls.Page() }
        compose.onNodeWithText("Checks").performClick()
        compose.onNodeWithText("Simulator UI").performClick()
        stage.save("pull-log")
    }

    @Test
    fun pagesThatAreNotDrawn() {
        show { pulls.Page() }
        pulls.state = PullRequestPageState(isLoading = true)
        stage.save("pull-loading")
        pulls.state = PullRequestPageState(PullsSamples.known, isLoading = true)
        stage.save("pull-known")
        pulls.state = PullRequestPageState(failure = PullRequestFailure.NotFound)
        stage.save("pull-not-found")
        pulls.state = PullRequestPageState(failure = PullRequestFailure.Missed)
        stage.save("pull-missed")
        pulls.state = PullRequestPageState(PullsSamples.known, failure = PullRequestFailure.NoConnection)
        stage.save("pull-no-connection")
        pulls.state =
            PullRequestPageState(PullsSamples.open, failure = PullRequestFailure.Missed, isMissed = true)
        stage.save("pull-old")
        pulls.state = PullRequestPageState(PullsSamples.known, isViewOnly = true)
        stage.save("pull-view-only")

        for (standing in listOf(
            PullRequestStanding.Draft,
            PullRequestStanding.Merged,
            PullRequestStanding.Closed,
        )) {
            pulls.show(PullsSamples.pull(standing))
            stage.save("pull-${standing.name.lowercase()}")
        }
        val waiting =
            listOf(
                PullsSamples.check("Deploy", 0, CheckOutcome.Waiting),
                PullsSamples.unitTests,
                PullRequestCheck("Android build", CheckOutcome.Expected),
            )
        pulls.show(PullsSamples.pull(PullRequestStanding.Open, waiting))
        stage.save("pull-waiting")
    }

    @Test
    fun mergesThatDontWork() {
        show { pulls.Page() }
        pulls.state = PullRequestPageState(PullsSamples.ready, isMerging = true)
        stage.save("pull-merging")
        pulls.state = PullRequestPageState(PullsSamples.ready, mergeFailure = MergeFailure.Changed)
        stage.save("pull-changed")
        pulls.show(PullsSamples.ready.copy(merge = MergeOffer.NoPermission))
        stage.save("pull-no-permission")
        pulls.isAgentWorking = true
        pulls.show(PullsSamples.ready)
        stage.save("pull-agent-working")
    }

    @Test
    fun largeText() {
        stage.fontScale = 2f
        compose.useTextSize(2f)
        pulls.conflictingFiles = listOf("ActivityLead.swift")
        pulls.show(PullsSamples.needsAttention)
        stage.show { pulls.Page() }
        stage.save("pull-large")
        pulls.show(PullsSamples.ready)
        stage.save("pull-large-ready")
        compose.onNodeWithText("Merge").performClick()
        saveQuestion("pull-large-question")
    }

    private companion object {
        /** How dark the page behind a question is, of 255. */
        const val SHADE = 128
    }
}
