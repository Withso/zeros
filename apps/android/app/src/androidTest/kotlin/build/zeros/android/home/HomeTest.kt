package build.zeros.android.home

import android.graphics.Color
import androidx.activity.ComponentActivity
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Text
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsEqualTo
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.compose.ui.unit.width
import androidx.test.ext.junit.runners.AndroidJUnit4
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
import build.zeros.design.ZerosColors
import build.zeros.home.HomePlace
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import kotlin.math.abs

/** What taps, gestures, Back and a screen reader do on Home. */
@RunWith(AndroidJUnit4::class)
class HomeTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val home = FakeHome()
    private val screens = StateRestorationTester(compose)

    @Before
    fun show() {
        home.organizations = listOf("Zeros", "Withso").map { HomeSamples.organization(it) }
        home.open(HomeSamples.ZEROS_TEAM, HomeSamples.state())
        compose.useAppWindow()
        screens.setContent { home.Screens() }
    }

    @Test
    fun aHeadingFoldsItsGroup() {
        val heading = compose.onNodeWithContentDescription("zeros, 4 workspaces")
        heading.assert(SemanticsMatcher.keyIsDefined(SemanticsActions.Collapse))
        heading.performClick()
        heading.assert(SemanticsMatcher.keyIsDefined(SemanticsActions.Expand))
        gone(REMOTE)
        press("zeros, 4 workspaces")
        seen(REMOTE)
    }

    @Test
    fun aRowSaysWhatTheEyeSees() {
        compose.onNodeWithText("Parity executor").assertSays("Working, 1 open pull request")
        compose.onNodeWithText("Docs cleanup").assertSays("3 days ago, 1 draft pull request, Unsent draft")
        home.view = HomeView(showsProjectName = true, sort = HomeSort.Name).groupedBy(HomeGrouping.None)
        compose.onNodeWithText("Bedrock PR review").assertSays("Asleep, 1 merged pull request, Zeros, Zeros-Internal")
    }

    @Test
    fun whatIsNotBuiltYetSaysSo() {
        compose.mainClock.autoAdvance = false
        val taps = listOf(compose.onNodeWithText(COORDINATOR), compose.onNodeWithText("Plan, ask, build…"))
        for (place in taps + compose.onNodeWithContentDescription("Dictate")) {
            place.performClick()
            compose.mainClock.advanceTimeBy(200)
            seen("Not on Android yet")
            compose.mainClock.advanceTimeBy(3_000)
            gone("Not on Android yet")
        }
        assertEquals(listOf("open ios-app-coordinator"), home.done)
    }

    @Test
    fun aWorkspaceOpensOverHomeAndBackLeadsThere() {
        home.workspace = { id, onBack -> Text("open $id", Modifier.fillMaxSize().clickable(onClick = onBack)) }
        val opened = "open ios-app-coordinator"
        tap(COORDINATOR)
        seen(opened)
        gone("Not on Android yet")
        screens.emulateSavedInstanceStateRestore()
        seen(opened)
        compose.swipeBack(.6f)
        compose.endSwipe()
        gone(opened)
        press("Search")
        tap(COORDINATOR)
        tap(opened)
        compose.onNodeWithContentDescription("Search").assertIsSelected()
    }

    @Test
    fun aWorkspaceIsOnlyOpenInItsOrganization() {
        home.workspace = { id, onBack -> Text("open $id", Modifier.fillMaxSize().clickable(onClick = onBack)) }
        val opened = "open ios-app-coordinator"
        val first = home.place as HomePlace.Inside
        tap(COORDINATOR)
        seen(opened)
        home.place = HomePlace.Opening
        seen(opened)
        home.open(HomeSamples.organization("Withso"), HomeSamples.state())
        gone(opened)
        seen(COORDINATOR)
        home.open(first.organization, first.state)
        gone(opened)
        seen(COORDINATOR)
    }

    @Test
    fun aWorkspaceComesFromTheSideAndLeavesThere() {
        home.workspace = { _, onBack -> Text("open", Modifier.clickable(onClick = onBack)) }
        val open = compose.onNodeWithText("open", useUnmergedTree = true)
        compose.mainClock.autoAdvance = false
        compose.onNodeWithText(COORDINATOR).performClick()
        compose.mainClock.advanceTimeBy(100)
        assertTrue(open.fetchSemanticsNode().boundsInRoot.left > 0f)
        compose.mainClock.advanceTimeBy(600)
        assertEquals(0f, open.fetchSemanticsNode().boundsInRoot.left)
        compose.onNodeWithText(COORDINATOR).assertDoesNotExist()

        open.performClick()
        compose.mainClock.advanceTimeBy(100)
        assertTrue(
            compose
                .onNodeWithText(COORDINATOR)
                .fetchSemanticsNode()
                .boundsInRoot.left < 0f,
        )
        compose.mainClock.advanceTimeBy(600)
        open.assertDoesNotExist()
    }

    /** A person taps on what they see: neither on what has just faded, nor on what a new screen covers. */
    @Test
    fun onlyTheCurrentScreenTakesTouches() {
        press(ACCOUNT)
        tap("Settings")
        val signOut =
            compose
                .onNodeWithText("Sign out")
                .fetchSemanticsNode()
                .boundsInRoot.center
        compose.mainClock.autoAdvance = false
        compose.pressBack()
        compose.mainClock.advanceTimeBy(64)
        compose.onRoot().performTouchInput { click(signOut) }
        compose.mainClock.advanceTimeBy(100)
        assertEquals(emptyList<String>(), home.done)
        // The list needn't wait until everything stands still.
        compose.onNodeWithText(COORDINATOR).performClick()
        compose.mainClock.advanceTimeBy(64)
        assertEquals(listOf("open ios-app-coordinator"), home.done)
    }

    @Test
    fun aSecondTapDoesNotReachTheListBelow() {
        home.workspace = { _, _ -> Text("open") }
        val row =
            compose
                .onNodeWithText(COORDINATOR)
                .fetchSemanticsNode()
                .boundsInRoot.center
        compose.mainClock.autoAdvance = false
        repeat(2) {
            compose.onRoot().performTouchInput { click(row) }
            compose.mainClock.advanceTimeBy(100)
        }
        assertEquals(listOf("open ios-app-coordinator"), home.done)
    }

    @Test
    fun backLeadsOneLevelUpAndLeavesHomeToTheSystem() {
        press(VIEW)
        tap("Filter")
        tap("Repository")
        seen("withso/zeros")
        compose.pressBack()
        seen("Unread only")
        compose.pressBack()
        seen("Compact view")
        compose.pressBack()
        gone("Compact view")
        press("Search")
        seen("Agents and workspaces…")
        compose.pressBack()
        seen("Plan, ask, build…")
        press(ACCOUNT)
        compose.pressBack()
        gone("Settings")
        assertFalse(compose.runOnUiThread { compose.activity.onBackPressedDispatcher.hasEnabledCallbacks() })
    }

    /** The logo of a section stands so far at the side that Search uncovers it. */
    @Test
    fun aSwipeBackShowsWhatLiesBehind() {
        val section = compose.onNodeWithContentDescription("zeros, 4 workspaces").getUnclippedBoundsInRoot()

        fun side(): List<Int> {
            val screen = compose.onRoot().captureToImage().toPixelMap()
            return with(compose.density) {
                val rows = section.top.roundToPx()..<section.bottom.roundToPx()
                rows.flatMap { y -> (0..<28.dp.roundToPx()).map { x -> screen[x, y].toArgb() } }
            }
        }
        // Until the logo is decoded, its letter stands there.
        compose.waitUntil(5_000) { Color.WHITE in side() }
        val before = side()
        press("Search")
        assertNotEquals(before, side())
        compose.swipeBack(1f)
        // Darker than usual, since the finger still holds the other screen.
        val ground = ZerosColors.bg1.toArgb()
        val differences =
            side().zip(before) { now, usual ->
                listOf(Color::red, Color::green, Color::blue).maxOf { part ->
                    abs(part(now) - part(ground) - .55f * (part(usual) - part(ground)))
                }
            }
        assertEquals(0f, differences.max(), 2f)
        seen("Agents and workspaces…")
    }

    @Test
    fun theNextSwipeNeedNotWaitForTheLastOne() {
        press("Search")
        press(ACCOUNT)
        tap("Settings")
        seen("Sign out")
        compose.mainClock.autoAdvance = false
        repeat(2) {
            compose.swipeBack(.6f)
            compose.endSwipe()
            // Less than the time in which what was left fades.
            repeat(3) {
                compose.mainClock.advanceTimeByFrame()
                compose.waitForIdle()
            }
        }
        compose.mainClock.autoAdvance = true
        compose.waitForIdle()
        seen("Plan, ask, build…")
        gone("Sign out")
        gone("Agents and workspaces…")
    }

    /** Nothing has happened when the finger turns round. */
    @Test
    fun aSwipeBackCanStillTurnRound() {
        fun follows(
            text: String,
            behind: String,
        ) {
            val before = compose.onNodeWithText(text).fetchSemanticsNode().boundsInRoot
            compose.swipeBack(.6f)
            val moved = compose.onNodeWithText(text).fetchSemanticsNode().boundsInRoot
            assertTrue("$text shrinks", moved.width < before.width)
            compose.endSwipe(turnsRound = true)
            assertEquals(before, compose.onNodeWithText(text).fetchSemanticsNode().boundsInRoot)
            compose.swipeBack(.6f)
            compose.endSwipe()
            gone(text)
            seen(behind)
        }
        press("Search")
        follows("Agents and workspaces…", behind = "Plan, ask, build…")
        press(ACCOUNT)
        tap("Settings")
        follows("Sign out", behind = "Plan, ask, build…")
        press(VIEW)
        tap("Filter")
        tap("Repository")
        follows("withso/zeros", behind = "Unread only")
        follows("Unread only", behind = "Compact view")
        compose.swipeBack(.6f)
        compose.endSwipe()
        gone("Compact view")
        seen("Plan, ask, build…")
        assertFalse(compose.runOnUiThread { compose.activity.onBackPressedDispatcher.hasEnabledCallbacks() })
    }

    @Test
    fun aMenuIsOnlyAsWideAsItsNames() {
        fun width() =
            compose
                .onNode(
                    SemanticsMatcher.keyIsDefined(SemanticsProperties.PaneTitle),
                ).getUnclippedBoundsInRoot()
                .width
        press(VIEW)
        width().assertIsEqualTo(200.dp, "the menu with short names")
        val rows = listOf("Sort", "Filter").map { compose.onNodeWithText(it).getUnclippedBoundsInRoot().top }
        (rows[1] - rows[0]).assertIsEqualTo(44.dp, "from one row to the next")
        tap("Group")
        assertTrue(width() > 200.dp)
        compose.pressBack()
        val long = "example/" + "a-repository-with-a-long-name-".repeat(3)
        home.state =
            HomeSamples.state(
                listOf(HomeSamples.cities.run { copy(workspace = workspace.copy(repository = long)) }),
            )
        tap("Filter")
        tap("Repository")
        width().assertIsEqualTo(280.dp, "the menu with a long name")
        (compose.onNodeWithText(long).getUnclippedBoundsInRoot().height).assertIsEqualTo(44.dp, "one line")
    }

    @Test
    fun theArrowOfAMenuLeadsBackToo() {
        press(VIEW)
        tap("Group")
        tap("Sub-group")
        tap("Sub-group")
        seen("Reorder sections")
        tap("Group")
        seen("Compact view")
    }

    @Test
    fun aTapBesideAMenuClosesOnlyTheMenu() {
        press(VIEW)
        gone(COORDINATOR)
        compose.onRoot().performTouchInput { click(Offset(20.dp.toPx(), centerY)) }
        seen(COORDINATOR)
        gone("Compact view")
        assertEquals(emptyList<String>(), home.done)
    }

    @Test
    fun choicesStayOpenAndCanBeReset() {
        press(VIEW)
        tap("Sort")
        compose.onNodeWithText("Last updated").assertIsSelected()
        gone("Reset")
        tap("Name")
        compose.onNodeWithText("Name").assertIsSelected()
        tap("Z to A")
        assertEquals(HomeView(sort = HomeSort.Name, isReversed = true), home.view)
        tap("Reset")
        compose.onNodeWithText("Newest first").assertIsSelected()
        assertEquals(HomeView(), home.view)
    }

    @Test
    fun filtersAddUp() {
        press(VIEW)
        tap("Filter")
        tap("Status")
        tap("Working")
        tap("Idle")
        compose.onNodeWithText("Working").assertIsOn()
        tap("Idle")
        compose.onNodeWithText("Idle").assertIsOff()
        assertEquals(setOf(AgentStatus.Working), home.view.statuses)
        repeat(3) { compose.pressBack() }
        seen("Parity executor")
        gone(COORDINATOR)
    }

    /** What stays can come from far below, and would lie over them. */
    @Test
    fun rowsThatAFilterTakesOutAreGoneBeforeOthersMove() {
        home.state = HomeSamples.state(HomeSamples.active + more(10..29))
        home.view = HomeView(grouping = HomeGrouping.None, needsYouOnTop = false)
        compose.waitForIdle()
        val row = compose.onNodeWithText(REMOTE).getUnclippedBoundsInRoot()

        fun drawn(): Boolean {
            val picture = compose.onRoot().captureToImage().toPixelMap()
            val lines = with(compose.density) { row.top.roundToPx()..<row.bottom.roundToPx() }
            return lines.any { y -> (0..<picture.width).any { x -> picture[x, y] != picture[1, 1] } }
        }
        assertTrue(drawn())
        compose.mainClock.autoAdvance = false
        home.view = home.view.copy(statuses = setOf(AgentStatus.Working))
        repeat(3) {
            compose.waitForIdle()
            compose.mainClock.advanceTimeByFrame()
        }
        gone(REMOTE)
        assertFalse(drawn())
    }

    @Test
    fun anEmptyListLeadsBackToTheWorkspaces() {
        home.view = HomeView(unreadOnly = true, draftOnly = true)
        tap("Reset filters")
        seen(COORDINATOR)
        // Without a filter, only hidden sections can leave it empty.
        val sections = home.state.arrangement(HomeSamples.NOW.toInstant(), HomeSamples.NOW.zone).map { it.key }
        home.view = sections.fold(home.view) { view, key -> view.hide(key, true) }
        tap("Reset filters")
        seen(COORDINATOR)
    }

    @Test
    fun pullingDownReadsOnce() {
        home.answer = CompletableDeferred()
        compose.mainClock.autoAdvance = false
        pull()
        compose.mainClock.advanceTimeBy(600)
        compose.onNodeWithContentDescription("Refreshing").assertIsDisplayed()
        pull()
        compose.mainClock.advanceTimeBy(600)
        assertEquals(listOf("refresh"), home.done)
        home.answer.complete(Unit)
        compose.mainClock.advanceTimeBy(1_000)
        compose.onNodeWithContentDescription("Refreshing").assertDoesNotExist()
    }

    @Test
    fun aFastAnswerDoesNotLetTheLoaderFlash() {
        compose.mainClock.autoAdvance = false
        pull()
        compose.mainClock.advanceTimeBy(400)
        compose.onNodeWithContentDescription("Refreshing").assertIsDisplayed()
        compose.mainClock.advanceTimeBy(1_000)
        compose.onNodeWithContentDescription("Refreshing").assertDoesNotExist()
    }

    @Test
    fun offlineNothingIsRead() {
        home.connection = Connection.Offline
        pull()
        compose.waitForIdle()
        assertEquals(emptyList<String>(), home.done)
        seen("Offline")
    }

    @Test
    fun aListThatIsNotUpToDateIsReadWithATap() {
        home.state = home.state.copy(isMissed = true)
        tap("Not up to date")
        compose.waitForIdle()
        assertEquals(listOf("refresh"), home.done)
    }

    @Test
    fun aListThatCouldNotBeReadIsTriedAgain() {
        home.answer = CompletableDeferred()
        home.state = HomeSamples.state(emptyList(), HomeContent.Unavailable)
        gone("Plan, ask, build…")
        compose.mainClock.autoAdvance = false
        tap("Try again")
        compose.mainClock.advanceTimeBy(300)
        compose.onNodeWithText("Try again").assertIsNotEnabled()
        assertEquals(listOf("refresh"), home.done)
        home.state = HomeSamples.state()
        home.answer.complete(Unit)
        compose.mainClock.autoAdvance = true
        seen(COORDINATOR)
    }

    @Test
    fun searchLooksThroughNamesAndRepositories() {
        home.view = home.view.open("palette-export").open("parity-executor")
        press("Search")
        compose.onNodeWithText("Recent").assertIsDisplayed()
        gone(COORDINATOR)
        field().performTextInput("cont")
        seen("Claude context size")
        seen("Contrast checker")
        gone("Parity executor")
        tap("0colors")
        gone("Claude context size")
        press("Clear")
        field().assertTextEquals("Agents and workspaces…", "")
        seen("Palette export")
        tap("All")
        seen("Parity executor")
        tap("Parity executor")
        assertEquals(listOf("open parity-executor"), home.done)
        press("Home")
        seen("Plan, ask, build…")
    }

    @Test
    fun whatIsAskedInSearchStaysThere() {
        press("Search")
        tap("0colors")
        field().performTextInput("pal")
        field().performImeAction()
        field().assertIsNotFocused()
        press("Home")
        press("Search")
        seen("pal")
        seen("Palette export")
        compose.onNodeWithText("0colors").assertIsSelected()
        press(ACCOUNT)
        tap("Settings")
        compose.pressBack()
        seen("Palette export")
        press(ACCOUNT)
        tap("Withso")
        seen("Plan, ask, build…")
    }

    @Test
    fun searchDoesNotTakeWhatWasNeverReadForNothing() {
        press("Search")
        field().performTextInput("pal")
        home.state = HomeSamples.state(emptyList(), HomeContent.Loading)
        gone("No results for “pal”")
        home.state = HomeSamples.state(emptyList(), HomeContent.Unavailable)
        seen("Couldn’t load your workspaces")
        tap("Try again")
        compose.waitForIdle()
        assertEquals(listOf("refresh"), home.done)
        home.state = HomeSamples.state(listOf(HomeSamples.parity))
        seen("No results for “pal”")
    }

    /** By itself a list goes with its first row. */
    @Test
    fun theListStaysWhenTheRowAtItsTopMovesAway() {
        // More than fits, or the list couldn't move.
        home.state = HomeSamples.state(HomeSamples.active + more(10..19))
        home.view = HomeView(grouping = HomeGrouping.None, needsYouOnTop = false)
        scrollUnder(REMOTE)
        val before = compose.onNodeWithText("Palette export").getUnclippedBoundsInRoot().top
        val latest = HomeSamples.remote.copy(updatedAt = HomeSamples.NOW.toInstant())
        home.state = home.state.copy(rows = listOf(latest) + home.state.rows.filter { it.name != REMOTE })
        compose.waitForIdle()
        gone(REMOTE)
        compose
            .onNodeWithText("Palette export")
            .getUnclippedBoundsInRoot()
            .top
            .assertIsEqualTo(before, "its place")
    }

    /** As when the phone is turned, or when Android ended the app in the background. */
    @Test
    fun whatIsOpenStaysOpen() {
        press("Search")
        tap("0colors")
        field().performTextInput("pal")
        screens.emulateSavedInstanceStateRestore()
        seen("pal")
        seen("Palette export")
        press("Home")
        compose.onNodeWithText(COORDINATOR).performTouchInput { swipeUp(centerY, centerY - 300.dp.toPx()) }
        compose.waitForIdle()

        fun place() = compose.onNodeWithText(REMOTE).getUnclippedBoundsInRoot().top
        val place = place()
        press(VIEW)
        tap("Sort")
        screens.emulateSavedInstanceStateRestore()
        seen("Newest first")
        repeat(2) { compose.pressBack() }
        seen(REMOTE)
        assertEquals(place, place())
        compose.onNodeWithText(REMOTE).performTouchInput { swipeDown(centerY, centerY + 300.dp.toPx()) }
        compose.waitForIdle()
        assertNotEquals(place, place())
    }

    @Test
    fun sectionsMoveWithoutDragging() {
        openReorder()
        val first = compose.onNodeWithContentDescription("Zeros-Internal, 6 workspaces")
        assertEquals(listOf("Move down"), first.actions().map { it.label })
        first.act("Move down")
        first.act("Move down")
        assertEquals(listOf("Move up"), first.actions().map { it.label })
        assertEquals(listOf("zeros", "0colors", "Zeros-Internal"), sections())
        tap("Done")
        val headings = listOf("zeros, 4 workspaces", "Zeros-Internal, 6 workspaces").map(::top)
        assertTrue(headings[0] < headings[1])
    }

    @Test
    fun aSectionIsDraggedByItsGrip() {
        openReorder()
        compose.onRoot().performTouchInput {
            // The grips stand at the start of the rows, which begin below the bar.
            down(Offset(28.dp.toPx(), (56 + 28).dp.toPx()))
            repeat(12) { moveBy(Offset(0f, 6.dp.toPx())) }
            up()
        }
        compose.waitForIdle()
        assertEquals(listOf("zeros", "Zeros-Internal", "0colors"), sections())
    }

    /** With more sections than fit, the list comes along. */
    @Test
    fun aSectionCanBeDraggedFarBeyondTheScreen() {
        home.state = HomeSamples.state(more(10..39))
        openReorder()
        compose.mainClock.autoAdvance = false
        compose.onRoot().performTouchInput {
            down(Offset(28.dp.toPx(), (56 + 28).dp.toPx()))
            repeat(20) { moveBy(Offset(0f, 60.dp.toPx())) }
        }
        repeat(100) {
            compose.mainClock.advanceTimeByFrame()
            compose.waitForIdle()
        }
        compose.onNodeWithContentDescription("project-10, 1 workspace").assertIsDisplayed()
        compose.onRoot().performTouchInput { up() }
        compose.mainClock.advanceTimeBy(1_000)
        assertEquals("project-10", sections().last())
        assertEquals((11..39).map { "project-$it" }, sections().dropLast(1))
    }

    @Test
    fun theNextSectionCanBeTakenWhileTheLastOneSettles() {
        openReorder()
        compose.mainClock.autoAdvance = false
        for ((row, way) in listOf(0 to 6, 2 to -6)) {
            compose.onRoot().performTouchInput {
                down(Offset(28.dp.toPx(), (56 + 56 * row + 28).dp.toPx()))
                repeat(12) { moveBy(Offset(0f, way.dp.toPx())) }
                up()
            }
            compose.mainClock.advanceTimeBy(50)
        }
        compose.mainClock.advanceTimeBy(1_000)
        assertEquals(listOf("zeros", "0colors", "Zeros-Internal"), sections())
    }

    @Test
    fun theEyeHidesASection() {
        openReorder()
        press("Hide zeros")
        press("Show zeros")
        press("Hide zeros")
        compose.pressBack()
        compose.onNodeWithContentDescription("zeros, 4 workspaces").assertDoesNotExist()
        seen(COORDINATOR)
    }

    @Test
    fun thePersonPicksAnotherOrganization() {
        press(ACCOUNT)
        compose.onNodeWithText("Zeros").assertIsSelected()
        tap("Withso")
        gone("Settings")
        assertEquals(listOf("enter organization-Withso"), home.done)
    }

    @Test
    fun signingOutWaitsInSettings() {
        press(ACCOUNT)
        tap("Settings")
        seen("ada@example.invalid")
        tap("Sign out")
        assertEquals(listOf("sign out"), home.done)
    }

    @Test
    fun whoOnlyViewsCannotStartAWorkspace() {
        home.open(HomeSamples.organization("Zeros", seat = "free"), HomeSamples.state())
        seen("View only")
        seen(COORDINATOR)
        gone("Plan, ask, build…")
    }

    @Test
    fun withoutCloudThereIsNothingToSetUp() {
        home.open(
            HomeSamples.organization("Zeros", hasCloud = false),
            HomeSamples.state(emptyList(), HomeContent.Empty),
        )
        seen("Cloud workspaces are off")
        gone("Plan, ask, build…")
        compose.onNodeWithContentDescription(VIEW).assertDoesNotExist()
    }

    @Test
    fun withoutAnOrganizationThePersonLooksAgain() {
        home.answer = CompletableDeferred()
        home.place = HomePlace.NoOrganization
        seen("Check again")
        compose.mainClock.autoAdvance = false
        tap("Check again")
        compose.mainClock.advanceTimeBy(300)
        compose.onNodeWithText("Check again").assertIsNotEnabled()
        assertEquals(listOf("check again"), home.done)
        home.answer.complete(Unit)
        compose.mainClock.advanceTimeBy(300)
        compose.onNodeWithText("Check again").assertIsEnabled()
    }

    @Test
    fun whoLostAccessPicksAnotherOrganization() {
        home.organizations = listOf(HomeSamples.ZEROS_TEAM)
        home.place = HomePlace.AccessEnded("Withso")
        seen("No access to Withso")
        tap("Switch organization")
        tap("Zeros")
        assertEquals(listOf("enter organization-Zeros"), home.done)
    }

    @Test
    fun anOpenMenuGoesWithTheAccess() {
        press(VIEW)
        tap("Filter")
        home.place = HomePlace.AccessEnded("Zeros")
        seen("No access to Zeros")
        assertFalse(compose.runOnUiThread { compose.activity.onBackPressedDispatcher.hasEnabledCallbacks() })
        tap("Switch organization")
        tap("Withso")
        home.open(HomeSamples.organization("Withso"), HomeSamples.state())
        seen(COORDINATOR)
        gone("Unread only")
    }

    @Test
    fun withoutAnotherOrganizationThePersonLooksForOne() {
        home.organizations = emptyList()
        home.place = HomePlace.AccessEnded("Withso")
        seen("No access to Withso")
        tap("Check again")
        assertEquals(listOf("check again"), home.done)
    }

    @Test
    fun anAccountThatWaitsForItsDeletionCanBeKept() {
        home.organizations = emptyList()
        val waiting = HomePlace.DeletionScheduled(HomeSamples.DELETION, isRestoring = false, hasFailed = false)
        home.place = waiting
        seen("Your account will be deleted on December 26")
        gone("Plan, ask, build…")
        tap("Restore account")
        compose.mainClock.autoAdvance = false
        home.place = waiting.copy(isRestoring = true)
        compose.mainClock.advanceTimeBy(300)
        compose.onNodeWithText("Restore account").assertIsNotEnabled()
        home.place = waiting.copy(hasFailed = true)
        compose.mainClock.advanceTimeBy(300)
        seen("Couldn’t restore your account")
        compose.mainClock.autoAdvance = true
        press(ACCOUNT)
        gone("Organization")
        tap("Settings")
        seen("ada@example.invalid")
        tap("Sign out")
        assertEquals(listOf("restore", "sign out"), home.done)
    }

    private fun openReorder() {
        press(VIEW)
        tap("Group")
        tap("Reorder sections")
        seen("Done")
    }

    /** The order that was saved. */
    private fun sections(): List<String> =
        home.state
            .arrangement(HomeSamples.NOW.toInstant(), HomeSamples.NOW.zone)
            .mapNotNull { (it.key as? GroupKey.Repository)?.name?.substringAfter('/') }

    /** One workspace in a repository of its own for each number. */
    private fun more(numbers: IntRange) =
        numbers.map { number ->
            HomeSamples.cities.run {
                copy(workspace = workspace.copy(id = "workspace-$number", repository = "example/project-$number"))
            }
        }

    private fun top(label: String) =
        compose
            .onNodeWithContentDescription(label)
            .fetchSemanticsNode()
            .boundsInRoot.top

    private fun field() = compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.SetText))

    /** Scrolls until the row is the first one on screen, a little of it above. */
    private fun scrollUnder(name: String) {
        val row = compose.onNodeWithText(name).getUnclippedBoundsInRoot()
        compose.onNode(hasScrollToIndexAction()).performSemanticsAction(SemanticsActions.ScrollBy) {
            val _ = it(0f, with(compose.density) { (row.top - 56.dp + 10.dp).toPx() })
        }
        compose.waitForIdle()
    }

    private fun pull() =
        compose.onNodeWithText(COORDINATOR).performTouchInput { swipeDown(centerY, centerY + 200.dp.toPx()) }

    private fun tap(text: String) = compose.onNodeWithText(text).performClick()

    private fun press(label: String) = compose.onNodeWithContentDescription(label).performClick()

    private fun seen(text: String) = compose.onNodeWithText(text).assertIsDisplayed()

    private fun gone(text: String) = compose.onNodeWithText(text).assertDoesNotExist()

    private fun SemanticsNodeInteraction.assertSays(words: String) =
        assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, words))

    private fun SemanticsNodeInteraction.actions() =
        fetchSemanticsNode().config.getOrNull(SemanticsActions.CustomActions).orEmpty()

    private fun SemanticsNodeInteraction.act(label: String) {
        val action = actions().single { it.label == label }
        compose.runOnUiThread { action.action() }
        compose.waitForIdle()
    }

    private companion object {
        const val VIEW = "Filter workspaces"
        const val ACCOUNT = "Account and organization"
        const val COORDINATOR = "iOS app coordinator"
        const val REMOTE = "Remote machine connection"
    }
}
