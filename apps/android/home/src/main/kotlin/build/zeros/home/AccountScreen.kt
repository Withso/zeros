package build.zeros.home

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import build.zeros.core.AccountUser
import build.zeros.core.WorkspaceAddress
import build.zeros.core.home.AccountHome
import build.zeros.core.home.AccountPlace
import build.zeros.core.home.Connection
import build.zeros.core.home.HomeView
import build.zeros.core.home.OrganizationHome
import build.zeros.home.create.NewSessions
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import java.time.Instant

/** Everything a signed-in person sees. It stays up to date while it is on screen. */
@Composable
public fun AccountScreen(
    home: AccountHome,
    person: AccountUser,
    isSigningOut: Boolean,
    onSignOut: () -> Unit,
    /** Workspaces that something outside of these screens opens. */
    visits: Flow<WorkspaceAddress> = emptyFlow(),
    sessions: NewSessions? = null,
    /** An open workspace of an organization, by its ID, with the way back. Null as long as the app can't open one. */
    workspace: (@Composable (OrganizationHome, id: String, Connection, onBack: () -> Unit) -> Unit)? = null,
) {
    val place by home.place.collectAsState()
    val organizations by home.organizations.collectAsState()
    val connection by home.connection.collectAsState()
    val signOut by rememberUpdatedState(onSignOut)
    val actions = remember(home) { LiveActions(home) { signOut() } }

    val lifecycle = LocalLifecycleOwner.current.lifecycle
    // Teardown of this coroutine can finish after Android has released the activity.
    val context = LocalContext.current.applicationContext
    val senders = (place as? AccountPlace.Inside)?.home?.senders
    LaunchedEffect(senders, lifecycle, context) {
        if (senders == null) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            val changed =
                object : BroadcastReceiver() {
                    override fun onReceive(
                        context: Context,
                        intent: Intent,
                    ) = senders.visible(true)
                }
            val times = IntentFilter(Intent.ACTION_TIME_CHANGED).apply { addAction(Intent.ACTION_TIMEZONE_CHANGED) }
            var registered = false
            try {
                context.registerReceiver(changed, times)
                registered = true
                senders.visible(true)
                awaitCancellation()
            } finally {
                senders.visible(false)
                if (registered) context.unregisterReceiver(changed)
            }
        }
    }
    LaunchedEffect(home, lifecycle) { lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { home.stayLive() } }

    HomeScreens(
        place = shown(place),
        sessions = sessions,
        organizationHome = (place as? AccountPlace.Inside)?.home,
        person = person,
        organizations = organizations,
        connection = connection,
        isSigningOut = isSigningOut,
        actions = actions,
        workspace =
            workspace?.let { open ->
                { id, onBack ->
                    (place as? AccountPlace.Inside)?.home?.let { organization ->
                        val starts = sessions?.starts
                        if (starts == null) {
                            open(organization, id, connection, onBack)
                        } else {
                            starts.Workspace(organization, id) { open(organization, id, connection, onBack) }
                        }
                    }
                }
            },
        visits = visits,
    )
}

/** The one screen of an account that waits for its deletion. */
@Composable
public fun DeletionScreen(
    email: String,
    at: Instant,
    isRestoring: Boolean,
    hasFailed: Boolean,
    isSigningOut: Boolean,
    onRestore: () -> Unit,
    onSignOut: () -> Unit,
) {
    val restore by rememberUpdatedState(onRestore)
    val signOut by rememberUpdatedState(onSignOut)
    HomeScreens(
        place = HomePlace.DeletionScheduled(at, isRestoring, hasFailed),
        person = AccountUser(id = "", email = email, displayName = null, avatarUrl = null),
        organizations = emptyList(),
        connection = Connection.Live,
        isSigningOut = isSigningOut,
        actions = remember { DeletionActions({ restore() }, { signOut() }) },
    )
}

@Composable
private fun shown(place: AccountPlace): HomePlace =
    when (place) {
        AccountPlace.Opening -> {
            HomePlace.Opening
        }

        is AccountPlace.Inside -> {
            key(place.home) {
                val state by place.home.state.collectAsState()
                val icons by place.home.icons.icons
                    .collectAsState()
                HomePlace.Inside(place.organization, state, icons)
            }
        }

        AccountPlace.NoOrganization -> {
            HomePlace.NoOrganization
        }

        is AccountPlace.AccessEnded -> {
            HomePlace.AccessEnded(place.organizationName)
        }
    }

private class LiveActions(
    private val home: AccountHome,
    private val onSignOut: () -> Unit,
) : HomeActions {
    private val open: OrganizationHome? get() = (home.place.value as? AccountPlace.Inside)?.home

    override fun change(change: (HomeView) -> HomeView) {
        open?.change(change)
    }

    override suspend fun refresh() {
        home.refresh()
    }

    override fun look(repository: String) {
        open?.icons?.look(repository)
    }

    override fun open(workspaceId: String) {
        open?.read(workspaceId)
    }

    override fun enter(organizationId: String): Unit = home.enter(organizationId)

    override suspend fun checkAgain() {
        home.checkAgain()
    }

    override fun restoreAccount(): Unit = Unit

    override fun signOut(): Unit = onSignOut()
}

/** The rest belongs to an organization, and no screen there asks for it. */
private class DeletionActions(
    private val onRestore: () -> Unit,
    private val onSignOut: () -> Unit,
) : HomeActions {
    override fun change(change: (HomeView) -> HomeView): Unit = Unit

    override suspend fun refresh(): Unit = Unit

    override fun look(repository: String): Unit = Unit

    override fun open(workspaceId: String): Unit = Unit

    override fun enter(organizationId: String): Unit = Unit

    override suspend fun checkAgain(): Unit = Unit

    override fun restoreAccount(): Unit = onRestore()

    override fun signOut(): Unit = onSignOut()
}
