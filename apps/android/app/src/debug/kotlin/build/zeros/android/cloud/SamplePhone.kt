package build.zeros.android.cloud

import android.content.ContentResolver
import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import build.zeros.android.DeliveryWork
import build.zeros.android.newSessions
import build.zeros.android.share.ShareIn
import build.zeros.android.share.ShareOver
import build.zeros.android.waitingDrafts
import build.zeros.cloud.AccountStore
import build.zeros.composer.Composers
import build.zeros.core.auth.AccountKey
import build.zeros.core.auth.AuthConfig
import build.zeros.core.auth.AuthSession
import build.zeros.core.auth.Channel
import build.zeros.core.auth.SignInState
import build.zeros.core.auth.SignOutScope
import build.zeros.core.composer.Drafts
import build.zeros.core.home.AccountHome
import build.zeros.core.send.SavedSends
import build.zeros.home.AccountScreen
import build.zeros.home.create.NewSessions
import build.zeros.session.SessionFields
import build.zeros.session.SessionScreen
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import java.time.Clock

/**
 * The app of a person who is signed in, with its real core and screens. Only the server, [cloud], and what the phone
 * saves are in memory. The core and the server run on the one thread of [scope].
 */
internal class SamplePhone(
    private val cloud: SampleCloud,
    private val scope: CoroutineScope,
    io: CoroutineDispatcher,
    context: Context,
    /** Without it, the app is as it will be until messages may leave the phone. */
    canSend: Boolean = true,
    private val store: SampleStore = SampleStore(),
    val sends: SampleSends = SampleSends(store),
    clearFiles: Boolean = true,
    disk: AccountStore? = null,
    savedQueue: SavedSends? = disk,
    resolver: ContentResolver = context.contentResolver,
    clock: Clock = Clock.systemUTC(),
) {
    private val config = AuthConfig(Channel.Alpha, version = "0.0.0", clientId = "client_sample")
    private val account = AccountKey(config.environment, SampleAccount.ID)
    private val storage = disk?.takeIf { cloud.creation != null || savedQueue is DeliveryWork }
    private val session = AuthSession(config, cloud, store, storage ?: store, scope, io)

    private val queue = savedQueue ?: sends
    val home =
        AccountHome(
            account = account,
            api = config.api,
            session = session,
            streams = cloud,
            accountPictures = { null },
            saved = store,
            savedChats = store,
            savedSends = queue,
            sends = canSend,
            targetsStop = cloud.prompts.targetsStop,
            isOnline = cloud.online,
            clock = clock,
            scope = scope,
        )

    val share = ShareIn(context, scope, io, config.channel, cloud.creation != null) { home }

    // AccountStore reads become available only after AuthSession has admitted this account.
    private val composers by lazy {
        Composers(
            context = context,
            resolver = resolver,
            ears =
                cloud.creation?.ears ?: build.zeros.composer.voice
                    .PhoneEars(context),
            account = account,
            folder =
                storage?.files(account) ?: context.noBackupFilesDir.resolve("accounts/sample").apply {
                    if (disk == null && clearFiles) {
                        deleteRecursively()
                    }
                },
            savedDrafts = disk ?: store,
            savedReads = disk ?: store,
            scope = scope,
            waiting = { waitingDrafts(account, disk ?: store.creations, queue) },
        )
    }
    private val sessions by lazy {
        cloud.creation?.let { setup ->
            val saved = disk ?: store.creations
            val override = setup.submit
            if (override != null) {
                NewSessions(home, composers, saved, scope, submit = override)
            } else {
                store.creations.transfer = { key, change -> sends.save(key, change.chat, change.change) }
                val delivery = queue as? DeliveryWork ?: DeliveryWork(queue, saved) {}
                newSessions(home, composers, saved, scope, delivery, account, disk ?: store, clock)
            }
        }
    }
    val fields by lazy { SessionFields(composers, home.place, scope) }

    /** What stands in the message fields. */
    val drafts: Drafts get() = composers.drafts

    fun start() {
        scope.launch { session.restore() }
        scope.launch { share.keepWindow(session.state, flowOf(home)) }
    }

    @Composable
    fun Screen(onLeave: () -> Unit = {}) {
        val windows = cloud.creation?.windows
        if (windows == null) {
            Content(onLeave)
        } else {
            androidx.compose.runtime.CompositionLocalProvider(
                androidx.activity.compose.LocalActivityResultRegistryOwner provides windows,
            ) { Content(onLeave) }
        }
    }

    @Composable
    private fun Content(onLeave: () -> Unit) {
        val state by session.state.collectAsState()
        val signedIn = state as? SignInState.SignedIn ?: return
        // Attach the draft and upload hooks before Home can start a workspace.
        val active = fields
        ShareOver(share, home, { active.composers }, onLeave, sessions = sessions) {
            AccountScreen(
                home = home,
                sessions = sessions,
                person = signedIn.me.user,
                isSigningOut = false,
                onSignOut = { scope.launch { session.signOut(SignOutScope.Current) } },
                workspace = { organization, id, connection, onBack ->
                    SessionScreen(organization, id, connection, active, config.callbackHost, onBack)
                },
                visits = share.visits,
            )
        }
    }
}
