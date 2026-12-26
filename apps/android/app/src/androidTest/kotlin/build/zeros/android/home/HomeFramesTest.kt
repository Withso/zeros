package build.zeros.android.home

import androidx.activity.ComponentActivity
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.endSwipe
import build.zeros.android.pressBack
import build.zeros.android.swipeBack
import build.zeros.android.useAppWindow
import build.zeros.core.home.AgentStatus
import build.zeros.core.home.Connection
import build.zeros.core.home.GroupKey
import build.zeros.core.home.HomeContent
import build.zeros.core.home.HomeGrouping
import build.zeros.core.home.HomeSort
import build.zeros.core.home.HomeView
import build.zeros.core.home.PullRequestState
import build.zeros.core.home.WorkspaceOwner
import build.zeros.home.HomePlace
import kotlinx.coroutines.CompletableDeferred
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Draws every frame of the design that the app can show, under the number it has there. */
@RunWith(AndroidJUnit4::class)
class HomeFramesTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val home = FakeHome()

    @Before
    fun show() {
        home.organizations = listOf("Zeros", "Withso", "Personal").map { HomeSamples.organization(it) }
        home.open(HomeSamples.ZEROS_TEAM, HomeSamples.state())
        compose.useAppWindow()
        compose.setContent { home.Screens() }
    }

    private fun save(name: String) {
        compose.waitForIdle()
        Screenshots.save(compose.onRoot().captureToImage().asAndroidBitmap(), "home-$name")
    }

    private fun tap(text: String) = compose.onNodeWithText(text).performClick()

    private fun press(label: String) = compose.onNodeWithContentDescription(label).performClick()

    /** The list with other choices, as the View menu would set them. */
    private fun frame(
        name: String,
        view: HomeView,
    ) {
        home.state = HomeSamples.state(view = view)
        save(name)
    }

    @Test
    fun theListInEveryOrder() {
        save("01")
        frame("27", HomeView(sort = HomeSort.Created))
        frame("28", HomeView(sort = HomeSort.Name))
        frame("29", HomeView(isReversed = true))
        frame("30", HomeView(needsYouOnTop = false))
        frame("45", HomeView(showsProjectName = true))
        frame("46", HomeView(isCompact = true))
    }

    @Test
    fun theListUnderEveryFilter() {
        val organization = HomeSamples.ZEROS_TEAM.id
        val internal = "withso/Zeros-Internal"
        frame("31", HomeView(statuses = setOf(AgentStatus.Working)))
        frame("32", HomeView().choose(internal, true, organization))
        frame("33", HomeView(pullRequests = setOf(PullRequestState.Open)))
        frame("34", HomeView(owners = setOf(WorkspaceOwner.Following)))
        frame("35", HomeView(unreadOnly = true))
        frame("36", HomeView(draftOnly = true))
        val statuses = setOf(AgentStatus.NeedsYou, AgentStatus.Working)
        frame(
            "37",
            HomeView(
                statuses = statuses,
            ).choose(internal, true, organization).choose("withso/zeros", true, organization),
        )
        frame("44", HomeView(statuses = setOf(AgentStatus.Working), hidesEmptyGroups = true))
    }

    @Test
    fun theListInEveryGrouping() {
        frame("38", HomeView(grouping = HomeGrouping.Status))
        frame("39", HomeView(grouping = HomeGrouping.Recency))
        frame("40", HomeView(grouping = HomeGrouping.PullRequest))
        frame("41", HomeView(grouping = HomeGrouping.Owner))
        frame("42", HomeView(grouping = HomeGrouping.None))
        frame("43", HomeView(subGrouping = HomeGrouping.Status))
        val sections = home.state.arrangement(HomeSamples.NOW.toInstant(), HomeSamples.NOW.zone).map { it.key }
        frame("05", HomeView().fold(sections.first(), true).fold(sections.last(), true))
        val folded = sections.fold(HomeView(showsArchived = true)) { view, key -> view.fold(key, true) }
        home.state = HomeSamples.state(HomeSamples.active + HomeSamples.archived, view = folded)
        save("48")
    }

    @Test
    fun everyLevelOfTheViewMenu() {
        press("Filter workspaces")
        save("02")
        tap("Sort")
        save("17")
        compose.pressBack()
        tap("Filter")
        save("18")
        for ((name, number) in listOf("Status" to "19", "Repository" to "20", "PR state" to "21", "Owner" to "22")) {
            tap(name)
            if (name == "PR state") home.view = HomeView(pullRequests = setOf(PullRequestState.Open))
            save(number)
            home.view = HomeView()
            compose.pressBack()
        }
        compose.pressBack()
        tap("Group")
        save("23")
        tap("Sub-group")
        home.view = HomeView(subGrouping = HomeGrouping.Status)
        save("24")
        home.view = HomeView()
        compose.pressBack()
        compose.pressBack()
        tap("Show")
        save("26")
        compose.pressBack()
        home.view =
            HomeView(
                statuses = setOf(AgentStatus.NeedsYou, AgentStatus.Working),
                pullRequests = setOf(PullRequestState.Open, null),
                sort = HomeSort.Name,
                grouping = HomeGrouping.Status,
                isCompact = true,
            )
        save("06")
    }

    @Test
    fun theOrganizationsAndTheOrderOfTheSections() {
        press("Account and organization")
        save("03")
        tap("Settings")
        save("settings")
        press("Back")
        home.view = home.view.hide(GroupKey.Repository("withso/0colors"), true)
        press("Filter workspaces")
        tap("Group")
        tap("Reorder sections")
        save("25")
    }

    @Test
    fun theScreensWithoutAList() {
        home.state = HomeSamples.state(emptyList(), HomeContent.Loading)
        save("09")
        home.state = HomeSamples.state(emptyList(), HomeContent.Empty)
        save("10")
        frame("11", HomeView(draftOnly = true, unreadOnly = true))
        home.state = HomeSamples.state(emptyList(), HomeContent.Unavailable)
        save("13")
        home.connection = Connection.Offline
        save("50")
        home.connection = Connection.Live
        home.open(
            HomeSamples.organization("Zeros", hasCloud = false),
            HomeSamples.state(emptyList(), HomeContent.Empty),
        )
        save("51")
        home.place = HomePlace.AccessEnded("Withso")
        save("access-09")
        home.place = HomePlace.NoOrganization
        save("access-10")
        home.place = HomePlace.DeletionScheduled(HomeSamples.DELETION, isRestoring = false, hasFailed = false)
        save("access-11")
    }

    @Test
    fun everyNotice() {
        home.connection = Connection.Offline
        save("12")
        home.connection = Connection.Reconnecting
        save("52")
        home.connection = Connection.Live
        home.state = home.state.copy(isMissed = true)
        save("14")
        home.open(HomeSamples.organization("Zeros", seat = "free"), HomeSamples.state())
        save("15")
    }

    @Test
    fun search() {
        val opened = with(HomeSamples) { listOf(parity, remote, cities, claude, palette) }.map { it.id }
        home.view = opened.asReversed().fold(home.view) { view, id -> view.open(id) }
        press("Search")
        save("07")
        val field = compose.onNodeWithText("Agents and workspaces…")
        field.performClick()
        field.performTextInput("cont")
        save("08")
        press("Clear")
        field.performTextInput("palette exprot")
        compose.onNodeWithText("No results for “palette exprot”").assertIsDisplayed()
        save("49")
    }

    /** What shows while a finger swipes back, a little of the way and as far as it goes. */
    @Test
    fun swipingBack() {
        fun swipe(name: String) {
            for ((step, progress) in listOf("start" to .1f, "end" to 1f)) {
                compose.swipeBack(progress)
                save("back-$name-$step")
                compose.endSwipe(turnsRound = step == "start")
            }
        }
        press("Search")
        swipe("search")
        press("Account and organization")
        tap("Settings")
        swipe("settings")
        press("Filter workspaces")
        tap("Group")
        swipe("group")
        swipe("view")
    }

    @Test
    fun pullingTheListDown() {
        home.answer = CompletableDeferred()
        compose.mainClock.autoAdvance = false
        val list = compose.onNodeWithText("iOS app coordinator")
        list.performTouchInput {
            down(center)
            // The first part is what tells a pull from a tap.
            moveBy(Offset(0f, viewConfiguration.touchSlop + 60.dp.toPx()))
        }
        compose.mainClock.advanceTimeBy(100)
        save("54")
        list.performTouchInput {
            moveBy(Offset(0f, 40.dp.toPx()))
            up()
        }
        compose.mainClock.advanceTimeBy(600)
        save("55")
        home.answer.complete(Unit)
        compose.mainClock.advanceTimeBy(1_000)
        save("56")
    }
}
