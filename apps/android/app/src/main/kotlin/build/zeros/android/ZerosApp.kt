package build.zeros.android

import android.app.Application
import android.app.UiModeManager
import build.zeros.cloud.AccountStore
import build.zeros.cloud.GitHubPictures
import build.zeros.cloud.KeystoreAuthVault
import build.zeros.cloud.OkHttpTransport
import build.zeros.cloud.isOnline
import build.zeros.core.auth.AccountKey
import build.zeros.core.auth.AuthConfig
import build.zeros.core.auth.AuthSession
import build.zeros.core.auth.Channel
import build.zeros.core.auth.SignInState
import build.zeros.core.home.AccountHome
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.plus
import kotlinx.coroutines.supervisorScope

/** What lives as long as the app runs. */
class ZerosApp : Application() {
    val config = AuthConfig(Channel.Alpha, BuildConfig.VERSION_NAME, BuildConfig.AUTH_CLIENT_ID)

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val transport by lazy { OkHttpTransport() }
    private val accounts by lazy { AccountStore(this) }

    val session: AuthSession by lazy {
        AuthSession(
            config = config,
            transport = transport,
            vault = KeystoreAuthVault(this),
            accounts = accounts,
            scope = scope,
            io = Dispatchers.IO,
        )
    }

    override fun onCreate() {
        super.onCreate()
        // Zeros is dark on every phone, and so is what Android itself shows in it, as the bar over selected words.
        getSystemService(UiModeManager::class.java).setApplicationNightMode(UiModeManager.MODE_NIGHT_YES)
    }

    /** What the signed-in account sees. It ends with the sign-in. */
    @OptIn(ExperimentalCoroutinesApi::class)
    val home: StateFlow<AccountHome?> by lazy {
        session.state
            .map { state -> (state as? SignInState.SignedIn)?.let { AccountKey(config.environment, it.me.user.id) } }
            .distinctUntilChanged()
            .transformLatest { account ->
                if (account == null) {
                    emit(null)
                } else {
                    supervisorScope {
                        emit(home(account, this + Dispatchers.Default.limitedParallelism(1)))
                        awaitCancellation()
                    }
                }
            }.stateIn(scope, SharingStarted.Eagerly, null)
    }

    private fun home(
        account: AccountKey,
        scope: CoroutineScope,
    ) = AccountHome(
        account = account,
        api = config.api,
        session = session,
        streams = transport,
        accountPictures = pictures,
        saved = accounts,
        savedChats = accounts,
        savedSends = accounts,
        sends = false,
        isOnline = isOnline(this),
        scope = scope,
    )

    private val pictures by lazy { GitHubPictures() }

    /** False until the first screen opened, so only a fresh start of the app plays the start animation. */
    var hasOpened: Boolean = false
}
