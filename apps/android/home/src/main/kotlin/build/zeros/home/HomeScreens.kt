package build.zeros.home

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleStartEffect
import build.zeros.core.AccountUser
import build.zeros.core.Organization
import build.zeros.core.WorkspaceAddress
import build.zeros.core.home.Connection
import build.zeros.core.home.HomeMenu
import build.zeros.core.home.HomeState
import build.zeros.core.home.HomeView
import build.zeros.core.home.RepositoryIcon
import build.zeros.design.ZerosBack
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosMenu
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosMenuLabel
import build.zeros.design.ZerosMenuLine
import build.zeros.design.ZerosMenuRole
import build.zeros.design.ZerosPill
import build.zeros.design.ZerosQuiet
import build.zeros.design.ZerosTopBar
import build.zeros.home.create.NewSessions
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZonedDateTime
import build.zeros.design.R as DesignR

/** Where a signed-in person is, with everything the screens there show. */
public sealed interface HomePlace {
    public data object Opening : HomePlace

    public data class Inside(
        val organization: Organization,
        val state: HomeState,
        /** By `owner/name` in lowercase. */
        val icons: Map<String, RepositoryIcon> = emptyMap(),
    ) : HomePlace

    public data object NoOrganization : HomePlace

    public data class AccessEnded(
        val organizationName: String,
    ) : HomePlace

    /** Nothing opens here any more, except by keeping the account. */
    public data class DeletionScheduled(
        val at: Instant,
        val isRestoring: Boolean,
        /** The last try to keep the account didn't go through. */
        val hasFailed: Boolean,
    ) : HomePlace
}

/** What a person can do on these screens. */
public interface HomeActions {
    public fun change(change: (HomeView) -> HomeView)

    /** Reads everything again. */
    public suspend fun refresh()

    /** The repository came on screen. */
    public fun look(repository: String)

    public fun open(workspaceId: String)

    public fun enter(organizationId: String)

    /** Looks whether the person is in an organization now. */
    public suspend fun checkAgain()

    /** Keeps the account that waits for its deletion. */
    public fun restoreAccount()

    public fun signOut()
}

