package build.zeros.android.session.composer

import android.content.ContextWrapper
import android.content.res.Configuration
import android.hardware.display.DisplayManager
import android.net.Uri
import android.os.IBinder
import android.view.Display
import android.view.SurfaceControlViewHost
import android.widget.photopicker.EmbeddedPhotoPickerClient
import android.widget.photopicker.EmbeddedPhotoPickerFeatureInfo
import android.widget.photopicker.EmbeddedPhotoPickerProvider
import android.widget.photopicker.EmbeddedPhotoPickerSession
import androidx.activity.ComponentActivity
import java.util.concurrent.Executor

/** A stand-in for Android's own photo window, which no test can tap. Only where the phone has such a window. */
internal class FakePhotoWindow(
    private val activity: ComponentActivity,
) : EmbeddedPhotoPickerProvider,
    EmbeddedPhotoPickerSession {
    private lateinit var client: EmbeddedPhotoPickerClient
    private lateinit var host: SurfaceControlViewHost
    lateinit var looks: EmbeddedPhotoPickerFeatureInfo
        private set
    var isOpen = false
        private set
    var isWhole = false
        private set

    /** The photos with a number, in the order of the taps. */
    val chosen = mutableListOf<Uri>()

    /** Those that lost their number because the field gave them back. */
    val takenBack = mutableListOf<Uri>()

    /** A tap on one of the photos: the first gives it a number, the second takes that away. */
    fun tap(photo: Uri) {
        if (chosen.remove(photo)) {
            client.onUriPermissionRevoked(listOf(photo))
        } else {
            chosen += photo
            client.onUriPermissionGranted(listOf(photo))
        }
    }

    fun done() = client.onSelectionComplete()

    fun fail() = client.onSessionError(IllegalStateException())

    override fun openSession(
        hostToken: IBinder,
        displayId: Int,
        width: Int,
        height: Int,
        featureInfo: EmbeddedPhotoPickerFeatureInfo,
        clientExecutor: Executor,
        callback: EmbeddedPhotoPickerClient,
    ) {
        isOpen = true
        client = callback
        looks = featureInfo
        chosen.clear()
        chosen += featureInfo.preSelectedUris
        host = SurfaceControlViewHost(activity, OnScreen(activity).display, hostToken)
        callback.onSessionOpened(this)
    }

    override fun close() {
        isOpen = false
        host.release()
    }

    override fun getSurfacePackage() = host.surfacePackage!!

    override fun notifyConfigurationChanged(configuration: Configuration) = Unit

    override fun notifyPhotoPickerExpanded(isExpanded: Boolean) {
        isWhole = isExpanded
    }

    override fun notifyResized(
        width: Int,
        height: Int,
    ) = Unit

    override fun notifyVisibilityChanged(isVisible: Boolean) = Unit

    /** As Android does, it tells the app of these photos, too. */
    override fun requestRevokeUriPermission(uris: List<Uri>) {
        takenBack += uris
        chosen -= uris.toSet()
        client.onUriPermissionRevoked(uris)
    }
}

/** Not every test activity knows its display, and the photo window asks for it. */
internal class OnScreen(
    activity: ComponentActivity,
) : ContextWrapper(activity) {
    private val screen = activity.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)

    override fun getDisplay(): Display = screen
}
