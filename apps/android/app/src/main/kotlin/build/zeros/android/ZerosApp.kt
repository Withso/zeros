package build.zeros.android

import android.app.Application
import build.zeros.cloud.AccountStore
import build.zeros.cloud.KeystoreAuthVault
import build.zeros.cloud.OkHttpTransport
import build.zeros.core.auth.AuthConfig
import build.zeros.core.auth.AuthSession
import build.zeros.core.auth.Channel
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob

/** What lives as long as the app runs. */
class ZerosApp : Application() {
    val config = AuthConfig(Channel.Alpha, BuildConfig.VERSION_NAME, BuildConfig.AUTH_CLIENT_ID)

    val session: AuthSession by lazy {
        AuthSession(
            config = config,
            transport = OkHttpTransport(),
            vault = KeystoreAuthVault(this),
            accounts = AccountStore(this),
            scope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
            io = Dispatchers.IO,
        )
    }

    /** False until the first screen opened, so only a fresh start of the app plays the start animation. */
    var hasOpened: Boolean = false
}
