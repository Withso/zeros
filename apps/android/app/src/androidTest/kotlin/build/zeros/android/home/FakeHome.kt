package build.zeros.android.home

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import build.zeros.core.AccountUser
import build.zeros.core.Organization
import build.zeros.core.home.Connection
import build.zeros.core.home.HomeState
import build.zeros.core.home.HomeView
import build.zeros.design.ZerosTheme
import build.zeros.home.HomeActions
import build.zeros.home.HomePlace
import build.zeros.home.HomeScreens
import kotlinx.coroutines.CompletableDeferred

/** The screens of a signed-in person, on data that the test sets and that their menus change. */
internal class FakeHome : HomeActions {
    var place by mutableStateOf<HomePlace>(HomePlace.Inside(HomeSamples.ZEROS_TEAM, HomeSamples.state()))
    var organizations by mutableStateOf(listOf(HomeSamples.ZEROS_TEAM))
    var connection by mutableStateOf(Connection.Live)
    val done = mutableListOf<String>()

    /** What opens on a tap on a workspace. */
    var workspace: (@Composable (String, () -> Unit) -> Unit)? by mutableStateOf(null)

    /** What a read waits for. */
    var answer = CompletableDeferred(Unit)

    /** The state of the open organization. */
    var state: HomeState
        get() = (place as HomePlace.Inside).state
        set(value) {
            place = (place as HomePlace.Inside).copy(state = value)
        }

    var view: HomeView
        get() = state.view
        set(value) {
            state = state.copy(view = value)
        }

    fun open(
        organization: Organization,
        state: HomeState,
    ) {
        place = HomePlace.Inside(organization, state, HomeSamples.icons)
    }

    @Composable
    fun Screens() {
        ZerosTheme {
            HomeScreens(
                place = place,
                person = ME,
                organizations = organizations,
                connection = connection,
                isSigningOut = false,
                actions = this,
                clock = { HomeSamples.NOW },
                workspace = workspace,
            )
        }
    }

    override fun change(change: (HomeView) -> HomeView) {
        view = change(view)
    }

    override suspend fun refresh() {
        done += "refresh"
        answer.await()
    }

    override fun look(repository: String) {
        looked += repository
    }

    val looked = mutableSetOf<String>()

    override fun open(workspaceId: String) {
        done += "open $workspaceId"
    }

    override fun enter(organizationId: String) {
        done += "enter $organizationId"
    }

    override suspend fun checkAgain() {
        done += "check again"
        answer.await()
    }

    override fun restoreAccount() {
        done += "restore"
    }

    override fun signOut() {
        done += "sign out"
    }

    private companion object {
        val ME = AccountUser("account", "ada@example.invalid", "Ada", avatarUrl = null)
    }
}
