package build.zeros.composer.over

import android.content.ClipData
import android.content.res.Resources
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.toClipEntry
import androidx.compose.ui.res.stringResource
import build.zeros.composer.ComposerActions
import build.zeros.composer.ComposerState
import build.zeros.composer.Over
import build.zeros.composer.R
import build.zeros.composer.field.isFilm
import build.zeros.composer.field.openTile
import build.zeros.composer.field.words
import build.zeros.core.composer.EditedWords
import build.zeros.core.composer.Pill
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.label
import build.zeros.core.composer.pillAt
import build.zeros.core.composer.place
import build.zeros.design.ZerosMenu
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosMenuLine
import kotlinx.coroutines.launch

internal fun Resources.nameOf(content: TileContent): String = words(content).first

@Composable
internal fun TileRows(
    tile: Tile,
    state: ComposerState,
    actions: ComposerActions,
) {
    if (!tile.state.isFaulty) {
        ZerosMenuItem(
            stringResource(R.string.composer_open),
            { state.openTile(tile, actions) },
            icon = R.drawable.ic_composer_expand,
        )
    }
    if (tile.retryImport || tile.state == TileState.Failed) {
        ZerosMenuItem(
            stringResource(R.string.composer_try_again),
            {
                state.over = null
                actions.retry(tile.id)
            },
            icon = R.drawable.ic_composer_again,
        )
    }
    if (!tile.state.isFaulty) {
        if (tile.content.isFilm) {
            ZerosMenuItem(
                stringResource(R.string.composer_use_as_pictures),
                {
                    state.over = null
                    actions.useAsPictures(tile.id)
                },
                icon = R.drawable.ic_composer_film,
            )
        }
        ZerosMenuLine()
    }
    ZerosMenuItem(
        stringResource(R.string.composer_remove),
        {
            state.over = null
            actions.remove(tile.id)
        },
        icon = R.drawable.ic_composer_remove,
        isDanger = true,
    )
}

/** The keyboard stays, so a person writes on where they were. */
@Composable
internal fun PillMenu(
    state: ComposerState,
    actions: ComposerActions,
) {
    val index = (state.over as? Over.OnPill)?.index
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    ZerosMenu(
        page = index?.let { state.words.words.pillAt(it) },
        name = { it.label },
        onPage = { state.over = null },
        anchor = state.pillMenu,
        hasChecks = { false },
    ) { pill ->
        if (pill !is Pill.Command) {
            ZerosMenuItem(
                stringResource(R.string.composer_open),
                {
                    state.over = null
                    actions.open(pill)
                },
                icon = R.drawable.ic_composer_eye,
            )
        }
        pill.place?.let { place ->
            ZerosMenuItem(
                stringResource(
                    if (pill is Pill.PullRequest) R.string.composer_copy_link else R.string.composer_copy_path,
                ),
                {
                    state.over = null
                    scope.launch { clipboard.setClipEntry(ClipData.newPlainText(null, place).toClipEntry()) }
                },
                icon = R.drawable.ic_composer_copy,
            )
        }
        if (pill !is Pill.Command) ZerosMenuLine()
        ZerosMenuItem(
            stringResource(R.string.composer_remove),
            {
                state.over = null
                if (index != null) state.words.remove(index)
            },
            icon = R.drawable.ic_composer_remove,
            isDanger = true,
        )
    }
}

/** A sign only opens its list at the start of a word. */
internal fun EditedWords.startWord(sign: String): EditedWords {
    val before = words.text.getOrNull(start - 1)
    return insert(if (before == null || before.isWhitespace()) sign else " $sign")
}
