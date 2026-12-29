package build.zeros.android.session.composer

import android.content.ClipData
import android.content.ClipDescription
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
        repeat(numbersBehindThePlace) { parcel.writeInt(0) }
        parcel.write(clip.takeIf { action == DragEvent.ACTION_DROP })
        parcel.write(clip.description.takeUnless { action == DragEvent.ACTION_DRAG_ENDED })
        // No picture and no permissions.
        parcel.writeInt(0)
        parcel.writeInt(0)
        parcel.setDataPosition(0)
        return DragEvent.CREATOR.createFromParcel(parcel).also { parcel.recycle() }
    }

    /**
     * How far the finger is from the middle of what it holds, the display, the result and more: nearly every Android has
     * other ones. All are 0 here, so only their count matters, and Android tells it with an event that holds nothing.
     */
    private val numbersBehindThePlace by lazy {
        val parcel = Parcel.obtain()
        repeat(MORE_THAN_AN_EVENT) { parcel.writeInt(0) }
        parcel.setDataPosition(0)
        val nothing = DragEvent.CREATOR.createFromParcel(parcel)
        parcel.setDataSize(0)
        nothing.writeToParcel(parcel, 0)
        val all = parcel.dataSize() / Int.SIZE_BYTES
        parcel.recycle()
        all - ACTION_AND_PLACE - WHAT_IS_HELD
    }

    private fun Parcel.write(value: ClipData?) {
        writeInt(if (value == null) 0 else 1)
        value?.writeToParcel(this, 0)
    }

    private fun Parcel.write(value: ClipDescription?) {
        writeInt(if (value == null) 0 else 1)
        value?.writeToParcel(this, 0)
    }

    private companion object {
        const val MORE_THAN_AN_EVENT = 64
        const val ACTION_AND_PLACE = 3

        /** Whether there is a clip, a description, a picture and permissions. */
        const val WHAT_IS_HELD = 4
    }
}
