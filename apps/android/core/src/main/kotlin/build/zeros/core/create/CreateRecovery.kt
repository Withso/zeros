package build.zeros.core.create

import build.zeros.core.composer.Draft

/** Nothing was made, and the same request can't work before something else is chosen or changed. */
private val PendingCreate.refusedBeforeAllocation: Boolean get() =
    stage == CreateStage.Failed && workspaceId == null && problem != null && problem != CreateProblem.Failed

/** Only a known outcome can release the original content. Unknown receipts still need their original key. */
public val PendingCreate.canMoveToDraft: Boolean get() =
    refusedBeforeAllocation || problem == CreateProblem.Archived || problem == CreateProblem.Deleted ||
        (stopped && !nothingMade && stage == CreateStage.Stopped && !stopRequested)

/** Leaving a stopped workspace must not overwrite another start or combine two messages. */
internal fun CreateState.recover(
    id: String,
    explicit: Boolean,
): CreateState? {
    val item = pending[id] ?: return null
    if (!draft.field.isEmpty || item.active) return null
    val refused = item.refusedBeforeAllocation
    if (explicit) {
        if (!item.canMoveToDraft && !item.nothingMade) return null
    } else {
        if ((!refused && (!item.nothingMade || item.visible)) || draft != item.selection) return null
        if (item.messages.size > 1 || (item.messages.isNotEmpty() && !item.field.isEmpty)) return null
    }
    val first = item.messages.firstOrNull()
    val field = first?.field ?: item.field
    val rest =
        item.copy(
            messages = item.messages.drop(1),
            field = if (first == null) Draft() else item.field,
        )
    val left = if (rest.messages.isEmpty() && rest.field.isEmpty) pending - id else pending + (id to rest)
    return copy(
        draft = item.selection.copy(field = field, revision = draft.revision + 1),
        pending = left,
        problem = item.problem.takeIf { refused },
        repository = item.repository.takeIf { refused },
        branch = item.branch.takeIf { refused },
        refusedKey = item.key.takeIf { refused && first != null },
        refusedBody = item.body.takeIf { refused && first != null },
    )
}
