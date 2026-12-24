package build.zeros.core.home

import build.zeros.core.Fixtures
import build.zeros.core.WorkspaceListResponse
import java.text.Collator
import java.time.Duration
import java.time.Instant
import java.time.ZoneOffset
import java.util.Locale
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

private const val ORG = "org"
private val NOW: Instant = Instant.ofEpochSecond(1_790_000_000)

class HomeGroupsTest {
    private val template = Fixtures.read<WorkspaceListResponse>("workspaces-list-shared-page").workspaces.first()

    private fun row(
        name: String,
        repository: String = "example/project",
        status: AgentStatus = AgentStatus.Idle,
        archived: Boolean = false,
        pullRequests: List<PullRequestState> = emptyList(),
        daysAgo: Int? = 0,
        madeDaysAgo: Int = 0,
        owner: WorkspaceOwner? = WorkspaceOwner.Mine,
        unread: Boolean = false,
        draft: Boolean = false,
    ) = HomeRow(
        workspace =
            template.copy(
                id = name,
                name = name,
                title = null,
                repository = repository,
                archivedAt = "2026-01-02T00:00:00.000Z".takeIf { archived },
            ),
        status = status,
        state = RowState.Idle,
        owner = owner,
        pullRequests = pullRequests.map { PullRequestMark(it, 1) },
        isUnread = unread,
        hasDraft = draft,
        updatedAt = daysAgo?.let { ago(it) },
        createdAt = ago(madeDaysAgo),
    )

    private fun ago(days: Int) = NOW - Duration.ofDays(days.toLong())

    private fun groups(
        rows: List<HomeRow>,
        view: HomeView = HomeView(),
    ): List<HomeGroup> =
        HomeState(
            ORG,
            HomeContent.Rows,
            rows,
            view,
        ).groups(NOW, ZoneOffset.UTC, Collator.getInstance(Locale.US)::compare)

    private fun groups(
        rows: List<HomeRow>,
        grouping: HomeGrouping,
    ) = groups(rows, HomeView().groupedBy(grouping))

    private val List<HomeGroup>.keys get() = map { it.key }
    private val List<HomeGroup>.names get() = map { group -> group.rows.map { it.name } }

    private fun repository(name: String) = GroupKey.Repository(name)

    private val project = repository("example/project")
    private val notes = repository("example/notes")
    private val tools = repository("example/tools")

    @Test
    fun `repositories stand in the order of their latest row, with what needs you first inside`() {
        val rows =
            listOf(
                row("a"),
                row("b", "example/notes", AgentStatus.Working),
                row("c", status = AgentStatus.NeedsYou),
                row("old", archived = true),
                row("d", status = AgentStatus.NeedsYou),
                row("e", "example/notes"),
            )

        val groups = groups(rows)
        assertEquals(listOf(project, notes, GroupKey.Archived), groups.keys)
        assertEquals(listOf(listOf("c", "d", "a"), listOf("b", "e"), listOf("old")), groups.names)
        assertTrue(groups(emptyList()).isEmpty())
    }

    @Test
    fun `the chosen order holds inside every group, and nothing else moves`() {
        val rows =
            listOf(
                row("b2", daysAgo = 1, madeDaysAgo = 5),
                row("x", "example/notes", daysAgo = 2),
                row("C", status = AgentStatus.NeedsYou, daysAgo = 3, madeDaysAgo = 2),
                row("b1", daysAgo = 4, madeDaysAgo = 9),
                row("new", archived = true, daysAgo = 5),
                row("a", status = AgentStatus.Working, daysAgo = 6, madeDaysAgo = 1),
                row("old", archived = true, daysAgo = 7),
            )

        fun order(
            sort: HomeSort,
            reversed: Boolean = false,
            needsYouOnTop: Boolean = false,
        ): String {
            val groups = groups(rows, HomeView(sort, reversed, needsYouOnTop))
            assertEquals(listOf(project, notes, GroupKey.Archived), groups.keys)
            assertEquals(listOf("new", "old"), groups.names.last())
            return groups.names.first().joinToString(" ")
        }

        assertEquals("b2 C b1 a", order(HomeSort.Updated))
        assertEquals("a b1 C b2", order(HomeSort.Updated, reversed = true))
        assertEquals("a C b2 b1", order(HomeSort.Created))
        assertEquals("b1 b2 C a", order(HomeSort.Created, reversed = true))
        assertEquals("a b1 b2 C", order(HomeSort.Name))
        assertEquals("C b2 b1 a", order(HomeSort.Name, reversed = true))
        assertEquals("C a b1 b2", order(HomeSort.Name, needsYouOnTop = true))
        assertEquals("C a b1 b2", order(HomeSort.Updated, reversed = true, needsYouOnTop = true))
    }

