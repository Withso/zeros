package build.zeros.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.cloud.KeystoreAuthVault
import build.zeros.core.MeResponse
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountData
import build.zeros.core.auth.AccountKey
import build.zeros.core.auth.AuthConfig
import build.zeros.core.auth.AuthFailure
import build.zeros.core.auth.AuthRecord
import build.zeros.core.auth.AuthSession
import build.zeros.core.auth.Channel
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.IOException
import java.security.KeyStore
import kotlin.time.Duration.Companion.seconds

/** The real Keystore exists only on a phone, so this can't run with the other tests of the vault. */
@RunWith(AndroidJUnit4::class)
class KeystoreAuthVaultTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val file = context.noBackupFilesDir.resolve("auth")

    @Before
    @After
    fun forgetEverything() {
        KeystoreAuthVault(context).write(null)
        loseTheKey()
    }

    @Test
    fun aLaterStartOfTheAppReadsWhatWasSaved() {
        assertNull(KeystoreAuthVault(context).read())
        assertSaved(startSigningIn())
        assertSaved(startSigningIn())

        KeystoreAuthVault(context).write(null)
        assertNull(KeystoreAuthVault(context).read())
        assertFalse(file.exists())
    }

    @Test
    fun theFileShowsNothingOfIt() {
        val secret = startSigningIn()
        val shown = file.readBytes().toString(Charsets.ISO_8859_1)
        assertFalse(secret in shown || "attempt" in shown)
    }

    @Test
    fun withoutItsKeyThePersonCanSignInAgain() {
        startSigningIn()
        loseTheKey()
        assertNull(KeystoreAuthVault(context).read())
        assertSaved(startSigningIn())
    }

    @Test
    fun startingOverNeedsNoKey() {
        startSigningIn()
        KeystoreAuthVault(context).reset()
        assertFalse(file.exists())
        assertSaved(startSigningIn())
    }

    /** The whole way back from the browser, because a phone's Java library has less in it than a computer's. */
    @Test
    fun theAnswerOfTheBrowserReachesTheProvider() {
        val failure =
            withSession { session ->
                val state = stateIn(session.begin())
                val answer = "https://app-alpha.zeros.build/auth/android/callback?code=a%20code&state=$state"
                runCatching { session.complete(answer) }.exceptionOrNull()
            }
        assertEquals(AuthFailure.Reason.Unavailable, (failure as AuthFailure).reason)
    }

    private fun loseTheKey() {
        KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry("build.zeros.auth")
    }

    /** Leaves a record with a real secret in it, and returns that secret. */
    private fun startSigningIn(): String = stateIn(withSession { it.begin() })

    private fun stateIn(address: String) = address.substringAfter("state=").substringBefore("&")

    private fun assertSaved(secret: String) {
        val record = checkNotNull(KeystoreAuthVault(context).read())
        assertTrue(secret in WireJson.encodeToString(AuthRecord.serializer(), record))
    }

    /** Without a connection. */
    private fun <T> withSession(work: suspend (AuthSession) -> T): T {
        val app = CoroutineScope(Job())
        val session =
            AuthSession(
                config = AuthConfig(Channel.Alpha, version = "0.1.0", clientId = "client"),
                transport = { throw IOException() },
                vault = KeystoreAuthVault(context),
                accounts = NoAccounts,
                scope = app,
                io = Dispatchers.IO,
            )
        return try {
            runBlocking { withTimeout(30.seconds) { work(session) } }
        } finally {
            app.cancel()
        }
    }

    private object NoAccounts : AccountData {
        override suspend fun open(
            account: AccountKey,
            me: MeResponse,
        ) = Unit

        override suspend fun me(account: AccountKey): MeResponse? = null

        override suspend fun eraseAll(except: AccountKey?) = Unit
    }
}
