package build.zeros.composer.above

import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import build.zeros.composer.ComposerActions
import build.zeros.composer.ComposerNotice
import build.zeros.composer.R
import build.zeros.design.ZerosPill

/** The small line at the top of the chat, for what a tap on a tile did. */
@Composable
public fun ComposerPill(
    notice: ComposerNotice,
    actions: ComposerActions,
) {
    val words =
        stringResource(
            when (notice) {
                ComposerNotice.Removed -> R.string.composer_notice_removed
                ComposerNotice.TooLarge -> R.string.composer_notice_too_large
                ComposerNotice.NotAllowed -> R.string.composer_notice_not_allowed
                ComposerNotice.NotFound -> R.string.composer_notice_not_found
                ComposerNotice.NoApp -> R.string.composer_notice_no_app
            },
        )
    if (notice == ComposerNotice.Removed) {
        ZerosPill(words, action = stringResource(R.string.composer_notice_undo), onClick = actions::undoRemove)
    } else {
        ZerosPill(words)
    }
}
