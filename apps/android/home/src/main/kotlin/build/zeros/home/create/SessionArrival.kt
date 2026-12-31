package build.zeros.home.create

import androidx.compose.runtime.Composable
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.res.stringResource
import build.zeros.composer.ComposerHint
import build.zeros.composer.ComposerLook
import build.zeros.composer.copyShare
import build.zeros.composer.intake.Received
import build.zeros.composer.withShare
import build.zeros.core.composer.Words
import build.zeros.core.create.CreateDraft
import build.zeros.core.create.CreateLink
import build.zeros.core.create.DraftOrigin
import build.zeros.core.home.AccountHome
import build.zeros.core.home.AccountPlace
import build.zeros.core.home.OrganizationHome
import build.zeros.home.R
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/** The account owns the copy and the save, even if Android replaces the activity. */
public fun NewSessions.receiveSession(
    account: AccountHome,
    home: OrganizationHome,
    delivery: String,
    link: CreateLink?,
    received: Received?,
    finished: () -> Unit,
) {
    scope
        .launch {
            // An organization switch can overtake even the first read of the field.
            val ready = snapshotFlow { current?.takeIf { it.field != null && !it.submitting } }
            val (place, editor) =
                combine(account.place, ready, ::Pair).first { (place, editor) ->
                    (place as? AccountPlace.Inside)?.home !== home || editor?.id == home.organizationId
                }
            if ((place as? AccountPlace.Inside)?.home !== home || editor == null || !editor.admits(home)) return@launch
            val field = editor.field ?: return@launch
            field.flush()
            if (delivery in editor.draft.deliveries) return@launch
            editor.openRequested = true
            field.state.write()
            if (link == null && received == null) return@launch
            editor.importing = true
            try {
                if (link != null) {
                    editor.select(home, link.repository, delivery, link = link)
                } else {
                    val copy = composers.copyShare(requireNotNull(received))
                    field.flush()
                    val draft = editor.draft
                    val next = draft.field.withShare(copy)
                    field.restore(next)
                    val shared = draft.sharedTiles + copy.tiles.map { it.id }
                    editor.edit(
                        draft.copy(
                            field = next,
                            deliveries = draft.record(delivery),
                            sharedTiles = next.tiles.map { it.id }.filter { it in shared },
                        ),
                    )
                }
                snapshotFlow { editor !== current || delivery in editor.storedDeliveries }.first { it }
            } finally {
                editor.importing = false
            }
        }.invokeOnCompletion {
            received?.close()
            finished()
        }
}

internal fun SessionEditor.select(
    home: OrganizationHome,
    repository: String,
    delivery: String? = null,
    projectId: String? = null,
    link: CreateLink? = null,
) {
    if (!admits(home) || submitting) return
    val local = field ?: return
    local.flush()
    val prompt = link?.prompt
    val keep =
        prompt != null &&
            draft.field.words.text
                .isNotEmpty()
    val next = if (prompt != null && !keep) draft.field.copy(words = Words(prompt)) else draft.field
    val origin =
        DraftOrigin(
            repository,
            projectId,
            link?.branch,
            fromLink = prompt != null,
            kept = keep,
            pending = true,
        )
    local.restore(next)
    edit(
        draft.copy(
            project = null,
            starts = emptyMap(),
            mergeInto = null,
            field = next,
            origin = origin,
            deliveries = if (delivery == null) draft.deliveries else draft.record(delivery),
        ),
    )
    openRequested = true
    refresh(home, replace = true)
}

@Composable
internal fun SessionEditor.OriginLine() {
    val origin = draft.origin ?: return
    when {
        projectsFailed && origin.pending -> {
            Line(
                stringResource(R.string.create_projects_failed),
                stringResource(R.string.home_try_again),
            ) { retrySelection() }
        }

        origin.missing -> {
            val name = origin.repository.orEmpty().substringAfter('/')
            Line(stringResource(R.string.outside_missing, name))
        }

        origin.kept -> {
            Line(stringResource(R.string.outside_kept))
        }

        origin.fromLink -> {
            Line(stringResource(R.string.outside_link))
        }
    }
}

internal fun ComposerLook.withShareHint(draft: CreateDraft): ComposerLook =
    if (tiles.any { it.id in draft.sharedTiles }) copy(hint = ComposerHint.Shared) else this

internal fun SessionEditor.emptyProjects(): Boolean =
    projects?.projects?.isEmpty() == true && draft.origin?.missing != true

// An older activity snapshot can contain several deliveries already saved by the account.
private fun CreateDraft.record(id: String): List<String> = (deliveries + id).takeLast(32)
