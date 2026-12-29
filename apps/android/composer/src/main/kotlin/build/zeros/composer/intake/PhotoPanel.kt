package build.zeros.composer.intake

import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.ext.SdkExtensions
import android.widget.photopicker.EmbeddedPhotoPickerFeatureInfo
import android.widget.photopicker.EmbeddedPhotoPickerProvider
import androidx.annotation.ChecksSdkIntAtLeast
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.photopicker.embedded.compose.EmbeddedPhotoPicker
import androidx.photopicker.embedded.compose.rememberEmbeddedPhotoPickerState
import kotlinx.coroutines.isActive

/** Whether Android can show its photo window as a part of the screen. Without it, there is `IntakeWindows.photos`. */
@get:ChecksSdkIntAtLeast(api = PANEL_SINCE, extension = Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
public val hasPhotoPanel: Boolean
    get() =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE &&
            SdkExtensions.getExtensionVersion(Build.VERSION_CODES.UPSIDE_DOWN_CAKE) >= PANEL_SINCE

/**
 * All photos and films of the phone, drawn by Android. The app learns only which ones were tapped, at once and in their
 * order. Android puts it above everything else in the window, so nothing can be drawn over it. Shows nothing without
 * [hasPhotoPanel].
 */
@Composable
public fun PhotoPanel(
    /** The photos of this panel that still stand in the field. One that goes there loses its number here. */
    chosen: List<Uri>,
    onChoose: (List<Uri>) -> Unit,
    onTakeOut: (List<Uri>) -> Unit,
    /** "Done", which Android shows when the panel has the whole height. */
    onDone: () -> Unit,
    /** The panel is gone. */
    onFail: () -> Unit,
    modifier: Modifier = Modifier,
    isWhole: Boolean = false,
    most: Int = MOST_PHOTOS,
    provider: EmbeddedPhotoPickerProvider? = null,
) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE || !hasPhotoPanel) return
    val here = rememberCoroutineScope()
    val state =
        rememberEmbeddedPhotoPickerState(
            initialExpandedValue = isWhole,
            initialMediaSelection = chosen.toSet(),
            onUriPermissionGranted = onChoose,
            onUriPermissionRevoked = onTakeOut,
            onSelectionComplete = onDone,
            // Android also calls this after the whole screen was closed.
            onError = { if (here.isActive) onFail() },
        )
    val looks =
        remember {
            EmbeddedPhotoPickerFeatureInfo
                .Builder()
                .setOrderedSelection(true)
                .setMaxSelectionLimit(most)
                .setMimeTypes(listOf("image/*", "video/*"))
                .setThemeNightMode(Configuration.UI_MODE_NIGHT_YES)
                .build()
        }
    val known = remember(state) { (chosen + state.selectedMedia).toMutableSet() }
    val isOpen = state.surfacePackage != null
    LaunchedEffect(state, chosen, isOpen) {
        known += chosen
        if (!isOpen) return@LaunchedEffect
        // A photo that was tapped a moment ago isn't in the field yet, so only one that was there can be gone.
        val gone = known - chosen.toSet()
        known -= gone
        state.deselectUris(gone.filter { it in state.selectedMedia })
    }
    LaunchedEffect(state, isWhole) { state.isExpanded = isWhole }
    EmbeddedPhotoPicker(state, modifier, provider, looks)
}

/** Android's photo window takes no more at once. */
internal const val MOST_PHOTOS = 100
private const val PANEL_SINCE = 15
