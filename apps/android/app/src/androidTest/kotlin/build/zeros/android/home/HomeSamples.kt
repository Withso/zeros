package build.zeros.android.home

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import build.zeros.core.Organization
import build.zeros.core.OrganizationWorkspaceCapabilities
import build.zeros.core.Placement
import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceCapabilities
import build.zeros.core.WorkspaceProject
import build.zeros.core.WorkspaceState
import build.zeros.core.home.AgentStatus
import build.zeros.core.home.HomeContent
import build.zeros.core.home.HomeRow
import build.zeros.core.home.HomeState
import build.zeros.core.home.HomeView
import build.zeros.core.home.PullRequestMark
import build.zeros.core.home.PullRequestState
import build.zeros.core.home.RepositoryIcon
import build.zeros.core.home.RowState
import build.zeros.core.home.WorkspaceOwner
import java.io.ByteArrayOutputStream
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import kotlin.time.Duration.Companion.days
import kotlin.time.Duration.Companion.hours
import kotlin.time.Duration.Companion.minutes
import kotlin.time.toJavaDuration
import kotlin.time.Duration as Age

/** The workspaces of the design's frames. */
internal object HomeSamples {
    val NOW: ZonedDateTime = ZonedDateTime.of(2026, 12, 24, 15, 30, 0, 0, ZoneId.of("Asia/Kolkata"))

    /** When the account goes. */
    val DELETION: Instant = Instant.parse("2026-12-26T10:00:00Z")

    private const val INTERNAL = "withso/Zeros-Internal"
    private const val ZEROS = "withso/zeros"
    private const val COLORS = "withso/0colors"

    fun organization(
        name: String,
        hasCloud: Boolean = true,
        seat: String? = null,
    ) = Organization(
        id = "organization-$name",
        name = name,
        logo = null,
        role = "member",
        isPersonal = false,
        workspaceCapabilities = OrganizationWorkspaceCapabilities(local = true, cloud = hasCloud),
        seat = seat,
    )

    val ZEROS_TEAM = organization("Zeros")

    val coordinator = row("iOS app coordinator", RowState.NeedsInput, INTERNAL, 1.hours, created = 2)
    val parity = row("Parity executor", RowState.Working, INTERNAL, 3.minutes, created = 4, open = 1)
    val claude = row("Claude context size", RowState.Done, INTERNAL, 2.hours, created = 1, open = 1)
    val bedrock =
        row(
            "Bedrock PR review",
            RowState.Asleep,
            INTERNAL,
            25.hours,
            created = 5,
            owner = WorkspaceOwner.Following,
            merged = 1,
        )
    val docs = row("Docs cleanup", RowState.Idle, INTERNAL, 3.days, created = 3, hasDraft = true, draft = 1)
    val invoice =
        row(
            "Invoice export",
            RowState.Idle,
            INTERNAL,
            12.days,
            created = 12,
            owner = WorkspaceOwner.Following,
            closed = 1,
        )
    val native = row("iOS native redesign", RowState.Working, ZEROS, 12.minutes, created = 8, open = 1, merged = 2)
    val remote = row("Remote machine connection", RowState.NeedsInput, ZEROS, 1.hours, created = 6, open = 1)
    val cities = row("World cities markdown", RowState.Idle, ZEROS, 5.hours, created = 9)
    val onboarding = row("Onboarding copy", RowState.Idle, ZEROS, 18.hours, created = 7, hasDraft = true, open = 1)
    val palette = row("Palette export", RowState.SetupFailed, COLORS, 4.hours, created = 10)
    val contrast =
        row(
            "Contrast checker",
            RowState.Idle,
            COLORS,
            64.days,
            created = 70,
            owner = WorkspaceOwner.Following,
            merged = 1,
        )
    val active =
        listOf(
            parity,
            native,
            coordinator,
            remote,
            claude,
            palette,
            cities,
            onboarding,
            bedrock,
            docs,
            invoice,
            contrast,
        )
    val archived =
        listOf(
            row("Login page copy", RowState.Archived, ZEROS, 4.days, created = 20, merged = 1),
            row("Queue card motion", RowState.Archived, INTERNAL, 6.days, created = 20, merged = 2),
            row("Palette names", RowState.Archived, COLORS, 14.days, created = 20, closed = 1),
            row("Image upload test", RowState.Archived, ZEROS, 21.days, created = 30),
            row("Old settings rows", RowState.Archived, INTERNAL, 61.days, created = 70, merged = 1),
        )

