package build.zeros.android

import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isSelected
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.cloud.SampleCreation
import build.zeros.android.cloud.SampleProject
import build.zeros.android.cloud.SampleRefusal
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Where the parts of the sheets stand that a new session has for its project and its branch. */
@RunWith(AndroidJUnit4::class)
class NewSessionSheetsTest {
    private val stage = CreationStage()

    @get:Rule val rules = stage.rules

    private val DpRect.middle: Dp get() = (top + bottom) / 2

    private fun assertNear(
        expected: Dp,
        actual: Dp,
    ) = assertEquals(expected.value, actual.value, 1.2f)

    private fun CreationStage.words(value: String) =
        compose.onNodeWithText(value, useUnmergedTree = true).getUnclippedBoundsInRoot()

    private fun CreationStage.allProjects() {
        setup.projects = listOf(project, SampleProject("docs", personal = true))
        start()
        write()
        tap("Choose project")
        tap("All projects")
        see("Only you")
    }

    @Test
    fun theRowsStandApartFromTheSearch() =
        with(stage) {
            allProjects()
            tap("zeros")
            ready()
            tap("zeros")
            tap("Project")
            tap("All projects")
            see("Only you")
            val search = words("Search projects")
            assertNear(56.dp, search.left)
            val row = compose.onNode(hasText("zeros") and isSelected()).assertHeightIsEqualTo(46.dp)
            val place = row.getUnclippedBoundsInRoot()
            assertNear(8.dp, place.left)
            // Half of the field, which is 44 high, and 8 more.
            assertNear(search.middle + 30.dp, place.top)
            assertNear(16.dp, words("Only you").left)
        }

    @Test
    fun whatIsNotFoundStandsFreelyBelowTheSearch() =
        with(stage) {
            allProjects()
            compose.onNode(hasSetTextAction()).performTextInput("webiste")
            see("No project found.")
            assertNear(words("Projects").middle + 46.dp, words("webiste").middle)
            assertNear(words("webiste").middle + 69.5.dp, words("No project found.").middle)
        }

    @Test
    fun aFailureStandsInTheMiddleOfTheRoomLeft() =
        with(stage) {
            start { cloud.routes[SampleCreation.PROJECTS] = { throw SampleRefusal(503, "unavailable") } }
            write()
            tap("Choose project")
            see("Couldn’t load projects.")
            val sheet = words("Projects").middle
            assertEquals(197.0, (words("Couldn’t load projects.").middle - sheet).value.toDouble(), 6.0)
        }

    /** As in the small part of a split screen. The room above the words is a share of the window. */
    @Test
    fun aFailureHasRoomInALowWindow() =
        with(stage) {
            app.screenSize = DpSize(411.dp, 270.dp)
            val branches = "GET ${SampleCreation.BASE}/github/repositories/withso/zeros/branches"
            start { cloud.routes[branches] = { throw SampleRefusal(503, "unavailable") } }
            write()
            ready()
            tap("zeros")
            tap("Start from")
            see("Search by name")
            text("Start from").performTouchInput { swipeUp(endY = -120.dp.toPx()) }
            see("Couldn’t load branches.")
        }
}
