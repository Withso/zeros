package build.zeros.android

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import build.zeros.android.access.AccessModel
import build.zeros.android.access.PlayUpdate
import build.zeros.android.access.SignInBrowser
import build.zeros.cloud.isOnline
import build.zeros.core.auth.SignInFlow
import build.zeros.design.ZerosTheme
import build.zeros.home.AccountScreen
import build.zeros.session.SessionScreen

class MainActivity : ComponentActivity() {
    private val model: AccessModel by viewModels { AccessModel.Factory }

    override fun onCreate(savedInstanceState: Bundle?) {
        useWholeScreen()
        super.onCreate(savedInstanceState)
        // The first frame shows the same mark at the same place, so the splash screen goes without a transition.
        splashScreen.setOnExitAnimationListener { it.remove() }
        val app = application as ZerosApp
        val isFresh = savedInstanceState == null && !app.hasOpened
        app.hasOpened = true
        val browser = SignInBrowser(this, app.config, model::finishSignIn, model.signIn::failed)
        val update = PlayUpdate(this)
        if (savedInstanceState == null) answer(intent)

        setContent {
            val state by model.state.collectAsState()
            val step by model.signIn.step.collectAsState()
            val isBusy by model.isBusy.collectAsState()
            val isOnline by remember { isOnline(app) }.collectAsState(true)
            val home by app.home.collectAsState()
            LaunchedEffect(step) {
                (step as? SignInFlow.Step.Open)?.let { model.signIn.opened(browser.open(it.address)) }
            }
            ZerosTheme {
                ZerosRoot(
                    state = state,
                    step = step,
                    isOnline = isOnline,
                    isFresh = isFresh,
                    isBusy = isBusy,
                    onContinue = model::startSignIn,
                    onRetry = model::check,
                    onSignOut = model::leave,
                    onSignInAgain = model::signInAgain,
                    onRestoreAccount = model::restoreAccount,
                    onUpdate = update::start,
                    onLeave = { moveTaskToBack(true) },
                ) { person ->
                    // After a change of the account, the last one's home may end a moment later.
                    home?.takeIf { it.accountId == person.id }?.let {
                        AccountScreen(
                            home = it,
                            person = person,
                            isSigningOut = isBusy,
                            onSignOut = model::signOut,
                            workspace =
                                if (BuildConfig.SESSIONS) {
                                    { organization, id, connection, onBack ->
                                        SessionScreen(organization, id, connection, onBack)
                                    }
                                } else {
                                    null
                                },
                        )
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        answer(intent)
    }

    override fun onResume() {
        super.onResume()
        // Any answer of the browser came before this.
        model.signIn.closed()
    }

    private fun answer(intent: Intent) {
        if (intent.action == Intent.ACTION_VIEW) intent.dataString?.let(model::finishSignIn)
    }
}
