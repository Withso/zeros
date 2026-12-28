package build.zeros.composer.intake

import android.app.ForegroundServiceStartNotAllowedException
import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.annotation.DrawableRes
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.takeWhile
import kotlin.math.max
import kotlin.time.Duration.Companion.seconds

/** A file so big that a person does something else meanwhile. The sizes are in bytes. */
public data class BigUpload(
    val name: String,
    val chat: String,
    val sent: Long,
    val total: Long,
    val count: Int = 1,
    val checking: Boolean = false,
)

/**
 * Keeps the app running while a big upload is on its way and another app is in front. In return Android shows it in a
 * notification. The upload itself runs in the app as always. Everything here belongs to the main thread.
 */
public class BackgroundUpload(
    context: Context,
    @param:DrawableRes private val icon: Int,
    private val onCancel: () -> Unit,
) {
    private val context = context.applicationContext

    /**
     * Every step of the [upload], and null once it is over. Android only agrees while the app is on the screen, so the
     * first step is best told at once.
     */
    public fun show(upload: BigUpload?) {
        if (upload == null) {
            Shown.now.value = Shown.now.value?.copy(isOver = true)
        } else {
            Shown.now.value = Shown(upload, icon, onCancel)
            if (!Shown.isAwake) Shown.isAwake = stayAwake(upload)
        }
    }

    private fun stayAwake(upload: BigUpload): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            return try {
                context.startForegroundService(Intent(context, UploadService::class.java)) != null
            } catch (_: ForegroundServiceStartNotAllowedException) {
                false
            }
        }
        val job =
            JobInfo
                .Builder(NOTICE_ID, ComponentName(context, UploadJob::class.java))
                .setUserInitiated(true)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setEstimatedNetworkBytes(0, max(0, upload.total - upload.sent))
                .build()
        return context.getSystemService(JobScheduler::class.java).schedule(job) == JobScheduler.RESULT_SUCCESS
    }
}

/** What the notification says. Android makes the services itself, so they find it here. */
internal data class Shown(
    val upload: BigUpload,
    val icon: Int,
    val onCancel: () -> Unit,
    val isOver: Boolean = false,
) {
    companion object {
        val now = MutableStateFlow<Shown?>(null)

        /** Android was asked to keep the app running and hasn't stopped since. */
        var isAwake = false

        /** Until the upload is over. Android drops notifications that change too often. */
        suspend fun follow(show: (Shown) -> Unit) {
            now.takeWhile { it?.isOver == false }.conflate().collect {
                if (it != null) show(it)
                delay(1.seconds)
            }
        }
    }
}

internal const val NOTICE_ID = 40
