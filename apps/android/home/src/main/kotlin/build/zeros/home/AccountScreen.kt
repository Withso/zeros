package build.zeros.home

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import build.zeros.core.AccountUser
import build.zeros.core.home.AccountHome
import build.zeros.core.home.AccountPlace
import build.zeros.core.home.HomeView
import build.zeros.core.home.OrganizationHome

/** Everything a signed-in person sees. It stays up to date while it is on screen. */
@Composable
public fun AccountScreen(
    home: AccountHome,
    person: AccountUser,
    isSigningOut: Boolean,
    onSignOut: () -> Unit,
) {
    val place by home.place.collectAsState()
    val organizations by home.organizations.collectAsState()
    val connection by home.connection.collectAsState()
    val signOut by rememberUpdatedState(onSignOut)
    val actions = remember(home) { LiveActions(home) { signOut() } }

    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(home, lifecycle) { lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { home.stayLive() } }

    HomeScreens(shown(place), person, organizations, connection, isSigningOut, actions)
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

    /** Opened means seen: what its agent finished is no longer news. */
    override fun open(workspaceId: String) {
        open?.show(workspaceId)
        open?.show(null)
    }

    override fun enter(organizationId: String): Unit = home.enter(organizationId)

    override suspend fun checkAgain() {
        home.checkAgain()
    }

    override fun signOut(): Unit = onSignOut()
}
