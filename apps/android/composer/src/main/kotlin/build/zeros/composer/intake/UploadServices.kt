package build.zeros.composer.intake

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.app.job.JobParameters
import android.app.job.JobService
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.os.Build
import android.os.IBinder
import androidx.annotation.RequiresApi
import build.zeros.composer.R
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.launch

/** The way since Android 14: a job that a person asked for, which may take as long as it needs. */
@RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
internal class UploadJob : JobService() {
    private val scope = MainScope()
    private var following: Job? = null

    override fun onStartJob(params: JobParameters): Boolean {
        // After Android ended the app there is nothing to show. The upload goes on when the app is opened.
        val first = Shown.now.value?.takeIf { !it.isOver }
        if (first == null) {
            Shown.isAwake = false
            return false
        }

        fun show(shown: Shown) =
            setNotification(params, NOTICE_ID, notice(this, shown), JOB_END_NOTIFICATION_POLICY_REMOVE)
        show(first)
        following =
            scope.launch {
                Shown.follow(::show)
                Shown.isAwake = false
                jobFinished(params, false)
            }
        return true
    }

    /** Most often the network is gone. Android starts the job again with the next one, unless a person stopped it. */
    override fun onStopJob(params: JobParameters): Boolean {
        following?.cancel()
        Shown.isAwake = params.stopReason != JobParameters.STOP_REASON_USER
        return Shown.isAwake
    }

    override fun onDestroy() {
        following?.cancel()
        super.onDestroy()
    }
}

/** The way up to Android 13. */
internal class UploadService : Service() {
    private val scope = MainScope()
    private var following: Job? = null

    // Only Android 14 and newer want a type, and there it never starts.
    @SuppressLint("ForegroundServiceType")
    override fun onStartCommand(
        intent: Intent?,
        flags: Int,
        startId: Int,
    ): Int {
        // Also when the upload is already over: Android insists on a notification after every start.
        Shown.now.value?.let { startForeground(NOTICE_ID, notice(this, it)) }
        val notices = getSystemService(NotificationManager::class.java)
        following =
            scope.launch {
                Shown.follow { notices.notify(NOTICE_ID, notice(this@UploadService, it)) }
                Shown.isAwake = false
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf(startId)
            }
        return START_NOT_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        following?.cancel()
        Shown.isAwake = false
        super.onDestroy()
    }
}

internal class CancelUpload : BroadcastReceiver() {
    override fun onReceive(
        context: Context,
        intent: Intent,
    ) {
        Shown.now.value?.onCancel()
    }
}

/** Quiet, because it only tells what a person started. */
private fun notice(
    context: Context,
    shown: Shown,
): Notification {
    val name = context.getString(R.string.composer_uploads)
    context
        .getSystemService(NotificationManager::class.java)
        .createNotificationChannel(NotificationChannel(CHANNEL, name, NotificationManager.IMPORTANCE_LOW))
    val upload = shown.upload
    val app = context.packageManager.getLaunchIntentForPackage(context.packageName)
    val cancel = PendingIntent.getBroadcast(context, 0, Intent(context, CancelUpload::class.java), FLAGS)
    return Notification
        .Builder(context, CHANNEL)
        .setSmallIcon(shown.icon)
        .setContentTitle(
            if (upload.count > 1) {
                context.resources.getQuantityString(R.plurals.composer_upload_files, upload.count, upload.count)
            } else {
                context.getString(R.string.composer_upload, upload.name)
            },
        ).setContentText(
            if (upload.checking) {
                upload.chat
            } else {
                context.getString(
                    R.string.composer_upload_progress,
                    upload.chat,
                    megabytes(upload.sent),
                    megabytes(upload.total),
                )
            },
        ).setProgress(PARTS, (upload.sent * PARTS / upload.total.coerceAtLeast(1)).toInt(), upload.checking)
        .setCategory(Notification.CATEGORY_PROGRESS)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setContentIntent(app?.let { PendingIntent.getActivity(context, 0, it, FLAGS) })
        .addAction(
            Notification.Action
                .Builder(null as Icon?, context.getString(R.string.composer_upload_cancel), cancel)
                .build(),
        ).build()
}

private fun megabytes(bytes: Long): Long = (bytes + 500_000) / 1_000_000

private const val CHANNEL = "uploads"
private const val PARTS = 100
private const val FLAGS = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
