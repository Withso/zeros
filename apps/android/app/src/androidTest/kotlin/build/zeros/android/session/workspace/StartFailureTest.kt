package build.zeros.android.session.workspace

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.composer.above.LocalWorkspaceSleep
import build.zeros.composer.above.WakeRow
import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceState
import build.zeros.core.changes.Wakefulness
import build.zeros.session.workspace.WorkspaceAsleepPage
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import build.zeros.session.R as SessionR

/** Why a workspace didn't start, for every reason that has words of its own. */
@RunWith(AndroidJUnit4::class)
class StartFailureTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val stage by lazy { WorkspaceStage(compose) }
    private val workspace = MutableStateFlow(DetailsSamples.workspace(WorkspaceState.Stopped))
    private var longest by mutableStateOf<String?>(null)

    /** Every code that has a sentence is in the name of that sentence. The others share one, or come with a newer server. */
    private val codes =
        SessionR.string::class.java.fields
            .map { it.name }
            .filter { it.startsWith(NAME) && !it.startsWith(NAME + "again") }
            .map { it.removePrefix(NAME) } +
            listOf(
                "mcp_repository_identity_required",
                "cloud_repository_setup_review_required",
                "cloud_environment_not_found",
                "mcp_limit",
                "workspace_creator_required",
                "member_access_revoked",
                "of_a_newer_server",
            )

    private fun said(change: (Workspace) -> Workspace): String {
        workspace.value = change(DetailsSamples.workspace())
        compose.waitForIdle()
        val words = SemanticsMatcher.keyIsDefined(SemanticsProperties.Text) and !hasClickAction()
        val node = compose.onNode(words).fetchSemanticsNode()
        return node.config[SemanticsProperties.Text].joinToString()
    }

    @Test
    fun itSaysWhyAndNeverToGiveUpWorkThatIsKept() {
        stage.show {
            val sleep = ChangesSamples.rememberSleep(workspace = workspace)
            CompositionLocalProvider(LocalWorkspaceSleep provides sleep) {
                when (val words = longest) {
                    null -> WorkspaceAsleepPage(sleep)
                    else -> Box(Modifier.width(320.dp)) { WakeRow(Wakefulness.Failed, words) {} }
                }
            }
        }
        assertTrue("${codes.size}", codes.size > 30)
        val sentences = mutableSetOf<String>()
        for (code in codes) {
            for (isTeam in listOf(false, true)) {
                for (until in listOf(null, "")) {
                    val shown =
                        listOf(WorkspaceState.Stopped, WorkspaceState.Failed).map { state ->
                            said {
                                it.copy(
                                    state = ServerValue.Known(state),
                                    errorCode = code,
                                    recoverable = state == WorkspaceState.Failed,
                                    canExecute = true.takeIf { isTeam },
                                    wakesOnUseUntil = until,
                                )
                            }
                        }
                    val words = shown.first()
                    val case = "$code, team $isTeam, rules ${until != null}: $words"
                    assertEquals(case, words, shown.last())
                    assertFalse(case, GIVES_UP.containsMatchIn(words))
                    assertFalse(case, (if (until == null) "wake it" else "start it") in words.lowercase())
                    assertFalse(case, words.endsWith("to try again."))
                    sentences += words
                }
            }
        }
        // Each of the known ones is a reason of its own, not only that it didn't start.
        assertTrue("$sentences", sentences.size > 12)

        stage.fontScale = 2f
        longest = sentences.maxBy { it.length }
        compose.waitForIdle()
        val reason = compose.onNodeWithText(longest.orEmpty()).assertIsDisplayed().getUnclippedBoundsInRoot()
        assertTrue("${reason.bottom - reason.top}", reason.bottom - reason.top <= 150.dp)
        val button = compose.onNodeWithText("Wake workspace").assertIsDisplayed().getUnclippedBoundsInRoot()
        assertTrue("$button below $reason", button.top >= reason.bottom && button.right <= 320.dp)
        stage.save("wake-reason-large")
    }

    private companion object {
        const val NAME = "workspace_details_failed_"
        val GIVES_UP = Regex("delete|new workspace|new one|unavailable", RegexOption.IGNORE_CASE)
    }
}
