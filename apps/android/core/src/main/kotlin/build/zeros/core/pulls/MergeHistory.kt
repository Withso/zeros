package build.zeros.core.pulls

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.OrderedSaves
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import java.time.Clock

@Serializable
public data class MergeRecord(
    val repository: String,
    val number: Int,
    val mergedAt: Long,
    val headSha: String,
)

@Serializable
internal class MergedPage(
    val items: List<MergeRecord>,
    val nextBefore: Int? = null,
)

internal const val MERGED_PULLS = "merged-pulls-v1"

/** The first repository owns the review row and the changes page. */
internal class MergeHistory(
    private val address: WorkspaceAddress,
    private val client: CloudClient,
    private val account: AccountKey,
    private val saved: SavedReads,
    scope: CoroutineScope,
    clock: Clock,
    private val changed: (List<MergeRecord>) -> Unit,
) {
    private val owner = SavedReadOwner.Workspace(address)
    private val saves = OrderedSaves(account, saved, scope, clock)
    private val records = mutableMapOf<Pair<String, Int>, MergeRecord>()
    private val lines = MutableStateFlow<List<MergeRecord>>(emptyList())
    val state = lines.asStateFlow()
    private var restored = false

    suspend fun read(repository: String) {
        if (!restored) {
            val copy = saved.read(account, owner, NAME)?.value
            if (copy != null) {
                try {
                    remember(WireJson.decodeFromString<MergedPage>(copy).items, restoring = true)
                } catch (_: IllegalArgumentException) {
                    // A fresh read can replace an unreadable copy.
                }
            }
            restored = true
            if (records.isNotEmpty()) save()
        }
        var before: Int? = null
        do {
            val page =
                try {
                    client.merged(address, repository, before)
                } catch (_: CloudFailure) {
                    return
                }
            remember(page.items.filter { it.repository.equals(repository, ignoreCase = true) })
            val next = page.nextBefore ?: return
            if (next <= 0 || (before != null && next >= before)) return
            before = next
        } while (true)
    }

    fun observed(
        repository: String,
        pull: GithubPull,
    ) {
        val at = pull.mergedAt ?: return
        remember(listOf(MergeRecord(repository, pull.number, at, pull.headSha)))
    }

    private fun remember(
        items: List<MergeRecord>,
        restoring: Boolean = false,
    ) {
        for (record in items) {
            val key = record.repository.lowercase() to record.number
            if (!restoring || key !in records) records[key] = record
        }
        val all = records.values.toList()
        if (all == lines.value) return
        lines.value = all
        changed(all)
        if (restored) save()
    }

    private fun save() {
        saves.save(owner, NAME, WireJson.encodeToString(MergedPage(lines.value)))
    }

    private companion object {
        const val NAME = "pulls.merged"
    }
}
