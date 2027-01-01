package build.zeros.composer.field

import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosMenuAnchor
import build.zeros.design.zerosMenuButton

public class SendAlternative(
    public val label: String,
    public val anchor: ZerosMenuAnchor,
    public val onHold: () -> Unit,
)

public val LocalSendAlternative: androidx.compose.runtime.ProvidableCompositionLocal<SendAlternative?> =
    staticCompositionLocalOf { null }

@Composable
internal fun SendAction(
    label: String,
    onSend: () -> Unit,
    isOff: Boolean,
    content: @Composable () -> Unit,
) {
    val other = LocalSendAlternative.current
    if (other == null || isOff) {
        ZerosIconButton(label, onSend, Modifier.width(44.dp), isEnabled = !isOff, content = content)
    } else {
        Box(
            Modifier
                .size(48.dp)
                .clip(CircleShape)
                .zerosMenuButton(other.anchor)
                .combinedClickable(
                    role = Role.Button,
                    onLongClickLabel = other.label,
                    onLongClick = other.onHold,
                    onClick = onSend,
                ).semantics { contentDescription = label },
            Alignment.Center,
        ) { content() }
    }
}
