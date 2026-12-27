package build.zeros.session.workspace

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import build.zeros.core.changes.content
import build.zeros.core.turns.Box
import build.zeros.core.turns.ChangedLine
import build.zeros.session.R

@Composable
internal fun StepChange(
    change: Box.Change,
    subject: String?,
    onBack: () -> Unit,
) {
    val lines = remember(change) { change.content() }
    val name = change.path ?: subject ?: stringResource(R.string.chat_box_change)
    val added = change.lines.count { it.kind == ChangedLine.Kind.Added }
    val removed = change.lines.count { it.kind == ChangedLine.Kind.Removed }
    WorkspacePage(
        title = name.substringAfterLast('/'),
        onBack = onBack,
        modifier = Modifier.fillMaxSize(),
        note = changedLines(added, removed),
    ) {
        FileLines(lines, null, remember { FileTextSize() })
    }
}
