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

    // Older rows have only the account store's ownership boundary.
    if (state.owner != null && state.owner != account) return null
    if (!state.draft.belongsTo(organizationId)) return null
    if (state.refusedKey != null || state.refusedBody != null) {
        if (state.refusedKey?.validKey() != true ||
            state.refusedBody?.requestOrNull()?.organizationId != organizationId
        ) {
            return null
        }
    }
    val active = mutableSetOf<String>()
    for ((id, item) in state.pending) {
        if (item.id != id || id.isBlank() || !item.key.validKey()) return null
        if (item.active && !active.add(item.key)) return null
        val selected = item.selection
        if (selected.project == null || !selected.belongsTo(organizationId)) return null
        val request = item.body.requestOrNull() ?: return null
        // The selection has already given up its opening words. Check the target without rewriting the replay.
        if (request.copy(name = null) != selected.request(withoutSending = true)) return null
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

private fun CreateDraft.belongsTo(organization: String): Boolean {
    if (organizationId != organization) return false
    val selected = project ?: return true
    if (selected.organizationId != organization || selected.repositories.isEmpty()) return false
    if (selected.id == null && selected.repositories.size != 1) return false
    return starts.keys.all { name -> selected.repositories.any { it.repository == name } }
}

private fun String.validKey(): Boolean = length in 1..200 && all { it in '!'..'~' }

private fun String.requestOrNull(): CreateRequest? =
    try {
        WireJson.decodeFromString<CreateRequest>(this)
    } catch (_: IllegalArgumentException) {
        null
    }
