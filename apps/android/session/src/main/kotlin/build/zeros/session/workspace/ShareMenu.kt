package build.zeros.session.workspace

import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import build.zeros.design.ZerosMenuBack
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosMenuLine
import build.zeros.session.R

/** The title of the page that [ShareMenu] fills. */
@Composable
public fun shareMenuName(): String = stringResource(R.string.workspace_copy_or_share)

/**
 * A page of the session's menu, for the content of a `ZerosMenu` whose page has no checks. None of its rows closes the
 * menu by itself.
 */
@Composable
public fun ShareMenu(
    onBack: () -> Unit,
    /** Only messages and answers. */
    onCopyConcise: () -> Unit,
    /** Every step as well. */
    onCopyFull: () -> Unit,
    /** Null for a session that has no link. */
    onCopyLink: (() -> Unit)?,
    /** Opens Android's own sheet. */
    onShare: () -> Unit,
    /** False for a session in which nobody said anything yet. */
    hasMessages: Boolean = true,
) {
    ZerosMenuBack(shareMenuName(), stringResource(R.string.workspace_share_back), onBack)
    ZerosMenuItem(
        stringResource(R.string.workspace_share_concise),
        onCopyConcise,
        icon = R.drawable.ic_workspace_copy,
        isEnabled = hasMessages,
    )
    ZerosMenuItem(
        stringResource(R.string.workspace_share_full),
        onCopyFull,
        icon = R.drawable.ic_workspace_copy,
        isEnabled = hasMessages,
    )
    ZerosMenuLine()
    if (onCopyLink != null) {
        ZerosMenuItem(
            stringResource(R.string.workspace_details_copy_link),
            onCopyLink,
            icon = R.drawable.ic_workspace_link,
        )
    }
    ZerosMenuItem(
        stringResource(R.string.chat_share),
        onShare,
        icon = R.drawable.ic_workspace_share,
        isEnabled = hasMessages,
    )
}
