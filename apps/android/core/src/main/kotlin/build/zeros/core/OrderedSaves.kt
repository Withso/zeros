package build.zeros.core

import build.zeros.core.auth.AccountKey
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.time.Clock
import java.time.Instant

/** Saves in the order asked for, so an older answer never lands on a newer one. Nobody has to wait for it. */
internal class OrderedSaves(
    private val account: AccountKey,
    private val saved: SavedReads,
    private val scope: CoroutineScope,
    private val clock: Clock,
) {
    private val lane = Mutex()

    fun save(
        changes: List<SavedReadChange>,
        at: Instant = clock.instant(),
    ) {
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            lane.withLock { saved.save(account, changes, at) }
        }
    }

    fun save(
        owner: SavedReadOwner,
        name: String,
        value: String?,
    ): Unit = save(listOf(SavedReadChange(owner, name, value)))
}
