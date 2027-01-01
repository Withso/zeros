package build.zeros.android

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import build.zeros.composer.Composers
import build.zeros.core.Organization
import build.zeros.core.SavedReads
import build.zeros.core.auth.AccountKey
import build.zeros.core.create.SavedCreates
import build.zeros.core.home.AccountHome
import build.zeros.core.home.AccountPlace
import build.zeros.core.home.OrganizationHome
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosPill
import build.zeros.design.ZerosType
import build.zeros.home.create.ConfirmedStart
import build.zeros.home.create.NewSessions
import build.zeros.home.create.WorkspaceStarts
import build.zeros.session.chat.LocalOpeningNote
import build.zeros.session.chat.OpeningNote
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.launch
import java.time.Clock

internal fun newSessions(
    home: AccountHome,
    composers: Composers,
    saved: SavedCreates,
    scope: CoroutineScope,
    work: DeliveryWork,
    account: AccountKey,
    reads: SavedReads,
    clock: Clock = Clock.systemUTC(),
): NewSessions {
    val starts = Starts(home, composers, saved, scope, work, clock)
    return NewSessions(home, composers, saved, scope, starts, ConfirmedStart(account, reads)) { creates, draft, hold ->
        work.admit {
            val active = home.place.value as? AccountPlace.Inside ?: return@admit null
            val org = active.organization
            if (org.id != draft.organizationId || org.isViewOnly || !org.workspaceCapabilities.cloud ||
                org.seat == "free" || org.seat == "hold" || home.organizations.value.none { it.id == org.id } ||
                active.home.creates(saved, composers.drafts) !== creates
            ) {
                return@admit null
            }
            creates.submit(draft, hold, visible = true)
        }
    }
}

private class Starts(
    private val account: AccountHome,
    private val composers: Composers,
    private val saved: SavedCreates,
    private val scope: CoroutineScope,
    private val work: DeliveryWork,
    private val clock: Clock,
) : WorkspaceStarts {
    private val editors = mutableMapOf<Pair<String, String>, PendingEditor>()

    init {
        scope.launch {
            account.organizations.collect { organizations ->
                val removed = editors.keys.filter { key -> organizations.none { it.id == key.first } }
                removed.forEach { editors.remove(it)?.close() }
            }
        }
        scope.launch {
            account.place.collectLatest { place ->
                if (place !is AccountPlace.Inside) return@collectLatest
                val home = place.home
                val owner = home.creates(saved, composers.drafts)
                val seen =
                    owner.state.value
                        ?.made
                        ?.keys
                        .orEmpty()
                        .toMutableSet()
                owner.state.filterNotNull().collect { state ->
                    for (item in state.pending.values) {
                        val key = home.organizationId to item.id
                        if (item.nothingMade && key !in editors) owner.recoverDraft(item.id, explicit = false)
                    }
                    if (seen.addAll(state.made.keys)) home.refresh()
                }
            }
        }
    }

    private suspend fun release(
        key: Pair<String, String>,
        editor: PendingEditor,
    ): Boolean {
        if (!editor.finish()) return false
        if (!editor.visible && editors.remove(key, editor)) editor.close()
        return true
    }

    @Composable
    override fun Workspace(
        home: OrganizationHome,
        id: String,
        content: @Composable () -> Unit,
    ) {
        val owner = remember(home) { home.creates(saved, composers.drafts) }
        val state by owner.state.collectAsState()
        val note =
            remember(home, id, state?.made) {
                val made =
                    state?.made?.values?.firstOrNull {
                        it.workspace.id.equals(id, ignoreCase = true) &&
                            it.workspace.organizationId == home.organizationId &&
                            it.workspace.creatorUserId == home.viewerId
                    } ?: return@remember null
                val count = made.unreadableSubmoduleCount?.takeIf { it > 0 } ?: return@remember null
                OpeningNote(made.chat.chatId) {
                    Text(
                        pluralStringResource(R.plurals.creating_skipped, count, count),
                        Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 14.dp),
                        color = ZerosColors.fg3,
                        style = ZerosType.small,
                        textAlign = TextAlign.Center,
                    )
                }
            }
        CompositionLocalProvider(LocalOpeningNote provides note, content = content)
    }

    @Composable
    override fun Screen(
        home: OrganizationHome,
        organization: Organization,
        id: String,
        back: () -> Unit,
        draft: () -> Unit,
        open: @Composable (String, () -> Unit) -> Unit,
    ) {
        val owner = remember(home) { home.creates(saved, composers.drafts) }
        val state by owner.state.collectAsState()
        val known = state ?: return
        val key = organization.id to id
        val pending = known.pending[id]
        val made = known.made[id]
        val editor =
            remember(home, id) {
                pending?.let { editors.getOrPut(key) { PendingEditor(account, composers, saved, work, it, scope) } }
                    ?: editors[key]
            }
        var ready by remember(home, id) { mutableStateOf(false) }
        var opened by rememberSaveable(id) { mutableStateOf(false) }
        if (editor?.moved == true) {
            LaunchedEffect(id) { draft() }
        } else if (made != null) {
            val workspace = made.workspace.id
            LaunchedEffect(made, editor?.failed) {
                if (editor != null && !release(key, editor)) return@LaunchedEffect
                if (!opened) {
                    home.rooms.open(workspace).start(made.chat.chatId)
                    opened = true
                }
                ready = true
            }
            if (editor?.failed == true && !ready) {
                ZerosPill(
                    stringResource(build.zeros.home.R.string.create_save_failed),
                    action = stringResource(build.zeros.home.R.string.home_try_again),
                    onClick = editor::save,
                )
            } else if (ready) {
                open(workspace, back)
            }
        } else if (pending != null && editor != null) {
            DisposableEffect(editor) {
                editor.showing(true)
                onDispose {
                    editor.showing(false)
                    scope.launch {
                        while (!editor.visible && editors[key] === editor) {
                            if (release(key, editor)) {
                                if (!editor.visible) owner.recoverDraft(id, explicit = false)
                                break
                            }
                            delay(5000)
                        }
                    }
                }
            }
            PendingScreen(home, organization, editor, pending, clock, known.draft.field.isEmpty, back)
        } else {
            LaunchedEffect(id) {
                if (known.problem != null) draft() else back()
            }
        }
    }
}
