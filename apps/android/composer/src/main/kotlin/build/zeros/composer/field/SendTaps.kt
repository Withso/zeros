package build.zeros.composer.field

import android.content.Context
import android.view.GestureDetector
import android.view.MotionEvent
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput

/** Stop can move under the finger that just tapped Send, even with the keyboard closed. */
internal class SendTaps(
    context: Context,
) : GestureDetector.SimpleOnGestureListener() {
    private val detector = GestureDetector(context, this).apply { setIsLongpressEnabled(false) }
    private var releasing = false
    private var sent = false
    private var repeated = false

    override fun onDoubleTap(e: MotionEvent): Boolean {
        repeated = sent
        return false
    }

    fun recordSend() {
        sent = releasing
    }

    val observe =
        Modifier.pointerInput(this) {
            awaitPointerEventScope {
                while (true) {
                    val touch = awaitPointerEvent(PointerEventPass.Initial).motionEvent ?: continue
                    if (touch.actionMasked == MotionEvent.ACTION_DOWN) repeated = false
                    detector.onTouchEvent(touch)
                    if (touch.actionMasked == MotionEvent.ACTION_DOWN) sent = false
                    if (touch.actionMasked == MotionEvent.ACTION_UP) {
                        releasing = true
                        awaitPointerEvent(PointerEventPass.Final)
                        releasing = false
                    }
                }
            }
        }

    val displacedStop =
        Modifier.pointerInput(this) {
            awaitEachGesture {
                val down = awaitFirstDown(pass = PointerEventPass.Initial)
                if (repeated) down.consume()
            }
        }
}