    fun state(
        rows: List<HomeRow> = active,
        content: HomeContent = HomeContent.Rows,
        view: HomeView = HomeView(),
        organization: Organization = ZEROS_TEAM,
    ) = HomeState(organization.id, content, rows, view, sharesTeam = true)

    val icons: Map<String, RepositoryIcon> by lazy {
        mapOf(
            INTERNAL.lowercase() to picture(Color.BLACK, Color.WHITE),
            ZEROS to picture(Color.WHITE, Color.BLACK),
            COLORS to RepositoryIcon.Symbol("palette"),
        )
    }

    private fun row(
        name: String,
        state: RowState,
        repository: String,
        age: Age,
        /** In days. */
        created: Long,
        owner: WorkspaceOwner = WorkspaceOwner.Mine,
        hasDraft: Boolean = false,
        open: Int = 0,
        draft: Int = 0,
        merged: Int = 0,
        closed: Int = 0,
    ): HomeRow {
        val now = NOW.toInstant()
        return HomeRow(
            workspace = workspace(name, repository, isArchived = state == RowState.Archived),
            status =
                when (state) {
                    RowState.Working -> AgentStatus.Working
                    RowState.Asleep, RowState.Idle, RowState.Archived -> AgentStatus.Idle
                    else -> AgentStatus.NeedsYou
                },
            state = state,
            owner = owner,
            pullRequests =
                listOf(
                    PullRequestState.Open to open,
                    PullRequestState.Draft to draft,
                    PullRequestState.Merged to merged,
                    PullRequestState.Closed to closed,
                ).filter { it.second > 0 }.map { (state, count) -> PullRequestMark(state, count) },
            isUnread = state == RowState.Done,
            hasDraft = hasDraft,
            updatedAt = now - age.toJavaDuration(),
            createdAt = now - Duration.ofDays(created),
        )
    }

    private fun workspace(
        name: String,
        repository: String,
        isArchived: Boolean,
    ) = Workspace(
        id = name.lowercase().replace(' ', '-'),
        organizationId = ZEROS_TEAM.id,
        creatorUserId = null,
        placement = ServerValue.Known(Placement.Cloud),
        name = name,
        number = null,
        title = null,
        repository = repository,
        branch = "main",
        baseBranch = "main",
        state = ServerValue.Known(WorkspaceState.Running),
        errorCode = null,
        activeAt = null,
        archivedAt = if (isArchived) "2026-12-20T00:00:00Z" else null,
        createdAt = "2026-12-01T00:00:00Z",
        updatedAt = "2026-12-01T00:00:00Z",
        setup = null,
        github = null,
        repositories = null,
        project = WorkspaceProject("project", if (repository == COLORS) "0colors" else "Zeros"),
        following = false,
        pinned = null,
        readOnly = null,
        canExecute = null,
        canManage = null,
        capabilities =
            WorkspaceCapabilities(
                terminal = true,
                files = true,
                git = true,
                emptyList(),
                promptOutbox = null,
            ),
    )

    /** A square with a round mark, as a file. */
    private fun picture(
        ground: Int,
        mark: Int,
    ): RepositoryIcon.Picture {
        val picture = Bitmap.createBitmap(SIDE, SIDE, Bitmap.Config.ARGB_8888)
        with(Canvas(picture)) {
            drawColor(ground)
            drawCircle(SIDE / 2f, SIDE / 2f, SIDE / 4f, Paint(Paint.ANTI_ALIAS_FLAG).apply { color = mark })
        }
        val file = ByteArrayOutputStream().apply { picture.compress(Bitmap.CompressFormat.PNG, 100, this) }
        return RepositoryIcon.Picture(file.toByteArray())
    }

    private const val SIDE = 96
}
