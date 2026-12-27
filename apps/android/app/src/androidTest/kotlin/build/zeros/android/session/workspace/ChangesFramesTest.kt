package build.zeros.android.session.workspace

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.padding
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.OnPhone
import build.zeros.android.session.SessionSamples
import build.zeros.core.changes.TurnPullRequest
import build.zeros.core.home.PullRequestState
import build.zeros.session.SessionFrame
import build.zeros.session.workspace.TurnChangesBox
import build.zeros.session.workspace.WorkspaceAsleepPage
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Draws the changes and files of the design under the numbers that they have there. */
@RunWith(AndroidJUnit4::class)
class ChangesFramesTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val stage by lazy { WorkspaceStage(compose) }
    private val changes = FakeChanges()

    @Test
    fun theEndOfATurn() {
        val pullRequest = TurnPullRequest(412, "Working rows use the run stream", PullRequestState.Open)
        stage.show {
            OnPhone {
                SessionFrame(
                    title = SessionSamples.title,
                    onBack = {},
                    onSessions = {},
                    onMore = {},
                    isCovered = false,
                    field = { SessionSamples.Field() },
                ) { padding ->
                    ChangesSamples.Turn(Modifier.padding(padding)) {
                        TurnChangesBox(ChangesSamples.files, pullRequest, onChanges = {}, onPullRequest = {})
                    }
                }
            }
        }
        stage.save("108")
    }

    @Test
    fun allChangedFiles() {
        stage.show { OnPhone { changes.Pages() } }
        stage.save("109")
        changes.state = changes.state.copy(offersPullRequest = true)
        stage.save("111")
    }

    @Test
    fun oneFile() {
        changes.state =
            changes.state.copy(file = ChangesSamples.open(0).copy(position = 2, before = ChangesSamples.files.files[1]))
        stage.show { OnPhone { changes.Pages() } }
        stage.save("110")
    }

    @Test
    fun aFileWhileTheWorkspaceSleeps() {
        stage.show {
            OnPhone {
                ChangesSamples.FileOfTheChat("menu-rules.md", "zeros · Asleep") {
                    WorkspaceAsleepPage(ChangesSamples.rememberSleep())
                }
            }
        }
        stage.save("151")
    }
}
