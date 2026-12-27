package build.zeros.android.session

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleWorkspace
import build.zeros.android.pressBack
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith

/** From Home into a workspace and back, with the real core and a server in memory. */
@RunWith(AndroidJUnit4::class)
class SessionFlowTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val workspace = app.cloud.running

    @Before
    fun openHome() {
        app.start()
        waitForHome()
    }

    private fun waitForHome() {
        app.waitUntil { app.cloud.workspaces.all { isShown(it) } }
    }

    private fun isShown(workspace: SampleWorkspace) =
        compose.onAllNodes(hasText(workspace.name)).fetchSemanticsNodes().isNotEmpty()

    /** The whole of the bar's title is one element for a screen reader. */
    private val title get() = compose.onNode(hasText(workspace.name) and hasText("zeros", substring = true))

    private fun openWorkspace() {
        compose.onNodeWithText(workspace.name).performClick()
        app.waitUntil { title.isDisplayed() }
    }

    @Test
    fun aTapOnHomeOpensTheWorkspaceAndBackLeadsThere() {
        openWorkspace()
        compose.onNodeWithText(app.cloud.asleep.name).assertDoesNotExist()
        compose.onNodeWithContentDescription("Back").performClick()
        waitForHome()

        openWorkspace()
        compose.pressBack()
        waitForHome()
        compose.onNodeWithText(workspace.name).assertIsDisplayed()
    }
}