    @Test
    fun `rows that are alike in the chosen order keep the latest first`() {
        val rows = listOf(row("b", madeDaysAgo = 1), row("a", madeDaysAgo = 1))
        for (reversed in listOf(false, true)) {
            assertEquals(listOf(listOf("b", "a")), groups(rows, HomeView(HomeSort.Created, reversed)).names)
        }
    }

    @Test
    fun `a workspace without a time comes last, or first when the order is turned around`() {
        val rows = listOf(row("a", daysAgo = 3), row("none", daysAgo = null))
        assertEquals(listOf(listOf("a", "none")), groups(rows).names)
        assertEquals(listOf(listOf("none", "a")), groups(rows, HomeView(isReversed = true)).names)
    }

    @Test
    fun `without groups there is one list, and the archived rows after it`() {
        val rows =
            listOf(row("a"), row("old", archived = true), row("b", "example/notes", status = AgentStatus.NeedsYou))
        val groups = groups(rows, HomeGrouping.None)
        assertEquals(listOf(GroupKey.All, GroupKey.Archived), groups.keys)
        assertEquals(listOf(listOf("b", "a"), listOf("old")), groups.names)
        assertTrue(groups(emptyList(), HomeGrouping.None).isEmpty())
    }

    @Test
    fun `a sub-group splits every group but the archived one`() {
        val rows =
            listOf(
                row("a"),
                row("b", status = AgentStatus.Working),
                row("c", "example/notes"),
                row("d", status = AgentStatus.NeedsYou),
                row("old", archived = true),
            )
        val view =
            HomeView(subGrouping = HomeGrouping.Status)
                .arrange(listOf(GroupKey.Status(AgentStatus.Idle), GroupKey.Status(AgentStatus.NeedsYou)))
        val groups = groups(rows, view)

        assertEquals(listOf(project, notes, GroupKey.Archived), groups.keys)
        assertEquals(listOf("d", "a", "b"), groups[0].rows.map { it.name })
        assertEquals(listOf(listOf("d"), listOf("b"), listOf("a")), groups[0].parts.names)
        assertEquals(AgentStatus.entries.map { GroupKey.Part(project, GroupKey.Status(it)) }, groups[0].parts.keys)
        assertEquals(listOf(GroupKey.Part(notes, GroupKey.Status(AgentStatus.Idle))), groups[1].parts.keys)
        assertTrue(groups[2].parts.isEmpty())

        val idle = groups[0].parts.last().key
        val folded = view.fold(idle, true)
        assertTrue(folded.folds(idle) && !folded.folds(groups[1].parts.first().key) && !folded.folds(project))
        assertTrue(groups(rows, view.groupedBy(HomeGrouping.None)).all { it.parts.isEmpty() })
        assertEquals(HomeGrouping.None, view.groupedBy(HomeGrouping.Status).subGrouping)
    }

