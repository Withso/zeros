package build.zeros.android

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.KeyboardShortcutGroup
import android.view.Menu
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.core.os.BundleCompat
import build.zeros.android.access.AccessModel
import build.zeros.android.access.PlayUpdate
import build.zeros.android.access.SignInBrowser
import build.zeros.android.share.ShareOver
import build.zeros.cloud.isOnline
import build.zeros.composer.field.fieldKeys
import build.zeros.core.auth.SignInFlow
import build.zeros.design.ZerosTheme
import build.zeros.home.AccountScreen
import build.zeros.session.SessionScreen

class MainActivity : ComponentActivity() {
    private val app get() = application as ZerosApp
    private val model: AccessModel by viewModels { AccessModel.Factory }

    override fun attachBaseContext(newBase: Context) {
        super.attachBaseContext(newBase)
        useDarkParts()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        useWholeScreen()
        super.onCreate(savedInstanceState)
        if (!isTaskRoot && intent.isFromIcon) {
            // A share or the answer of a browser gave the app its intent. Then Android starts it once more over itself
            // at each tap on the icon. What was there comes back, with the chat that was picked at the icon.
            if (savedInstanceState == null) answer(intent)
            finish()
            return
        }
        // The first frame shows the same mark at the same place, so the splash screen goes without a transition.
        splashScreen.setOnExitAnimationListener { it.remove() }
        val isFresh = savedInstanceState == null && !app.hasOpened
        val shared =
            savedInstanceState
                ?.takeIf { !app.hasOpened }
                ?.let { BundleCompat.getParcelable(it, SHARING, Intent::class.java) }
        if (!app.hasOpened && savedInstanceState != null) {
            val pending = BundleCompat.getParcelableArrayList(savedInstanceState, ARRIVALS, Intent::class.java)
            app.share.restore(pending.orEmpty())
        }
        app.hasOpened = true
        val browser = SignInBrowser(this, app.config, model::finishSignIn, model.signIn::failed)
        val update = PlayUpdate(this)
        if (savedInstanceState == null) {
            answer(intent)
        } else if (shared != null) {
            app.share.takeAgain(shared)
        }

        setContent {
            val state by model.state.collectAsState()
            val step by model.signIn.step.collectAsState()
            val isBusy by model.isBusy.collectAsState()
            val isOnline by remember { isOnline(app) }.collectAsState(true)
            val account by app.account.collectAsState()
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
                    val open = account?.takeIf { it.home.accountId == person.id } ?: return@ZerosRoot
                    ShareOver(
                        share = app.share,
                        sessions = open.sessions,
                        home = open.home,
                        composers = { open.fields.composers },
                        onLeave = { moveTaskToBack(true) },
                    ) {
                        AccountScreen(
                            home = open.home,
                            sessions = open.sessions,
                            person = person,
                            isSigningOut = isBusy,
                            onSignOut = model::signOut,
                            workspace = { organization, id, connection, onBack ->
                                SessionScreen(
                                    organization,
                                    id,
                                    connection,
                                    open.fields,
                                    app.config.callbackHost,
                                    onBack,
                                )
                            },
                            visits = app.share.visits,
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

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putParcelableArrayList(ARRIVALS, app.share.pending())
        outState.putParcelable(SHARING, app.share.waiting)
    }

    override fun onResume() {
        super.onResume()
        // Any answer of the browser came before this.
        model.signIn.closed()
    }

    private fun answer(intent: Intent) {
        if (intent.isSignInAnswer(app.config)) {
            intent.dataString?.let(model::finishSignIn)
            return
        }
        app.share.take(intent)
    }

    override fun onProvideKeyboardShortcuts(
        data: MutableList<KeyboardShortcutGroup>,
        menu: Menu?,
        deviceId: Int,
    ) {
        super.onProvideKeyboardShortcuts(data, menu, deviceId)
        val composers =
            app.account.value
                ?.fields
                ?.composers
        if (composers?.hasField == true) data += fieldKeys(resources)
    }

    private companion object {
        const val ARRIVALS = "sessionArrivals"
        const val SHARING = "sharing"
    }
}

private val Intent.isFromIcon: Boolean
    get() = action == Intent.ACTION_MAIN && hasCategory(Intent.CATEGORY_LAUNCHER)
