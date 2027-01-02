package build.zeros.composer.over

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import build.zeros.composer.Over
import build.zeros.composer.R
import build.zeros.composer.field.FileKind
import build.zeros.composer.field.FileSign
import build.zeros.core.composer.Pill
import build.zeros.core.composer.PillContents
import build.zeros.core.composer.label
import build.zeros.core.link.LinkState
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosSheet
import build.zeros.design.ZerosSmallButton
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import kotlinx.coroutines.flow.first

@Composable
internal fun ReferenceSheet(
    shown: Over.Reference?,
    onClose: () -> Unit,
    onFile: (Pill.File) -> Unit,
) {
    var result by remember { mutableStateOf<PillContents?>(null) }
    var attempt by remember { mutableStateOf(0) }
    LaunchedEffect(shown, attempt) {
        if (shown == null) return@LaunchedEffect
        while (true) {
            result = null
            result = shown.read()
            if (result != PillContents.Asleep) break
            // A wake on another device reopens this link. Looking at a folder must never wake it.
            shown.connection.first { it == LinkState.Open }
        }
    }
    ZerosSheet(shown, { it.pill.label.withShortWords() }, onClose) { reference ->
        val pill = reference.pill
        when (val read = result) {
            null -> {
                item { Note(R.string.composer_list_loading) }
            }

            PillContents.Asleep -> {
                item { Note(R.string.composer_list_asleep) }
            }

            PillContents.Missing -> {
                item {
                    Note(
                        if (pill is Pill.Skill) R.string.composer_skill_failed else R.string.composer_list_files_failed,
                    )
                }
                item { ZerosSmallButton(stringResource(R.string.composer_try_again), { attempt++ }) }
            }

            is PillContents.Skill -> {
                items(read.text.pieces()) {
                    SelectionContainer { Text(it.withShortWords(), color = ZerosColors.fg1, style = ZerosType.text) }
                }
            }

            is PillContents.Folder -> {
                if (read.names.isEmpty()) item { Note(R.string.composer_list_nothing) }
                items(read.names) { name ->
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .clip(RoundedCornerShape(12.dp))
                            .clickable(role = Role.Button) { onFile(Pill.File("${read.path}/$name")) }
                            .padding(vertical = 12.dp),
                        Arrangement.spacedBy(12.dp),
                        Alignment.CenterVertically,
                    ) {
                        val kind = FileKind.of(name)
                        if (kind != null) {
                            FileSign(kind, 20.dp)
                        } else {
                            val folder = name.endsWith('/')
                            val icon = if (folder) R.drawable.ic_composer_folder else R.drawable.ic_composer_file
                            Icon(painterResource(icon), null, Modifier.size(20.dp), ZerosColors.fg2)
                        }
                        Text(name.withShortWords(), color = ZerosColors.fg1, style = ZerosType.text)
                    }
                }
                if (read.mayHaveMore) item { Note(R.string.composer_folder_more) }
            }
        }
    }
}

@Composable
private fun Note(text: Int) {
    Text(stringResource(text), color = ZerosColors.fg2, style = ZerosType.text)
}
