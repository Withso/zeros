package build.zeros.core.composer

import build.zeros.core.FakeSavedReads
import build.zeros.core.SavedReadChange
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

@OptIn(ExperimentalCoroutinesApi::class)
class PlanHintsTest {
    private val clock = Clock.fixed(Instant.ofEpochMilli(1000), ZoneOffset.UTC)
    private val me = AccountKey("alpha", "me")
    private val reading =
        """{"provider":"codex","plan":"pro","windows":[
            {"id":"five-hour","usedPercent":90.5,"resetsAt":2000,"observedAt":1000,"cycleId":"w_first"},
            {"id":"weekly","usedPercent":80,"resetsAt":600000,"observedAt":1000,"cycleId":"w_second"}]}"""

    private fun agent(usage: String = reading) =
        AgentOptions.Agent("codex", "Codex", true, "gpt", emptyList(), WireJson.parseToJsonElement(usage))

    @Test
    fun `a hint belongs to one account and cycle and survives a restart`() =
        runTest {
            val stores = mutableMapOf<AccountKey, FakeSavedReads>()
            val saved =
                object : SavedReads by FakeSavedReads() {
                    override suspend fun read(
                        account: AccountKey,
                        owner: SavedReadOwner,
                        name: String,
                    ) = stores[account]?.read(account, owner, name)

                    override suspend fun save(
                        account: AccountKey,
                        changes: List<SavedReadChange>,
                        at: Instant,
                    ) = stores.getOrPut(account, ::FakeSavedReads).save(account, changes, at)
                }

            fun start(who: AccountKey = me) = PlanHints(who, saved, backgroundScope, clock).also { runCurrent() }
            val hints = start()
            val plan = checkNotNull(hints.plan(agent(), clock.millis()))
            assertEquals("ChatGPT Pro", plan.plan)
            val first = checkNotNull(hints.next(plan, null))
            assertEquals(90.5, first.percent)
            hints.remember(first)
            assertEquals(first, hints.next(plan, first.cycleId))
            val next = start()
            val second = checkNotNull(next.next(plan, null))
            assertEquals("w_second", second.cycleId)
            next.remember(second)
            assertNull(start().next(plan, null))
            assertEquals(first, start(AccountKey("alpha", "other")).next(plan, null))
            val later = hints.plan(agent(reading.replace("w_first", "w_new")), clock.millis())
            assertEquals("w_new", start().next(later, null)?.cycleId)
        }

    @Test
    fun `no hint guesses a percent or reset or uses another agents plan`() =
        runTest {
            val hints = PlanHints(me, FakeSavedReads(), backgroundScope, clock)
            runCurrent()
            assertNull(hints.plan(agent().copy(id = "claude"), 1000))
            assertNull(hints.plan(agent().copy(usage = null), 1000))
            assertNull(hints.plan(agent("null"), 1000))
            assertNull(hints.plan(agent("""{"provider":"codex","plan":null,"windows":[]}"""), 1000))
            assertEquals(1, hints.plan(agent(), 2000)?.limits?.size)
            assertNull(hints.plan(agent(), 301000))
            val partial = reading.replace("90.5", "null").replace("600000", "null")
            val plan = checkNotNull(hints.plan(agent(partial), 1000))
            assertNull(plan.limits.single().backAt)
            assertNull(hints.next(plan, null))
            val full = reading.replace("90.5", "100").replace(":80,", ":79.9,")
            assertNull(hints.next(hints.plan(agent(full), 1000), null))
        }
}
