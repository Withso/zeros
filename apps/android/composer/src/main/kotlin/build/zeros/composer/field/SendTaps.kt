package build.zeros.composer.field

import android.view.View
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerType
import androidx.compose.ui.input.pointer.pointerInput
import build.zeros.composer.R

/** Stop can move under the finger that just tapped Send, even when the chat replaces the field. */
internal class SendTaps(
    private val view: View,
) {
    private var release: Long? = null

    val observe =
        Modifier.pointerInput(this) {
            awaitEachGesture {
                val down = awaitFirstDown(pass = PointerEventPass.Initial)
                if (down.type != PointerType.Touch) return@awaitEachGesture
                val up = waitForUpOrCancellation(PointerEventPass.Initial) ?: return@awaitEachGesture
                // Only a click dispatched during this release counts as a touch on Send.
                release = up.uptimeMillis
                try {
                    awaitPointerEvent(PointerEventPass.Final)
                } finally {
                    release = null
                }
            }
        }

    fun recordSend() {
        release?.let { view.setTag(R.id.composer_send_release, it) }
    }

    val stop =
        Modifier.pointerInput(this) {
            awaitEachGesture {
                val down = awaitFirstDown(pass = PointerEventPass.Initial)
                val sent = view.getTag(R.id.composer_send_release) as? Long ?: return@awaitEachGesture
                if (down.type == PointerType.Touch && down.uptimeMillis - sent in 0 until STILL) down.consume()
            }
        }

    private companion object {
        const val STILL = 500L
    }
}