    @Test
    fun `groups stand in the person's order, and hidden ones leave`() {
        val rows =
            listOf(
                row("a"),
                row("b", "example/notes", AgentStatus.Working),
                row("c", "example/tools"),
                row("old", archived = true),
            )
        var view = HomeView(showsArchived = true).arrange(listOf(repository("Example/Tools"), project))
        assertEquals(listOf(tools, project, notes, GroupKey.Archived), groups(rows, view).keys)
        view = view.hide(tools, true)
        assertEquals(listOf(project, notes, GroupKey.Archived), groups(rows, view).keys)

        val idle = GroupKey.Status(AgentStatus.Idle)
        val working = GroupKey.Status(AgentStatus.Working)
        view = view.groupedBy(HomeGrouping.Status).arrange(listOf(idle, working)).hide(working, true)
        assertEquals(listOf(idle, GroupKey.Archived), groups(rows, view).keys)
        assertTrue(view.includesArchived)
        view = view.hide(GroupKey.Archived, true)
        assertEquals(listOf<GroupKey>(idle), groups(rows, view).keys)
        assertTrue(!view.includesArchived)

        // Archived is hidden as a status only, and the repositories kept their order.
        view = view.groupedBy(HomeGrouping.Repository)
        assertEquals(listOf(project, notes, GroupKey.Archived), groups(rows, view).keys)
        view = view.hide(tools, false)
        assertEquals(listOf(tools, project, notes, GroupKey.Archived), groups(rows, view).keys)
        view = view.reset(HomeMenu.Group, ORG)
        assertEquals(listOf(project, notes, tools, GroupKey.Archived), groups(rows, view).keys)
    }

    @Test
    fun `every group can be arranged, the hidden and the empty ones too`() {
        val rows = listOf(row("a"), row("b", "example/notes", AgentStatus.Working), row("c", archived = true))

        fun arranged(view: HomeView) =
            HomeState(ORG, HomeContent.Rows, rows, view).arrangement(NOW, ZoneOffset.UTC).map { it.key to it.count }

        val view = HomeView(statuses = setOf(AgentStatus.Working)).hide(notes, true).arrange(listOf(notes))
        assertEquals(listOf<Pair<GroupKey, Int?>>(notes to 1, project to 1), arranged(view))
        assertEquals(
            listOf<Pair<GroupKey, Int?>>(
                GroupKey.Status(AgentStatus.NeedsYou) to 0,
                GroupKey.Status(AgentStatus.Working) to 1,
                GroupKey.Status(AgentStatus.Idle) to 1,
                GroupKey.Archived to null,
            ),
            arranged(view.groupedBy(HomeGrouping.Status).hide(GroupKey.Archived, true)),
        )
    }

    @Test
    fun `a repository written in two ways is one group`() {
        val rows = listOf(row("a", "Example/project"), row("b"), row("c", "Example/project"))
        val groups = groups(rows)
        assertEquals(listOf<GroupKey>(repository("Example/project")), groups.keys)
        assertEquals(listOf(listOf("a", "b", "c")), groups.names)
    }

    @Test
    fun `each grouping has the Mac's order`() {
        val statuses = AgentStatus.entries.map { row("$it", status = it) } + row("old", archived = true)
        assertEquals(
            listOf(listOf("NeedsYou"), listOf("Working"), listOf("Idle"), listOf("old")),
            groups(statuses.reversed(), HomeGrouping.Status).names,
        )
        val pullRequests = PullRequestState.entries.map { row("$it", pullRequests = listOf(it)) } + row("none")
        assertEquals(
            listOf(listOf("Open"), listOf("Draft"), listOf("Merged"), listOf("Closed"), listOf("none")),
            groups(pullRequests.reversed(), HomeGrouping.PullRequest).names,
        )
        val owners = WorkspaceOwner.entries.map { row("$it", owner = it) }
        assertEquals(
            listOf(listOf("Mine"), listOf("Following")),
            groups(owners.reversed(), HomeGrouping.Owner).names,
        )
    }

    @Test
    fun `recency counts calendar days`() {
        val rows = listOf(0, 1, 6, 7, 29, 30, null).map { row("$it", daysAgo = it) }
        val groups = groups(rows, HomeGrouping.Recency)
        assertEquals(Recency.entries.map(GroupKey::Updated), groups.keys)
        assertEquals(
            listOf(listOf("0"), listOf("1"), listOf("6"), listOf("7", "29"), listOf("30", "null")),
            groups.names,
        )
    }

