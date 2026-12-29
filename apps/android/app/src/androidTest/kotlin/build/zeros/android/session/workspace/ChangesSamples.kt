package build.zeros.android.session.workspace

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.Placement
import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAddress
import build.zeros.core.WorkspaceState
import build.zeros.core.changes.ChangedFile
import build.zeros.core.changes.ChangedFiles
import build.zeros.core.changes.ChangesState
import build.zeros.core.changes.Comparison
import build.zeros.core.changes.FileChange
import build.zeros.core.changes.FileContent
import build.zeros.core.changes.FileRow
import build.zeros.core.changes.LineKind
import build.zeros.core.changes.OpenFile
import build.zeros.core.changes.Wakefulness
import build.zeros.core.changes.WorkspaceSleep
import build.zeros.core.link.LinkState
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosType
import build.zeros.session.R
import build.zeros.session.workspace.ChangesActions
import build.zeros.session.workspace.ChangesPages
import build.zeros.session.workspace.ChangesPlace
import build.zeros.session.workspace.FileTextSize
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.runBlocking
import java.io.IOException
import java.time.Clock
import build.zeros.design.R as DesignR

/** In two parts, because this build reads none of its files. */
internal const val IOS = "apps/" + "ios"

/** The changes of the drawings. */
internal object ChangesSamples {
    val place = ChangesPlace("zeros", "run-stream", "https://github.com/withso/zeros")

    val files =
        ChangedFiles(
            listOf(
                file("$IOS/Sources/Home/ActivityLead.swift", FileChange.Modified, 6, 2),
                file("$IOS/Sources/Home/Easing.swift", FileChange.Added, 41, 0),
                file("$IOS/Sources/Loading/PuzzleGlyph.swift", FileChange.Modified, 9, 4),
                file("$IOS/Tests/puzzle-vectors.json", FileChange.Modified, 93, 96),
                file("$IOS/Tests/OldEasingTests.swift", FileChange.Deleted, 0, 3),
            ),
        )

    val state =
        ChangesState(
            comparison = Comparison.WholeBranch,
            comparisons = Comparison.entries,
            wakefulness = Wakefulness.Awake,
            files = files,
            opensFiles = true,
        )

    val lines =
        FileContent.Lines(
            rows =
                lines(48, "struct ActivityLead: View {", "  let seed: Seed", "  let on: Bool", "") +
                    lines(52, "  var body: some View {", "    switch kind {", "    case .logo:") +
                    lines(55, "      RepositoryLogo(seed)", "    case .agent:", "      PuzzleGlyph(") +
                    lines(58, "        seed: seed, working: on,") +
                    FileRow.Line(LineKind.Removed, 59, "        style: waiting ? .stream : .agent,") +
                    FileRow.Line(LineKind.Added, 59, "        style: on ? .stream : .agent,") +
                    FileRow.Line(LineKind.Added, 60, "        easing: .desktop,") +
                    lines(61, "        size: metrics.glyph)", "    }", "  }", "}") +
                    FileRow.Gap(38) +
                    lines(103, "  static func == (a: Self, b: Self) -> Bool {") +
                    FileRow.Line(LineKind.Removed, 104, "    a.seed == b.seed") +
                    FileRow.Line(LineKind.Added, 104, "    a.seed == b.seed && a.on == b.on") +
                    lines(105, "  }"),
            columns = 46,
        )

    /** Stand-ins for the messages of a turn, with [content] at its end. */
    @Composable
    fun Turn(
        modifier: Modifier = Modifier,
        content: @Composable () -> Unit,
    ) {
        Column(modifier, Arrangement.spacedBy(14.dp)) {
            Text(
                "use run stream for the working rows, and match the desktop easing",
                Modifier
                    .padding(start = 48.dp)
                    .background(ZerosColors.bg2, RoundedCornerShape(18.dp))
                    .padding(horizontal = 14.dp, vertical = 9.dp),
                ZerosColors.fg1,
                style = ZerosType.body,
            )
            Row(Modifier.height(32.dp), Arrangement.spacedBy(4.dp), Alignment.CenterVertically) {
                Text("Edited 5 files, ran 4 commands", color = ZerosColors.fg2, style = ZerosType.text)
                Icon(painterResource(R.drawable.ic_workspace_unfold), null, Modifier.size(15.dp), ZerosColors.fg3)
            }
            Text(
                "Done. Working rows now use the run stream, with the easing of the desktop.",
                color = ZerosColors.fg1,
                style = ZerosType.body,
            )
            Column(Modifier.padding(start = 4.dp), Arrangement.spacedBy(4.dp)) {
                for (point in listOf(
                    "All 51 tests pass",
                    "The design gallery is up to date",
                    "The snapshots are made again",
                )) {
                    Row {
                        Text("•", Modifier.width(18.dp), ZerosColors.fg1, style = ZerosType.body)
                        Text(point, color = ZerosColors.fg1, style = ZerosType.body)
                    }
                }
            }
            content()
            Row(Modifier.offset((-13).dp, (-8).dp)) {
                for (icon in listOf(R.drawable.ic_workspace_copy, R.drawable.ic_workspace_share)) {
                    Box(Modifier.size(44.dp, 48.dp), Alignment.Center) {
                        Icon(painterResource(icon), null, Modifier.size(17.dp), ZerosColors.fg3)
                    }
                }
            }
        }
    }

