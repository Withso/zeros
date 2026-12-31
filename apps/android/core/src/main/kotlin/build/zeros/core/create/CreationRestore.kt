package build.zeros.core.create

import build.zeros.core.Placement
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import build.zeros.core.known

/**
 * A bad row is neither work to dispatch nor proof that any local files are unused.
 * Its revision still belongs to the store until an edit successfully replaces it.
 */
public fun SavedCreation.stateFor(
    account: AccountKey,
    organizationId: String,
): CreateState? {
    val state =
        try {
            WireJson.decodeFromString<CreateState>(text)
        } catch (_: IllegalArgumentException) {
            return null
        }

    fun owned(draft: CreateDraft): Boolean =
        draft.organizationId == organizationId &&
            (draft.project == null || draft.project.organizationId == organizationId)

    if (!owned(state.draft)) return null
    for ((id, item) in state.pending) {
        if (item.id != id || !owned(item.selection)) return null
    }
    for (made in state.made.values) {
        val workspace = made.workspace
        if (workspace.organizationId != organizationId || workspace.creatorUserId != account.accountId ||
            workspace.placement.known != Placement.Cloud
        ) {
            return null
        }
    }
    return state
}
