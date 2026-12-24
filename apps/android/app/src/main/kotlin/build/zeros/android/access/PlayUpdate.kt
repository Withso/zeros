package build.zeros.android.access

import android.content.ActivityNotFoundException
import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts.StartIntentSenderForResult
import androidx.core.net.toUri
import com.google.android.play.core.appupdate.AppUpdateManagerFactory
import com.google.android.play.core.appupdate.AppUpdateOptions
import com.google.android.play.core.install.model.ActivityResult
import com.google.android.play.core.install.model.AppUpdateType
import com.google.android.play.core.install.model.UpdateAvailability

/** Google Play's own update screen inside the app. When Play has none to show, its page of the app opens instead. */
class PlayUpdate(
    private val activity: ComponentActivity,
) {
    private val manager = AppUpdateManagerFactory.create(activity)

    // After an update the app starts again, and someone who closed Play's screen still sees that the app must update.
    private val launcher =
        activity.registerForActivityResult(StartIntentSenderForResult()) {
            if (it.resultCode == ActivityResult.RESULT_IN_APP_UPDATE_FAILED) openPage()
        }

    fun start() {
        manager.appUpdateInfo
            .addOnSuccessListener(activity) { info ->
                val isOffered =
                    info.updateAvailability() == UpdateAvailability.UPDATE_AVAILABLE ||
                        info.updateAvailability() == UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS
                val options = AppUpdateOptions.newBuilder(AppUpdateType.IMMEDIATE).build()
                val isShown = isOffered && info.isUpdateTypeAllowed(options)
                if (!isShown || !manager.startUpdateFlowForResult(info, launcher, options)) openPage()
            }.addOnFailureListener(activity) { openPage() }
    }

    private fun openPage() {
        val page = "https://play.google.com/store/apps/details?id=${activity.packageName}".toUri()
        try {
            activity.startActivity(Intent(Intent.ACTION_VIEW, page))
        } catch (_: ActivityNotFoundException) {
        }
    }
}
