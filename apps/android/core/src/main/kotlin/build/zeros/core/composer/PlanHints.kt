package build.zeros.core.composer

import build.zeros.core.OrderedSaves
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import java.time.Clock

/** Only opaque cycle ids and their expiry are remembered across chats. */
public class PlanHints(
    account: AccountKey,
    saved: SavedReads,
    scope: CoroutineScope,
    private val clock: Clock,
) {
    private val saves = OrderedSaves(account, saved, scope, clock)
    private val seen = MutableStateFlow<Map<String, Long>?>(null)
    public val shown: StateFlow<Map<String, Long>?> = seen.asStateFlow()

    init {
        scope.launch {
            val copy = saved.read(account, SavedReadOwner.Account, NAME)
            seen.value =
                try {
                    copy?.let { WireJson.decodeFromString<Map<String, Long>>(it.value) }.orEmpty()
                } catch (_: IllegalArgumentException) {
                    emptyMap()
                }
        }
    }

    public fun plan(
        agent: AgentOptions.Agent?,
        now: Long,
    ): PlanLimits? {
        val plan = agent?.plan ?: return null
        // Compare the server's deadlines to the phone clock used for the next wake-up.
        val limits =
            plan.limits.mapNotNull { limit ->
                val expires = (limit.validUntil ?: return@mapNotNull null) - agent.serverOffset
                if (expires <= now) null else limit.copy(validUntil = expires, serverOffset = agent.serverOffset)
            }
        return if (limits.isEmpty()) null else plan.copy(limits = limits)
    }

    public fun next(
        plan: PlanLimits?,
        current: String?,
    ): PlanLimits.Limit? {
        val known = seen.value ?: return null
        return plan?.limits?.firstOrNull {
            val cycle = it.cycleId
            val percent = it.percent
            !cycle.isNullOrBlank() && it.backAt != null && (cycle == current || cycle !in known) &&
                percent != null && percent >= NEARLY_FULL && percent < FULL
        }
    }

    public fun remember(limit: PlanLimits.Limit) {
        val cycle = limit.cycleId ?: return
        val until = limit.backAt?.toEpochMilli() ?: return
        val known = seen.value ?: return
        if (cycle in known) return
        val now = clock.millis() + limit.serverOffset
        val active = known.filterValues { it > now } + (cycle to until)
        seen.value = active
        saves.save(SavedReadOwner.Account, NAME, WireJson.encodeToString(active))
    }

    private companion object {
        const val NAME = "composer.planHints"
        const val NEARLY_FULL = 80.0
        const val FULL = 100.0
    }
}
