package build.zeros.android.session.workspace

import android.content.Intent
import android.os.SystemClock
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.android.SampleActivity
import build.zeros.android.StartOver
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith

/** The page of a pull request in a phone that is turned, for which Android makes the activity anew. */
@RunWith(AndroidJUnit4::class)
class PullsTurnTest {
    private val compose = createAndroidComposeRule<SampleActivity>()

    /** Each test has a sample of its own. */
    @get:Rule
    val rules: TestRule = RuleChain.outerRule(StartOver()).around(compose)

    private fun waitFor(what: SemanticsMatcher) =
        compose.waitUntil(WAIT) {
            SystemClock.sleep(50)
            compose.waitForIdle()
            compose.onAllNodes(what).fetchSemanticsNodes().isNotEmpty()
        }

    private fun waitFor(text: String) = waitFor(hasText(text))

    private fun tap(text: String) {
        waitFor(text)
        compose.onNodeWithText(text).performClick()
    }

    private fun turn() = compose.activityRule.scenario.recreate()

    private fun play(vararg scenes: String) {
        for (scene in scenes) {
            val intent = Intent().putExtra("scene", scene)
            compose.runOnUiThread {
                InstrumentationRegistry.getInstrumentation().callActivityOnNewIntent(compose.activity, intent)
            }
        }
        compose.waitForIdle()
    }

    /** The page reads everything when it opens, so nobody waits for its next look. */
    private fun open() {
        tap("iOS native redesign")
        waitFor(hasText("Working rows", substring = true))
        compose.onNodeWithContentDescription("More").performClick()
        tap("Workspace details")
        tap("#412 · Open")
    }

    @Test
    fun aFailedCheckStillShowsItsLog() {
        val line = "Error: Process completed with exit code 1."
        play("pull-failed")
        open()
        waitFor("Workspace status")
        compose.onNodeWithContentDescription("Show more").performSemanticsAction(SemanticsActions.Expand)
        tap("Checks")
        tap("Simulator UI")
        waitFor(line)
        turn()
        waitFor(line)
    }

    @Test
    fun theQuestionAndTheReasonOfARefusedMergeStay() {
        val question = "Merge #412 into main?"
        val refused = hasText("GitHub didn’t allow this merge.", substring = true)
        play("pull-ready", "pull-blocked")
        open()
        tap("Merge")
        waitFor(question)
        turn()
        waitFor(question)
        compose.onNode(hasText("Merge") and hasAnyAncestor(isDialog())).performClick()
        waitFor(refused)
        turn()
        waitFor(refused)

        compose.onNodeWithContentDescription("Close").performClick()
        waitFor(hasText("Working rows", substring = true))
        compose.onNodeWithContentDescription("More").performClick()
        tap("Workspace details")
        tap("#412 · Open")
        waitFor("Merge")
        compose.onNode(refused).assertDoesNotExist()
    }

    private companion object {
        /** In milliseconds, for the slowest emulator. */
        const val WAIT = 20_000L
    }
}
