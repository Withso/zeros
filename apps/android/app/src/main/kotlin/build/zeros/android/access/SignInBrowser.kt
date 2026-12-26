package build.zeros.android.access

import android.content.ActivityNotFoundException
import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.browser.auth.AuthTabColorSchemeParams
import androidx.browser.auth.AuthTabIntent
import androidx.browser.customtabs.CustomTabColorSchemeParams
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.ui.graphics.toArgb
import androidx.core.net.toUri
import build.zeros.core.auth.AuthConfig
import build.zeros.design.ZerosColors

/**
 * The sign-in page in the person's own browser. An Auth Tab hands the answer straight to this app. A browser without it
 * opens the address of the answer as a link, which Android brings to [SignInAnswerActivity] because the app has proven that
 * the address is its own. Both ways, no other app can receive it.
 */
class SignInBrowser(
    private val activity: ComponentActivity,
    private val config: AuthConfig,
    onAnswer: (callback: String) -> Unit,
    onFailure: () -> Unit,
) {
    private val launcher: ActivityResultLauncher<Intent> =
        AuthTabIntent.registerActivityResultLauncher(activity) { result ->
            when (result.resultCode) {
                AuthTabIntent.RESULT_OK -> result.resultUri?.let { onAnswer(it.toString()) } ?: onFailure()

                // Someone who closed the page sees the app again, and nothing else.
                AuthTabIntent.RESULT_CANCELED -> Unit

                else -> onFailure()
            }
        }

    /** False when the phone has no browser. */
    fun open(address: String): Boolean =
        try {
            val browser = authTabBrowser()
            if (browser != null) openAuthTab(address, browser) else openCustomTab(address)
            true
        } catch (_: ActivityNotFoundException) {
            false
        }

    private fun openAuthTab(
        address: String,
        browser: String,
    ) {
        val colors = AuthTabColorSchemeParams.Builder().setToolbarColor(toolbar).build()
        val tab =
            AuthTabIntent
                .Builder()
                .setColorScheme(CustomTabsIntent.COLOR_SCHEME_DARK)
                .setDefaultColorSchemeParams(colors)
                .build()
        tab.intent.setPackage(browser)
        tab.launch(launcher, address.toUri(), config.callbackHost, config.callbackPath)
    }

    private fun openCustomTab(address: String) {
        val colors = CustomTabColorSchemeParams.Builder().setToolbarColor(toolbar).build()
        CustomTabsIntent
            .Builder()
            .setColorScheme(CustomTabsIntent.COLOR_SCHEME_DARK)
            .setDefaultColorSchemeParams(colors)
            .setShareState(CustomTabsIntent.SHARE_STATE_OFF)
            .build()
            .launchUrl(activity, address.toUri())
    }

    /** Only the person's own browser. Any app can say that it has an Auth Tab, and then show a page of its own. */
    private fun authTabBrowser(): String? =
        CustomTabsClient.getPackageName(activity, null)?.takeIf { CustomTabsClient.isAuthTabSupported(activity, it) }

    private companion object {
        val toolbar = ZerosColors.bg2.toArgb()
    }
}
