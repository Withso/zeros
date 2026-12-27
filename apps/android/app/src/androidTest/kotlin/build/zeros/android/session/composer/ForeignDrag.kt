package build.zeros.android.session.composer

import android.content.ClipData
import android.content.ClipDescription
import android.os.Build
import android.os.Parcel
import android.view.DragEvent
import android.view.View

/** Another app's finger. It sends the events Android sends, because only Android itself can make them. */
internal class ForeignDrag(
    private val view: View,
    /** Any other view of the window. */
    private val beside: View,
    private val clip: ClipData,
) {
    fun start(): Boolean = send(DragEvent.ACTION_DRAG_STARTED)

    fun enter() = send(DragEvent.ACTION_DRAG_ENTERED)

    fun move(
        x: Float,
        y: Float,
    ) = send(DragEvent.ACTION_DRAG_LOCATION, x, y)

    /** The window tells a view that the finger has gone when it finds it over the next one. */
    fun leave() = beside.dispatchDragEvent(event(DragEvent.ACTION_DRAG_LOCATION, 0f, 0f))

    fun drop(
        x: Float,
        y: Float,
    ) = send(DragEvent.ACTION_DROP, x, y)

    fun end() = send(DragEvent.ACTION_DRAG_ENDED)

    private fun send(
        action: Int,
        x: Float = 0f,
        y: Float = 0f,
    ): Boolean = view.dispatchDragEvent(event(action, x, y))

    /** Written as the system writes it: what is held comes only with the drop, and before it only what kind it is. */
    private fun event(
        action: Int,
        x: Float,
        y: Float,
    ): DragEvent {
        val parcel = Parcel.obtain()
        parcel.writeInt(action)
        parcel.writeFloat(x)
        parcel.writeFloat(y)
        // How far the finger is from the middle of what it holds.
        parcel.writeFloat(0f)
        parcel.writeFloat(0f)
        if (Build.VERSION.SDK_INT > Build.VERSION_CODES.S) {
            // The display and the flags.
            parcel.writeInt(0)
            parcel.writeInt(0)
        }
        parcel.writeInt(0)
        parcel.write(clip.takeIf { action == DragEvent.ACTION_DROP })
        parcel.write(clip.description.takeUnless { action == DragEvent.ACTION_DRAG_ENDED })
        // No picture and no permissions.
        parcel.writeInt(0)
        parcel.writeInt(0)
        parcel.setDataPosition(0)
        return DragEvent.CREATOR.createFromParcel(parcel).also { parcel.recycle() }
    }

    private fun Parcel.write(value: ClipData?) {
        writeInt(if (value == null) 0 else 1)
        value?.writeToParcel(this, 0)
    }

    private fun Parcel.write(value: ClipDescription?) {
        writeInt(if (value == null) 0 else 1)
        value?.writeToParcel(this, 0)
    }
}
