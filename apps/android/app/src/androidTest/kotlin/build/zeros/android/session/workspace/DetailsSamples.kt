package build.zeros.android.session.workspace

import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import build.zeros.android.OnPhone
import build.zeros.android.session.SessionSamples
import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.Placement
import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceCapabilities
import build.zeros.core.WorkspacePullRequest
import build.zeros.core.WorkspaceSetup
import build.zeros.core.WorkspaceState
import build.zeros.core.rooms.Details
import build.zeros.core.rooms.DetailsState
import build.zeros.core.rooms.SessionRights
import build.zeros.core.rooms.SetupOutput
import build.zeros.core.rooms.SetupRun
import build.zeros.core.rooms.SetupState
import build.zeros.core.rooms.WrittenMessage
import build.zeros.core.rooms.WrittenMessages
import build.zeros.session.SessionFrame
import build.zeros.session.SessionMark
import build.zeros.session.SessionTitle
import kotlinx.coroutines.runBlocking
import java.io.IOException
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset

/** The workspace of the design's frames, and what is said about it there. */
internal object DetailsSamples {
    const val ME = "person-me"
    const val TITLE = "iOS native redesign"
    const val LONG_NAME = "Snapshots on both phones and in the gallery and on the Mac"

    /** Noon on the day of the drawings. */
    val NOW: Instant = Instant.parse("2025-12-12T12:00:00Z")
    val CLOCK: Clock = Clock.fixed(NOW, ZoneOffset.UTC)

    /** What the frame wants of every card above the field. */
    val Above: Modifier = Modifier.padding(bottom = 6.dp)

    /** A failure as the app gets it when nothing answers. */
    val unreachable: CloudFailure by lazy {
        val client = CloudClient("https://api.example.com", send = { throw IOException() })
        runCatching { runBlocking { client.workspace("organization", "workspace") } }.exceptionOrNull() as CloudFailure
    }

    fun workspace(state: WorkspaceState = WorkspaceState.Running) =
        Workspace(
            id = "11111111-1111-4111-8111-111111111111",
            organizationId = "22222222-2222-4222-8222-222222222222",
            creatorUserId = ME,
            placement = ServerValue.Known(Placement.Cloud),
            name = TITLE,
            number = 42,
            title = null,
            repository = "withso/zeros",
            branch = "run-stream",
            baseBranch = "main",
            state = ServerValue.Known(state),
            errorCode = null,
            activeAt = null,
            archivedAt = null,
            createdAt = "2025-12-09T10:00:00.000Z",
            updatedAt = "2025-12-12T09:00:00.000Z",
            setup = setup("succeeded", startedAt = Instant.parse("2025-12-12T09:01:12Z")),
            github = WorkspacePullRequest(null, 412, "ready", "https://github.com/withso/zeros/pull/412"),
            repositories = null,
            project = null,
            following = null,
            pinned = null,
            readOnly = null,
            canExecute = null,
            canManage = null,
            capabilities = WorkspaceCapabilities(true, true, true, emptyList(), null),
            chatEdits = 1,
        )

    fun setup(
        state: String,
        exitCode: Int? = null,
        reason: String? = null,
        startedAt: Instant = NOW.minusSeconds(48),
    ) = WorkspaceSetup(
        state = state,
        exitCode = exitCode,
        reason = reason,
        startedAt = startedAt.toEpochMilli(),
        finishedAt = startedAt.plusSeconds(48).toEpochMilli().takeIf { state != "running" },
    )

    fun details(workspace: Workspace = workspace()): Details = Details.of(workspace, ME)

    val rights: SessionRights get() = SessionRights.of(workspace(), ME)

    fun setupState(
        state: SetupRun.State,
        command: String? = "pnpm install",
        output: SetupOutput? = null,
        workspace: DetailsState = DetailsState.Awake,
    ) = SetupState(
        run =
            SetupRun(
                state = state,
                startedAt = NOW.minusSeconds(48),
                finishedAt = NOW.takeIf { state != SetupRun.State.Running },
                exitCode = 1.takeIf { state == SetupRun.State.Failed },
            ),
        command = command,
        output = output,
        isReadable = workspace == DetailsState.Awake,
        workspace = workspace,
        rights = rights,
    )

    val failedOutput =
        SetupOutput(
            listOf(
                "Lockfile is up to date, resolution step is skipped",
                "Progress: resolved 1, reused 0, downloaded 0, added 0",
                "Packages: +1412",
                "Progress: resolved 1412, reused 1390, downloaded 21, added 1411",
                " ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/@zeros/tokens: Not Found - 404",
                "",
                "@zeros/tokens is not in the npm registry, or you have no permission to fetch it.",
            ),
        )

    val written: WrittenMessages =
        WrittenMessages(
            messages =
                listOf(
                    "9:12" to "how does the run stream loader work on iOS?",
                    "9:20" to "use it for the working rows, and match the desktop easing",
                    "10:31" to "here are two references. follow the second one for the menus",
                    "10:52" to "and tell me how long they take",
                    "11:28" to "now the same for the search page",
                    "11:40" to "and the archived ones?",
                    "11:50" to "write the release note",
                ).mapIndexed { index, (time, text) -> message(index, text, at = time) },
            isComplete = true,
        )

    fun message(
        index: Int,
        text: String,
        at: String = "9:12",
        photos: Int = 0,
        files: Int = 0,
    ) = WrittenMessage(
        id = "message-$index",
        index = index * 5,
        text = text,
        photos = photos,
        files = files,
        sentAt = Instant.parse("2025-12-12T${at.padStart(5, '0')}:00Z"),
    )
}

/** The session of the frames on the phone of the drawings, with the parts that a test is about in their places. */
@Composable
internal fun DetailsSession(
    isAsleep: Boolean = false,
    chat: String = "Working rows",
    mark: SessionMark? = null,
    fontScale: Float = DRAWN_TEXT,
    isCovered: Boolean = false,
    canWrite: Boolean = true,
    notice: (@Composable () -> Unit)? = null,
    above: @Composable ColumnScope.() -> Unit = {},
    over: @Composable () -> Unit = {},
) {
    val scene = SessionSamples.behind(mark)
    OnPhone {
        CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale)) {
            SessionFrame(
                title = SessionTitle(DetailsSamples.TITLE, "zeros · ${if (isAsleep) "Asleep" else chat}", mark),
                onBack = {},
                onSessions = {},
                onMore = {},
                isCovered = isCovered,
                notice = notice,
                above = above,
                field = if (canWrite) ({ SessionSamples.Field(scene.stop) }) else null,
                over = over,
            ) { SessionSamples.Chat(it, scene) }
        }
    }
}
