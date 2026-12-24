package build.zeros.android.access

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import build.zeros.android.MainActivity

/**
 * Takes the answer of the sign-in page when the browser opens it as a link, and shows nothing itself. It brings back the
 * screen that waits, which closes the browser above it. If that screen took the link itself, it could only be the one
 * screen of its task, and then a tap on the app's icon would close a sign-in page that is still needed.
 */
class SignInAnswerActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        intent.data?.let { answer ->
            startActivity(
                Intent(Intent.ACTION_VIEW, answer, this, MainActivity::class.java)
                    .addFlags(
                        Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                            Intent.FLAG_ACTIVITY_SINGLE_TOP,
                    ),
            )
        }
        finish()
    }
}