/** The screens of a signed-in person: Home and Search with their menus, and what leads away from them. */
@Composable
public fun HomeScreens(
    place: HomePlace,
    person: AccountUser,
    organizations: List<Organization>,
    connection: Connection,
    isSigningOut: Boolean,
    actions: HomeActions,
    modifier: Modifier = Modifier,
    /** Gives the ages of the rows, in the time zone of the phone. */
    clock: () -> ZonedDateTime = ZonedDateTime::now,
    /** Workspaces that something outside of these screens opens. */
    visits: Flow<WorkspaceAddress> = emptyFlow(),
    sessions: NewSessions? = null,
    organizationHome: build.zeros.core.home.OrganizationHome? = null,
    /** An open workspace, by its ID, with the way back. Null as long as the app can't open one. */
    workspace: (@Composable (id: String, onBack: () -> Unit) -> Unit)? = null,
) {
    var page by rememberSaveable { mutableStateOf(Page.Home) }
    var isInSettings by rememberSaveable { mutableStateOf(false) }
    var opened by rememberSaveable(stateSaver = Opened.Saver) { mutableStateOf(null) }
    var viewMenu by rememberSaveable { mutableStateOf<HomeMenu?>(null) }
    var showsOrganizations by rememberSaveable { mutableStateOf(false) }
    val kept = rememberSaveableStateHolder()
    val isMenuOpen = viewMenu != null || showsOrganizations
    val focus = LocalFocusManager.current
    val letter = (person.displayName?.trim()?.ifEmpty { null } ?: person.email).letter
    val organization = (place as? HomePlace.Inside)?.organization
    val profile =
        remember(letter, organization?.name) {
            Profile(letter, organization?.name) {
                // The keyboard would stand over the menu.
                focus.clearFocus()
                showsOrganizations = true
            }
        }
    val isOutside = place !is HomePlace.Inside && place != HomePlace.Opening
    LaunchedEffect(isOutside) {
        if (!isOutside) return@LaunchedEffect
        viewMenu = null
        page = Page.Home
        opened = null
    }
    LaunchedEffect(organization?.id) {
        if (organization != null && opened?.organizationId != organization.id) opened = null
    }

    // The person came from another app. As long as they stay, a swipe back leads there again.
    // A shortcut can reopen the same workspace while a tile has taken the person elsewhere.
    var arrival by rememberSaveable { mutableIntStateOf(0) }
    var isVisit by remember { mutableStateOf(false) }
    val back = {
        isInSettings = false
        opened = null
        isVisit = false
    }
    val currentActions by rememberUpdatedState(actions)
    val editor = sessions?.current
    LaunchedEffect(editor, editor?.openRequested, organization?.id) {
        if (editor != null && editor.openRequested && editor.id == organization?.id) {
            editor.openRequested = false
            viewMenu = null
            showsOrganizations = false
            back()
            page = Page.Create
        }
    }
    LaunchedEffect(visits) {
        visits.collect { address ->
            viewMenu = null
            showsOrganizations = false
            isInSettings = false
            isVisit = opened == null
            arrival++
            opened = Opened(address.organizationId, address.workspaceId)
            currentActions.open(address.workspaceId)
        }
    }
    LifecycleStartEffect(Unit) { onStopOrDispose { isVisit = false } }
    val front =
        when {
            isInSettings -> Front.Settings
            else -> opened?.takeIf { workspace != null && !isOutside && it.isIn(organization) } ?: Front.Lists
        }

    Box(
        modifier
            .fillMaxSize()
            .background(ZerosColors.bg1)
            .windowInsetsPadding(sideInsets),
    ) {
        // Nothing behind an open menu can be reached, by a screen reader neither.
        Box(if (isMenuOpen) Modifier.clearAndSetSemantics {} else Modifier) {
            ZerosBack(
                current = front,
                behind = Front.Lists.takeIf { front != Front.Lists },
                onBack = back,
                isEnabled = !isMenuOpen && !(isVisit && front is Opened),
                isMoving = true,
            ) { shown ->
                when {
                    shown == Front.Settings -> {
                        SettingsScreen(person.email, isSigningOut, back, actions::signOut)
                    }

                    shown is Opened -> {
                        kept.SaveableStateProvider(shown.id) {
                            val starts = sessions?.starts
                            if (!shown.pending) {
                                key(arrival) { workspace?.invoke(shown.id, back) }
                            } else if (starts != null && organizationHome != null &&
                                organization != null && workspace != null
                            ) {
                                val draft = {
                                    if (opened == shown) {
                                        opened = null
                                        page = Page.Create
                                    }
                                }
                                starts.Screen(organizationHome, organization, shown.id, back, draft, workspace)
                            }
                        }
                    }

                    place is HomePlace.Inside -> {
                        kept.SaveableStateProvider(place.organization.id) {
                            InsideScreens(
                                place = place,
                                page = page,
                                editor = sessions?.current?.takeIf { it.id == place.organization.id },
                                home = organizationHome,
                                onPending = { id ->
                                    if (sessions?.starts != null) {
                                        opened = Opened(place.organization.id, id, pending = true)
                                    }
                                },
                                onPage = { page = it },
                                takesBack = !isMenuOpen && front == Front.Lists,
                                connection = connection,
                                actions = actions,
                                clock = clock,
                                profile = profile,
                                onViewMenu = { viewMenu = HomeMenu.All },
                                onOpen =
                                    { id: String -> opened = Opened(place.organization.id, id) }
                                        .takeIf { workspace != null },
                            )
                        }
                    }

                    else -> {
                        OutsideScreen(place, organizations.isNotEmpty(), profile, actions, clock)
                    }
                }
            }
        }

        val inside = place as? HomePlace.Inside
        ZerosMenu(
            page = viewMenu.takeIf { inside != null },
            name = { stringResource(it.title) },
            onPage = { viewMenu = it },
            parent = { it.parent },
        ) { menu ->
            if (inside != null) {
                ViewMenu(
                    menu = menu,
                    state = inside.state.shown,
                    onMenu = { viewMenu = it },
                    onChange = actions::change,
                    onReorder = {
                        viewMenu = null
                        page = Page.Reorder
                    },
                )
            }
        }
        ZerosMenu(
            page = Unit.takeIf { showsOrganizations },
            name = { stringResource(R.string.home_account) },
            onPage = { showsOrganizations = it != null },
            side = Alignment.Start,
        ) {
            OrganizationMenu(
                organizations = organizations,
                openId = inside?.organization?.id,
                onEnter = {
                    showsOrganizations = false
                    page = Page.Home
                    actions.enter(it)
                },
                onSettings = {
                    showsOrganizations = false
                    isInSettings = true
                },
            )
        }
    }
}

internal enum class Page { Home, Search, Reorder, Create }

/** What covers the whole screen. */
private sealed interface Front {
    data object Lists : Front

    data object Settings : Front
}

/** A workspace belongs to one organization, so it isn't there any more in another one. */
private data class Opened(
    val organizationId: String,
    val id: String,
    val pending: Boolean = false,
) : Front {
    /** Null while the person is on the way in. */
    fun isIn(organization: Organization?): Boolean = organization == null || organization.id == organizationId

    companion object {
        val Saver =
            listSaver<Opened?, String>(
                save = { it?.run { listOf(organizationId, id, pending.toString()) }.orEmpty() },
                restore = { if (it.isEmpty()) null else Opened(it[0], it[1], it.getOrNull(2).toBoolean()) },
            )
    }
}

