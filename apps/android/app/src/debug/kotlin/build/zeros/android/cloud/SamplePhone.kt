package build.zeros.android.cloud

import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import build.zeros.android.NoSavedSends
import build.zeros.core.auth.AccountKey
import build.zeros.core.auth.AuthConfig
import build.zeros.core.auth.AuthSession
import build.zeros.core.auth.Channel
import build.zeros.core.auth.SignInState
import build.zeros.core.auth.SignOutScope
import build.zeros.core.home.AccountHome
import build.zeros.home.AccountScreen
import build.zeros.session.SessionScreen
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * The app of a person who is signed in, with its real core and screens. Only the server, [cloud], and what the phone
 * saves are in memory. The core and the server run on the one thread of [scope].
 */
internal class SamplePhone(
    private val cloud: SampleCloud,
    private val scope: CoroutineScope,
    io: CoroutineDispatcher,
) {
    private val config = AuthConfig(Channel.Alpha, version = "0.0.0", clientId = "client_sample")
    private val store = SampleStore()
    private val session = AuthSession(config, cloud, store, store, scope, io)

    val home =
        AccountHome(
            account = AccountKey(config.environment, SampleAccount.ID),
            api = config.api,
            session = session,
            streams = cloud,
            accountPictures = { null },
            saved = store,
            savedChats = store,
            savedSends = NoSavedSends,
            sends = false,
            isOnline = cloud.online,
            scope = scope,
        )

    fun start() {
        scope.launch { session.restore() }
    }

    @Composable
    fun Screen() {
        val state by session.state.collectAsState()
        val signedIn = state as? SignInState.SignedIn ?: return
        AccountScreen(
            home = home,
            person = signedIn.me.user,
            isSigningOut = false,
            onSignOut = { scope.launch { session.signOut(SignOutScope.Current) } },
            workspace = { organization, id, connection, onBack ->
                SessionScreen(organization, id, connection, onBack)
            },
        )
    }
}
