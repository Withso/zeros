package build.zeros.session

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import build.zeros.composer.Composer
import build.zeros.core.composer.TileContent
import build.zeros.session.chat.FileScreen
import build.zeros.session.chat.FileState
import build.zeros.session.chat.OpenedChat

@Composable
internal fun DraftFile(
    composer: Composer?,
    id: String,
    chat: OpenedChat,
    close: () -> Unit,
) {
    val tile =
        composer
            ?.look
            ?.collectAsState()
            ?.value
            ?.tiles
            ?.find { it.id == id }
    val file = tile?.content as? TileContent.File
    var state by remember(file) { mutableStateOf<FileState>(FileState.Loading) }
    LaunchedEffect(composer, file) {
        if (composer == null || file == null) return@LaunchedEffect
        val text = composer.preview(id)
        if (text == null) {
            composer.openOutside(file)
            close()
        } else {
            state = FileState.Words(text, file.size)
        }
    }
    val name = file?.name.orEmpty()
    FileScreen(name, "", if (file == null) FileState.Unreadable else state, {
        (state as? FileState.Words)?.let { chat.share(name, it.text) }
    }, close) {}
}
