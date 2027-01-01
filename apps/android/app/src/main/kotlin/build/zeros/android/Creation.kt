package build.zeros.android

import build.zeros.core.auth.AccountKey
import build.zeros.core.composer.Draft
import build.zeros.core.create.SavedCreates
import build.zeros.core.create.retainedDrafts
import build.zeros.core.send.SavedSends
import build.zeros.core.send.asDraft
import build.zeros.core.send.unsent

internal suspend fun waitingDrafts(
    account: AccountKey,
    creates: SavedCreates,
    sends: SavedSends,
): List<Draft>? {
    // A transaction can move the last reference from a creation to a send between these reads.
    val local = creates.retainedDrafts(account) ?: return null
    val queued = sends.unsent(account) ?: return null
    return local + queued.map { it.asDraft }
}
