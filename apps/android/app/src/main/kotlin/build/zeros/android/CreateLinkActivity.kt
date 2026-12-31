package build.zeros.android

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import build.zeros.core.auth.AuthConfig

/** Return to the app's task even when a browser opens the link inside its own task. */
class CreateLinkActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null && intent.action == Intent.ACTION_VIEW) {
            (application as ZerosApp).share.take(intent)
        }
        val open = Intent(this, MainActivity::class.java).setAction(Intent.ACTION_MAIN)
        startActivity(
            open.addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP,
            ),
        )
        finish()
    }
}

internal fun Intent.isSignInAnswer(config: AuthConfig): Boolean {
    val uri = data ?: return false
    return action == Intent.ACTION_VIEW && uri.scheme == "https" &&
        uri.encodedAuthority == config.callbackHost && uri.encodedPath == config.callbackPath
}
