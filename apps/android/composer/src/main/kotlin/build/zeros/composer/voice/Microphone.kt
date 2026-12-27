package build.zeros.composer.voice

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.ManagedActivityResultLauncher
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts.RequestPermission
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.LifecycleStartEffect

/** The button that starts speaking. */
public class Microphone internal constructor(
    private val context: Context,
    private val dictation: Dictation,
    private val ask: ManagedActivityResultLauncher<String, Boolean>,
) {
    /** Android asks the person the first time, and the dictation starts right after the yes. */
    public fun tap() {
        if (isAllowed(context)) dictation.start() else ask.launch(Manifest.permission.RECORD_AUDIO)
    }

    /** The page of this app, where a person can take back a no. */
    public fun openSettings() {
        val page = Uri.fromParts("package", context.packageName, null)
        context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, page))
    }
}

/** Speaking also ends when the person leaves this screen or the app. What was said until then is kept. */
@Composable
public fun rememberMicrophone(dictation: Dictation): Microphone {
    val context = LocalContext.current
    val activity = LocalActivity.current
    val ask =
        rememberLauncherForActivityResult(RequestPermission()) { isAllowed ->
            when {
                isAllowed -> {
                    dictation.start()
                }

                activity == null -> {
                    dictation.denied(asksAgain = false)
                }

                else -> {
                    dictation.denied(
                        activity.shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO),
                    )
                }
            }
        }
    LifecycleStartEffect(dictation) {
        // Back from Settings.
        val state = dictation.state.value
        val isOff = state is DictationState.Off && state.problem == DictationProblem.MicrophoneOff
        if (isOff && isAllowed(context)) dictation.dismiss()
        onStopOrDispose { if (activity?.isChangingConfigurations != true) dictation.leave() }
    }
    return remember(context, dictation, ask) { Microphone(context, dictation, ask) }
}

private fun isAllowed(context: Context) =
    context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
