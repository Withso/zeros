package build.zeros.android

import android.content.Intent
import android.os.Bundle
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import build.zeros.core.HttpRequest
import build.zeros.core.auth.AuthFailure
import build.zeros.core.auth.SignOutScope
import kotlinx.coroutines.launch
import java.io.IOException

/**
 * Signs in at a test server as one of its people, or goes back to Alpha when no server is given. The README says how to
 * start it.
 */
class TestServerActivity : ComponentActivity() {
    private val app get() = application as TestServerApp

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val server = intent.getStringExtra("server")?.trimEnd('/')
        val person = intent.getStringExtra("person") ?: "ada"
        val choice = if (server == null) "Alpha" else "$person at $server"
        val status = TextView(this).apply { fitsSystemWindows = true }
        status.text = choice
        setContentView(status)
        lifecycleScope.launch {
            try {
                leave()
                app.testServer = server
                if (server != null) signIn(person)
                startActivity(
                    Intent(this@TestServerActivity, MainActivity::class.java)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
                )
                finish()
            } catch (failure: AuthFailure) {
                status.append("\n$failure")
            } catch (failure: IOException) {
                status.append("\n$failure")
            }
        }
    }

    /** Nothing of the last sign-in stays, not even a sign-out still owed, so no credential reaches another server. */
    private suspend fun leave() {
        try {
            app.session.restore()
            app.session.signOut(SignOutScope.Current)
        } catch (_: AuthFailure) {
            // Whatever is left of it goes now.
        }
        app.session.startOver()
    }

    /** The app's own sign-in, except that the page answers for [person] without a browser. */
    private suspend fun signIn(person: String) {
        val page = app.session.begin()
        val reply = app.transport.send(HttpRequest("GET", "$page&person=$person"))
        val callback = reply.headers["location"] ?: throw IOException(reply.body.decodeToString())
        app.session.complete(callback)
    }
}
