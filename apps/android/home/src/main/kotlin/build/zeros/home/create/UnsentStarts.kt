package build.zeros.home.create

import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import build.zeros.core.composer.written
import build.zeros.core.create.CreateState
import build.zeros.design.ZerosMenuItem
import build.zeros.design.withShortWords
import build.zeros.home.R

@Composable
internal fun UnsentStarts(
    state: CreateState?,
    open: (String) -> Unit,
) {
    val pending = state?.pending?.values ?: return
    for (item in pending.sortedByDescending { it.startedAt }) {
        if (item.active) continue
        val first = item.messages.firstOrNull()?.field ?: item.field
        val preview =
            first.words.written
                .take(80)
                .ifBlank {
                    item.selection.project
                        ?.name
                        .orEmpty()
                }
        ZerosMenuItem(
            stringResource(R.string.creating_unsent),
            { open(item.id) },
            icon = R.drawable.ic_plus,
            note = preview.withShortWords(),
        )
    }
}
