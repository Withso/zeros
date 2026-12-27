package build.zeros.composer.intake

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import androidx.activity.compose.ManagedActivityResultLauncher
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts.OpenMultipleDocuments
import androidx.activity.result.contract.ActivityResultContracts.PickMultipleVisualMedia
import androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia
import androidx.activity.result.contract.ActivityResultContracts.TakePicture
import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.FileProvider
import build.zeros.core.PersonalFolder
import java.io.File

/** Android's own windows for choosing. Each function says whether its window opened. */
public class IntakeWindows internal constructor(
    private val context: Context,
    private val photos: ManagedActivityResultLauncher<PickVisualMediaRequest, *>,
    private val camera: ManagedActivityResultLauncher<Uri, *>,
    private val files: ManagedActivityResultLauncher<Array<String>, *>,
    private val photo: MutableState<Uri?>,
) {
    /** Any app that takes pictures, so this one needs no right to the camera. */
    public val hasCamera: Boolean =
        context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)

    /** Photos and films over the whole screen, for phones without [hasPhotoPanel]. */
    public fun photos(): Boolean =
        opens {
            photos.launch(
                PickVisualMediaRequest
                    .Builder()
                    .setMediaType(PickVisualMedia.ImageAndVideo)
                    .setOrderedSelection(true)
                    .build(),
            )
        }

    public fun camera(): Boolean =
        opens {
            // Only digits, so the picture is called "Photo".
            val file = cameraFolder(context).resolve("${System.currentTimeMillis()}.jpg")
            file.parentFile?.mkdirs()
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.camera", file)
            photo.value = uri
            camera.launch(uri)
        }

    public fun files(): Boolean = opens { files.launch(arrayOf("*/*")) }

    /** A phone can come without such an app, or a company can turn it off. */
    private fun opens(launch: () -> Unit): Boolean =
        try {
            launch()
            true
        } catch (_: ActivityNotFoundException) {
            false
        }
}

/** As in `composer_camera.xml`. */
internal fun cameraFolder(context: Context): File = context.cacheDir.resolve(PersonalFolder.Camera.path)

/** Android can close the app while its camera is open; [onPicked] is called all the same. */
@Composable
public fun rememberIntakeWindows(onPicked: (List<Source>) -> Unit): IntakeWindows {
    val context = LocalContext.current
    val photo = rememberSaveable { mutableStateOf<Uri?>(null) }

    fun picked(sources: List<Source>) {
        if (sources.isNotEmpty()) onPicked(sources)
    }
    val photos =
        rememberLauncherForActivityResult(PickMultipleVisualMedia(MOST_PHOTOS)) { uris ->
            picked(uris.map(::Source))
        }
    val camera =
        rememberLauncherForActivityResult(TakePhoto) { isTaken ->
            val uri = photo.value ?: return@rememberLauncherForActivityResult
            photo.value = null
            if (isTaken) picked(listOf(Source(uri, isOurs = true))) else context.contentResolver.delete(uri, null, null)
        }
    val files =
        rememberLauncherForActivityResult(OpenFiles) { uris ->
            picked(uris.map { Source(it, isExact = true) })
        }
    return remember(context, photos, camera, files) { IntakeWindows(context, photos, camera, files, photo) }
}

/** The camera may write into this one file. */
private object TakePhoto : TakePicture() {
    override fun createIntent(
        context: Context,
        input: Uri,
    ): Intent =
        super
            .createIntent(context, input)
            .apply { clipData = ClipData.newRawUri(null, input) }
            .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
}

/** Only files that can be read. A Google document, for one, is none. */
private object OpenFiles : OpenMultipleDocuments() {
    override fun createIntent(
        context: Context,
        input: Array<String>,
    ): Intent = super.createIntent(context, input).addCategory(Intent.CATEGORY_OPENABLE)
}

/** Lends one empty file to the camera. A class of its own, because an app can have each provider only once. */
internal class CameraProvider : FileProvider()