    @Test
    fun `a row shows when it fits every filter`() {
        val rows =
            listOf(
                row("ask", status = AgentStatus.NeedsYou, unread = true),
                row(
                    "busy",
                    status = AgentStatus.Working,
                    pullRequests = listOf(PullRequestState.Open, PullRequestState.Merged),
                    draft = true,
                ),
                row("idle", pullRequests = listOf(PullRequestState.Draft)),
                row("note", "example/notes", draft = true),
                row("old", archived = true),
            )

        fun shown(view: HomeView) = groups(rows, view).joinToString { "${it.rows.map(HomeRow::name)}" }

        fun HomeView.only(repository: String) = choose(repository, true, ORG)

        val working = HomeView(statuses = setOf(AgentStatus.Working))
        assertEquals("[busy], [], [old]", shown(working))
        assertEquals(
            "[ask, busy], [], [old]",
            shown(HomeView(statuses = setOf(AgentStatus.Working, AgentStatus.NeedsYou))),
        )
        assertEquals("[busy], [], [old]", shown(HomeView(pullRequests = setOf(PullRequestState.Merged))))
        assertEquals(
            "[ask, idle], [note], [old]",
            shown(HomeView(pullRequests = setOf(null, PullRequestState.Draft))),
        )
        assertEquals("[busy], [old]", shown(working.copy(hidesEmptyGroups = true)))
        assertEquals("[note], [old]", shown(HomeView().only("Example/Notes")))
        assertEquals("[], [old]", shown(working.only("example/notes")))
        assertEquals(
            "[ask, busy, idle], [note], [old]",
            shown(HomeView().only("example/notes").only("example/project")),
        )
        assertEquals("[ask], [], [old]", shown(HomeView(unreadOnly = true)))
        assertEquals("[busy], [note], [old]", shown(HomeView(draftOnly = true)))
        assertEquals("[], [], [old]", shown(HomeView(unreadOnly = true, draftOnly = true)))
        assertEquals("[busy], [old]", shown(working.groupedBy(HomeGrouping.Status)))
        assertEquals("[ask, busy, idle], [note], [old]", shown(HomeView().choose("example/notes", true, "other")))
    }

    @Test
    fun `what someone else owns shows on Home only when it is followed, and Search finds it`() {
        val rows = listOf(row("mine"), row("theirs", "example/notes", owner = null))
        assertEquals(listOf(listOf("mine")), groups(rows).names)
        val state = HomeState(ORG, HomeContent.Rows, rows)
        assertEquals(listOf("theirs"), state.search("THE", null).map { it.name })
        assertEquals(listOf("example/project"), state.filterRepositories)
        assertEquals(listOf("example/project", "example/notes"), state.repositories)
    }

    @Test
    fun `search looks through names, repositories and branches`() {
        val cafe = row("a").let { it.copy(workspace = it.workspace.copy(title = "Café menu", branch = "zeros/tables")) }
        val state = HomeState(ORG, HomeContent.Rows, listOf(cafe, row("b", "example/notes")))

        fun found(
            words: String,
            repository: String? = null,
        ) = state.search(words, repository).map { it.id }

        assertEquals(listOf("a"), found(" cafe "))
        assertEquals(listOf("a"), found("TABLES"))
        assertEquals(listOf("b"), found("notes"))
        assertEquals(listOf("a", "b"), found("example"))
        assertEquals(listOf("b"), found("example", "Example/Notes"))
        assertEquals(emptyList(), found("nothing"))
    }

    @Test
    fun `search starts with what was opened last, or else with the latest work`() {
        val rows = (1..7).map { row("w$it", if (it == 7) "example/notes" else "example/project") }
        val state = HomeState(ORG, HomeContent.Rows, rows)
        assertEquals(listOf("w1", "w2", "w3", "w4", "w5"), state.recent(null).map { it.name })
        val opened = state.copy(view = HomeView().open("w3").open("gone").open("w7"))
        assertEquals(listOf("w7", "w3"), opened.recent(null).map { it.name })
        assertEquals(listOf("w7"), opened.recent("example/notes").map { it.name })
    }

    @Test
    fun `a chosen repository can be taken off again after its last workspace left`() {
        val view = HomeView().choose("example/gone", true, ORG).choose("Example/Project", true, ORG)
        val state = HomeState(ORG, HomeContent.Rows, listOf(row("a")), view)
        assertEquals(listOf("example/project", "example/gone"), state.filterRepositories)
    }
}