    /** A stand-in for the page that the chat has for a file, with [content] below its bar. */
    @Composable
    fun FileOfTheChat(
        name: String,
        note: String,
        content: @Composable () -> Unit,
    ) {
        Column(Modifier.statusBarsPadding()) {
            Row(
                Modifier.fillMaxWidth().height(56.dp).padding(horizontal = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                ZerosIconButton(DesignR.drawable.ic_back, "Back", {})
                Column(Modifier.padding(start = 2.dp)) {
                    val style = ZerosType.body.copy(lineHeight = 22.sp, fontWeight = FontWeight.Medium)
                    Text(name, color = ZerosColors.fg1, style = style)
                    Text(note, color = ZerosColors.fg3, style = ZerosType.note)
                }
            }
            content()
        }
    }

    /** A workspace that is asleep, seen by [viewer]. */
    @Composable
    fun rememberSleep(
        viewer: String = DetailsSamples.ME,
        workspace: StateFlow<Workspace> = MutableStateFlow(DetailsSamples.workspace(WorkspaceState.Stopped)),
    ): WorkspaceSleep {
        val scope = rememberCoroutineScope()
        return remember {
            WorkspaceSleep(
                workspace = workspace,
                viewerId = viewer,
                link = MutableStateFlow(LinkState.Asleep),
                client = CloudClient("https://api.example.com") { throw IOException() },
                scope = scope,
                clock = Clock.systemUTC(),
            )
        }
    }

    /** Nobody answers, which is the only way to a failure outside of the core. */
    val failure: CloudFailure =
        runBlocking {
            val client = CloudClient("https://api.example.com") { throw IOException() }
            try {
                error("${client.chats(WorkspaceAddress(Placement.Cloud, "team", "workspace")).chats.size} came")
            } catch (failure: CloudFailure) {
                failure
            }
        }

    fun file(
        path: String,
        change: FileChange = FileChange.Modified,
        additions: Int? = 1,
        deletions: Int? = 0,
    ) = ChangedFile(path, ServerValue.Known(change), additions = additions, deletions = deletions)

    fun lines(
        from: Int,
        vararg text: String,
    ): List<FileRow> = text.mapIndexed { index, line -> FileRow.Line(LineKind.Same, from + index, line) }

    fun open(
        index: Int,
        content: FileContent? = lines,
    ): OpenFile {
        val files = files.files
        return OpenFile(
            file = files[index],
            position = index + 1,
            count = files.size,
            before = files.getOrNull(index - 1),
            next = files.getOrNull(index + 1),
            content = content,
        )
    }
}

/** Changes that do at once what a tap asks for. */
internal class FakeChanges : ChangesActions {
    var state by mutableStateOf(ChangesSamples.state)
    val textSize = FileTextSize()
    val asked = mutableListOf<String>()

    /** What a refresh waits for. */
    var answer = CompletableDeferred(Unit)
    var wasLeft = false

    @Composable
    fun Pages() {
        ChangesPages(state, ChangesSamples.place, textSize, this, onBack = { wasLeft = true })
    }

    override fun compare(comparison: Comparison) {
        asked += comparison.name
        state = state.copy(comparison = comparison)
    }

    override fun openFile(file: ChangedFile) {
        state = state.copy(file = ChangesSamples.open(state.files!!.files.indexOf(file)))
    }

    override fun closeFile() {
        state = state.copy(file = null)
    }

    override suspend fun refresh() {
        asked += "refresh"
        answer.await()
    }

    override fun start() {
        asked += "start"
        state = state.copy(wakefulness = Wakefulness.Starting)
    }

    override fun createPullRequest() {
        asked += "pull request"
        state = state.copy(isAskingForPullRequest = true)
    }

    override fun copy(text: String) {
        asked += "copy $text"
    }

    override fun openLink(url: String) {
        asked += "open $url"
    }
}
