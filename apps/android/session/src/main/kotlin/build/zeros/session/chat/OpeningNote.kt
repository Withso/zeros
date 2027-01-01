package build.zeros.session.chat

import androidx.compose.runtime.Composable
import androidx.compose.runtime.ProvidableCompositionLocal
import androidx.compose.runtime.compositionLocalOf

public class OpeningNote(
    public val chatId: String,
    public val content: @Composable () -> Unit,
)

public val LocalOpeningNote: ProvidableCompositionLocal<OpeningNote?> = compositionLocalOf { null }
