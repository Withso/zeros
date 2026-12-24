package build.zeros.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.cloud.KeystoreAuthVault
import build.zeros.core.MeResponse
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
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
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
        val first = startSigningIn()
        assertEquals(first, KeystoreAuthVault(context).read())
        val second = startSigningIn()
        assertNotEquals(first, second)
        assertEquals(second, KeystoreAuthVault(context).read())

        KeystoreAuthVault(context).write(null)
        assertNull(KeystoreAuthVault(context).read())
        assertFalse(file.exists())
    }

    @Test
    fun theFileShowsNothingOfIt() {
        startSigningIn()
        assertFalse(file.readBytes().toString(Charsets.ISO_8859_1).contains("attempt"))
    }

    @Test
    fun withoutItsKeyThePersonCanSignInAgain() {
        startSigningIn()
        loseTheKey()
        assertNull(KeystoreAuthVault(context).read())
        assertEquals(startSigningIn(), KeystoreAuthVault(context).read())
    }

    @Test
    fun startingOverNeedsNoKey() {
        startSigningIn()
        KeystoreAuthVault(context).reset()
        assertFalse(file.exists())
        assertEquals(startSigningIn(), KeystoreAuthVault(context).read())
    }

    /** The whole way back from the browser, because a phone's Java library has less in it than a computer's. */
    @Test
    fun theAnswerOfTheBrowserReachesTheProvider() {
        val failure =
            withSession { session ->
                val state = session.begin().substringAfter("state=").substringBefore("&")
                val answer = "https://app-alpha.zeros.build/auth/android/callback?code=a%20code&state=$state"
                runCatching { session.complete(answer) }.exceptionOrNull()
            }
        assertEquals(AuthFailure.Reason.Unavailable, (failure as AuthFailure).reason)
    }

    private fun loseTheKey() {
        KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry("build.zeros.auth")
    }

    /** Leaves a record with a real secret in it, and returns that record. */
    private fun startSigningIn(): AuthRecord {
        withSession { it.begin() }
        return checkNotNull(KeystoreAuthVault(context).read())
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
