package build.zeros.session.workspace

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import build.zeros.core.changes.content
import build.zeros.core.turns.Box
import build.zeros.session.R

@Composable
internal fun StepChange(
    changes: List<Box.Change>,
    first: Int,
    subject: String?,
    onBack: () -> Unit,
) {
    var selected by rememberSaveable(first) { mutableIntStateOf(first) }
    val index = selected.takeIf { it in changes.indices } ?: first
    val change = changes[index]
    val name = change.path ?: subject ?: stringResource(R.string.chat_box_change)
    val position = stringResource(R.string.chat_number_of, index + 1, changes.size)
    val size = remember { FileTextSize() }
    WorkspacePage(
        title = name.substringAfterLast('/'),
        onBack = onBack,
        modifier = Modifier.fillMaxSize(),
        note = noteWith(position, changedLines(change.size.added, change.size.removed)),
        buttons = {
            FileArrows((index - 1).takeIf { it >= 0 }, (index + 1).takeIf { it < changes.size }) { selected = it }
        },
    ) {
        key(index) {
            FileLines(remember(change) { change.content() }, null, size)
        }
    }
}