@Composable
private fun OrganizationMenu(
    organizations: List<Organization>,
    openId: String?,
    onEnter: (String) -> Unit,
    onSettings: () -> Unit,
) {
    if (organizations.isNotEmpty()) {
        ZerosMenuLabel(stringResource(R.string.home_organization))
        for (organization in organizations) {
            ZerosMenuItem(
                text = organization.name,
                onClick = { onEnter(organization.id) },
                role = ZerosMenuRole.Choice(organization.id == openId),
            ) { Disc(organization.name.letter, 24.dp, 12.dp) }
        }
        ZerosMenuLine()
    }
    ZerosMenuItem(stringResource(R.string.home_settings), onSettings) {
        // As wide as the discs above it, so all names begin at the same place.
        Box(Modifier.width(24.dp), Alignment.Center) {
            Icon(painterResource(R.drawable.ic_settings), null, Modifier.size(20.dp), ZerosColors.fg2)
        }
    }
}

/** The person's picture, which opens the menu of their organizations. */
internal class Profile(
    val letter: String,
    /** The one that is open. */
    val organization: String?,
    val onOpen: () -> Unit,
)

@Composable
internal fun ProfileButton(profile: Profile) {
    ZerosIconButton(
        label = stringResource(R.string.home_account),
        onClick = profile.onOpen,
        modifier = Modifier.semantics { profile.organization?.let { stateDescription = it } },
    ) { Disc(profile.letter, 32.dp, 14.dp) }
}

/** The first letter of a name on a round grey ground. It is a picture, so it doesn't grow with the phone's text size. */
@Composable
private fun Disc(
    letter: String,
    size: Dp,
    textSize: Dp,
) {
    Box(
        Modifier
            .size(size)
            .clip(CircleShape)
            .background(ZerosColors.bg4)
            .clearAndSetSemantics {},
        contentAlignment = Alignment.Center,
    ) {
        val fontSize = with(LocalDensity.current) { textSize.toSp() }
        Text(letter, color = ZerosColors.fg2, style = TextStyle(fontSize = fontSize, fontWeight = FontWeight.Medium))
    }
}

private val String.letter: String
    get() = trim().let { if (it.isEmpty()) "·" else it.substring(0, it.offsetByCodePoints(0, 1)).uppercase() }

/** Signed in, but in no organization, or in an account that waits for its deletion. */
@Composable
private fun OutsideScreen(
    place: HomePlace,
    hasOther: Boolean,
    profile: Profile,
    actions: HomeActions,
    clock: () -> ZonedDateTime,
) {
    val scope = rememberCoroutineScope()
    var isChecking by remember { mutableStateOf(false) }
    val line =
        when (place) {
            is HomePlace.AccessEnded -> stringResource(R.string.home_no_access, place.organizationName)
            HomePlace.NoOrganization -> stringResource(R.string.home_no_organization)
            is HomePlace.DeletionScheduled -> stringResource(R.string.home_deletion, day(place.at, clock().zone))
            is HomePlace.Inside, HomePlace.Opening -> null
        }
    Box(Modifier.fillMaxSize()) {
        when {
            line == null -> {
                HomeSkeleton(Modifier.padding(top = topBarHeight()))
            }

            hasOther && place is HomePlace.AccessEnded -> {
                ZerosQuiet(line, action = stringResource(R.string.home_switch_organization), onAction = profile.onOpen)
            }

            place is HomePlace.DeletionScheduled -> {
                ZerosQuiet(
                    text = line,
                    action = stringResource(R.string.home_restore_account),
                    busy = place.isRestoring,
                    onAction = actions::restoreAccount,
                )
                if (place.hasFailed) {
                    Box(Modifier.fillMaxWidth().padding(top = topBarHeight()), Alignment.TopCenter) {
                        ZerosPill(stringResource(R.string.home_not_restored))
                    }
                }
            }

            else -> {
                ZerosQuiet(line, action = stringResource(R.string.home_check_again), busy = isChecking) {
                    isChecking = true
                    scope.launch {
                        actions.checkAgain()
                        isChecking = false
                    }
                }
            }
        }
        ZerosTopBar(Modifier.statusBarsPadding()) { ProfileButton(profile) }
    }
}

/** Until the Settings of the app are built, this one screen shows who is signed in and the way out. */
@Composable
private fun SettingsScreen(
    email: String,
    isSigningOut: Boolean,
    onBack: () -> Unit,
    onSignOut: () -> Unit,
) {
    Box(Modifier.fillMaxSize()) {
        ZerosQuiet(email, action = stringResource(R.string.home_sign_out), busy = isSigningOut, onAction = onSignOut)
        BackBar(onBack)
    }
}

@Composable
internal fun BackBar(
    onBack: () -> Unit,
    content: @Composable () -> Unit = {},
) {
    ZerosTopBar(Modifier.statusBarsPadding()) {
        ZerosIconButton(DesignR.drawable.ic_back, stringResource(R.string.home_back), onBack, size = 24.dp)
        content()
    }
}

/** The bar at the top and the phone's own above it. */
@Composable
internal fun topBarHeight(): Dp = WindowInsets.statusBars.asPaddingValues().calculateTopPadding() + 56.dp

/** The phone's own edges at the sides, when it lies on its side. */
private val sideInsets: WindowInsets
    @Composable get() = WindowInsets.systemBars.union(WindowInsets.displayCutout).only(WindowInsetsSides.Horizontal)
