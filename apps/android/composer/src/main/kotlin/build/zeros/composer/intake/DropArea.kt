package build.zeros.composer.intake

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.draganddrop.dragAndDropTarget
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draganddrop.DragAndDropEvent
import androidx.compose.ui.draganddrop.DragAndDropTarget
import androidx.compose.ui.draganddrop.mimeTypes
import androidx.compose.ui.draganddrop.toAndroidDragEvent
import androidx.compose.ui.geometry.Offset

/** What the glass over the chat has to show. */
@Stable
public class DropState {
    public var held: Held by mutableStateOf(Held.Nothing)
        internal set

    /** Where the finger is in the window, while something is held. */
    public var finger: Offset by mutableStateOf(Offset.Unspecified)
        internal set
}

/** The whole chat, where files, words and links from another app can be let go. */
@Composable
public fun DropArea(
    state: DropState,
    rules: IntakeRules,
    onDrop: (Received) -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable BoxScope.() -> Unit,
) {
    val activity = LocalActivity.current
    val currentRules by rememberUpdatedState(rules)
    val currentOnDrop by rememberUpdatedState(onDrop)
    val target =
        remember(state, activity) {
            object : DragAndDropTarget {
                override fun onEntered(event: DragAndDropEvent) {
                    state.held = Held.of(event.mimeTypes(), currentRules)
                }

                override fun onMoved(event: DragAndDropEvent) {
                    state.finger = event.toAndroidDragEvent().run { Offset(x, y) }
                }

                override fun onExited(event: DragAndDropEvent) = letGo()

                override fun onEnded(event: DragAndDropEvent) = letGo()

                override fun onDrop(event: DragAndDropEvent): Boolean {
                    val isWelcome = state.held == Held.Welcome
                    letGo()
                    val drag = event.toAndroidDragEvent()
                    val clip = drag.clipData ?: return false
                    if (!isWelcome) return false
                    val permission = activity?.requestDragAndDropPermissions(drag)
                    currentOnDrop(received(clip) { permission?.release() })
                    return true
                }

                private fun letGo() {
                    state.held = Held.Nothing
                    state.finger = Offset.Unspecified
                }
            }
        }
    Box(modifier) {
        // Compose asks the first one that lies under the finger. As a parent of the text field, this would lose the
        // finger to the field, and the glass would go while it is over the field.
        Spacer(Modifier.matchParentSize().dragAndDropTarget(shouldStartDragAndDrop = { true }, target = target))
        content()
    }
}
