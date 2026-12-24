package build.zeros.core.home

import org.junit.jupiter.api.assertAll
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class HomeViewTest {
    private fun repository(name: String) = GroupKey.Repository(name)

    private fun HomeView.saved() = HomeView.decoded(encoded())

    @Test
    fun `everything chosen is there after a restart`() {
        val view =
            HomeView(
                sort = HomeSort.Name,
                isReversed = true,
                needsYouOnTop = false,
                statuses = setOf(AgentStatus.Idle),
                pullRequests = setOf(null, PullRequestState.Closed),
                owners = setOf(WorkspaceOwner.Following),
                unreadOnly = true,
                draftOnly = true,
                hidesEmptyGroups = true,
                showsProjectName = true,
                isCompact = true,
                showsArchived = true,
            ).groupedBy(HomeGrouping.Recency)
                .choose("example/notes", true, "org")
                .arrange(listOf(repository("example/a")))
                .hide(GroupKey.Archived, true)
                .fold(repository("example/a"), true)
                .open("w")
        assertEquals(view, view.saved())
        assertEquals(HomeView(), HomeView().saved())
    }

    @Test
    fun `a value from another version falls back alone`() {
        val view = HomeView.decoded("""{"grouping":"assignee","sort":"name","showsArchived":true,"extra":1}""")
        assertEquals(HomeView(sort = HomeSort.Name, showsArchived = true), view)
        assertNull(HomeView.decoded("not json"))
    }

    @Test
    fun `each reset puts back the choices of its own menu`() {
        val start = HomeView().fold(GroupKey.Archived, true).open("w")
        for (menu in HomeMenu.entries) assertFalse(start.isChanged(menu, "org"), "$menu")

        val changed =
            start
                .copy(
                    needsYouOnTop = false,
                    showsProjectName = true,
                    isCompact = true,
                    subGrouping = HomeGrouping.Owner,
                ).groupedBy(HomeGrouping.Status)
                .choose("example/notes", true, "org")
        val sorted = changed.reset(HomeMenu.Sort, "org")
        assertAll(
            { assertTrue(sorted.needsYouOnTop && sorted.grouping == HomeGrouping.Status && sorted.isCompact) },
            { assertFalse(sorted.isChanged(HomeMenu.Sort, "org")) },
            { assertTrue(sorted.isChanged(HomeMenu.Repositories, "org") && sorted.isChanged(HomeMenu.Filter, "org")) },
            { assertFalse(sorted.isChanged(HomeMenu.Filter, "other")) },
            { assertEquals(HomeGrouping.None, sorted.reset(HomeMenu.SubGroup, "org").subGrouping) },
        )
        assertEquals(start, changed.reset(HomeMenu.All, "org"))
    }

    @Test
    fun `repositories are chosen for one organization`() {
        val view =
            HomeView()
                .choose("example/project", true, "org")
                .choose("Example/Project", true, "org")
                .choose("example/notes", true, "other")
        assertEquals(mapOf("org" to listOf("Example/Project"), "other" to listOf("example/notes")), view.repositories)
        assertTrue(view.chooses("example/project", "org") && !view.chooses("example/notes", "org"))
        assertEquals(
            HomeView(),
            view.reset(HomeMenu.All, "org").choose("example/notes", false, "other"),
        )
    }

    @Test
    fun `the oldest folded groups are forgotten`() {
        var view = HomeView().fold(repository("Example/Project"), true).fold(GroupKey.Archived, true)
        assertTrue(view.folds(repository("example/project")))
        assertFalse(view.fold(repository("example/project"), false).folds(repository("Example/Project")))
        repeat(HomeView.MAX_GROUPS) { view = view.fold(repository("example/r$it"), true) }
        assertFalse(view.folds(GroupKey.Archived))
        assertTrue(view.folds(repository("example/r0")))
    }

    @Test
    fun `groups of other organizations keep their places`() {
        val view =
            HomeView()
                .arrange(listOf(repository("other/one"), repository("other/two")))
                .arrange(listOf(repository("example/notes")))
        assertEquals(
            listOf(repository("other/one"), repository("other/two"), repository("other/three")),
            view.inOrder(listOf(repository("other/three"), repository("other/two"), repository("other/one"))),
        )
        val hidden = view.hide(repository("other/one"), true).hide(GroupKey.Status(AgentStatus.Idle), true)
        val shown = hidden.unhide(listOf(GroupKey.Status(AgentStatus.Idle)))
        assertTrue(shown.hides(repository("other/one")) && !shown.hides(GroupKey.Status(AgentStatus.Idle)))
    }

    @Test
    fun `the workspaces opened last are remembered, the latest first`() {
        var view = listOf("a", "b", "a").fold(HomeView(), HomeView::open)
        assertEquals(listOf("a", "b"), view.opened)
        repeat(HomeView.MAX_OPENED) { view = view.open("w$it") }
        assertEquals(HomeView.MAX_OPENED, view.opened.size)
        assertFalse("a" in view.opened)
    }

    @Test
    fun `where nobody shares, nothing is left of a choice by owner`() {
        assertEquals(HomeView(), HomeView(owners = setOf(WorkspaceOwner.Following)).withoutOwners)
        assertEquals(
            HomeView(),
            HomeView(grouping = HomeGrouping.Owner, subGrouping = HomeGrouping.Repository).withoutOwners,
        )
        assertEquals(
            HomeView(grouping = HomeGrouping.Status),
            HomeView(grouping = HomeGrouping.Status, subGrouping = HomeGrouping.Owner).withoutOwners,
        )
    }

    @Test
    fun `archived workspaces join as a status, or when they are shown`() {
        assertFalse(HomeView().includesArchived)
        assertTrue(HomeView(showsArchived = true).includesArchived)
        assertTrue(HomeView(grouping = HomeGrouping.Status).includesArchived)
        assertFalse(HomeView(grouping = HomeGrouping.Status).hide(GroupKey.Archived, true).includesArchived)
    }
}
