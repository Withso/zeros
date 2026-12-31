package build.zeros.android

import android.view.InputDevice
import android.view.MotionEvent
import androidx.activity.ComponentActivity
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.junit4.AndroidComposeTestRule

/** Sends a finger tap at window coordinates and returns the release time for the next gesture. */
internal fun AndroidComposeTestRule<*, out ComponentActivity>.touch(
    point: Offset,
    down: Long,
    hold: Long = 16,
): Long {
    runOnUiThread {
        fun dispatch(
            action: Int,
            time: Long,
        ) {
            val finger =
                MotionEvent.PointerProperties().apply {
                    id = 0
                    toolType = MotionEvent.TOOL_TYPE_FINGER
                }
            val position =
                MotionEvent.PointerCoords().apply {
                    x = point.x
                    y = point.y
                }
            val event =
                MotionEvent.obtain(
                    down,
                    time,
                    action,
                    1,
                    arrayOf(finger),
                    arrayOf(position),
                    0,
                    0,
                    1f,
                    1f,
                    0,
                    0,
                    InputDevice.SOURCE_TOUCHSCREEN,
                    0,
                )
            try {
                activity.dispatchTouchEvent(event)
            } finally {
                event.recycle()
            }
        }
        dispatch(MotionEvent.ACTION_DOWN, down)
        dispatch(MotionEvent.ACTION_UP, down + hold)
    }
    waitForIdle()
    return down + hold
}
