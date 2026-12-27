package build.zeros.core.link

import build.zeros.core.CloudFailure.Reason
import build.zeros.core.link.LinkPhone.Companion.failure
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.seconds

/** How the agent of a session is asked to make room. */
@OptIn(ExperimentalCoroutinesApi::class)
class CompactingTest {
    private fun phone(test: suspend TestScope.(LinkPhone) -> Unit) =
        runTest {
            val phone = LinkPhone(this)
            phone.open()
            test(phone)
        }

    private fun TestScope.compact(phone: LinkPhone): Deferred<Result<String>> {
        val compacting =
            backgroundScope.async { runCatching { phone.link.compact("a", "claude") { begins.await() }.toString() } }
        runCurrent()
        return compacting
    }

    private val begins = CompletableDeferred<Unit>()

    /** As far as the request itself. */
    private fun TestScope.asked(phone: LinkPhone): Pair<Deferred<Result<String>>, JsonObject> {
        val compacting = compact(phone)
        phone.machine.answer(phone.received().single(), "AGENT_SESSION_LOADED", """"sessionId":"s"""")
        runCurrent()
        return compacting to phone.received().single()
    }

    @Test
    fun `waits until the agent has begun`() =
        phone { phone ->
            val (compacting) = asked(phone)
            assertTrue(compacting.isActive)
            begins.complete(Unit)
            assertTrue(compacting.await().isSuccess)
        }

    @Test
    fun `a workspace that refuses says why`() =
        phone { phone ->
            val (compacting, sent) = asked(phone)
            phone.machine.answer(sent, "AGENT_ERROR", """"code":"VALIDATION_FAILED"""")
            val failure = compacting.await().failure
            assertEquals(Reason.Refused, failure.reason)
            assertEquals("VALIDATION_FAILED", failure.code)
        }

    @Test
    fun `an agent that was done before anyone saw it begin is no failure`() =
        phone { phone ->
            val (compacting) = asked(phone)
            advanceTimeBy(9.seconds)
            assertTrue(compacting.isActive)
            advanceTimeBy(2.seconds)
            assertTrue(compacting.await().isSuccess)
        }

    @Test
    fun `asks what the session is called now, and then has that one make room`() =
        phone { phone ->
            val compacting = compact(phone)
            val load = phone.received().single()
            assertEquals("AGENT_LOAD_SESSION", load.text("type"))
            assertEquals("a", load.text("chatId"))
            assertEquals("claude", load.text("agentId"))
            assertEquals("true", load.text("adoptOnly"))
            assertTrue(compacting.isActive)

            phone.machine.answer(
                load,
                "AGENT_SESSION_LOADED",
                """"agentId":"other","sessionId":"s","executionId":"e"""",
            )
            runCurrent()
            val sent = phone.received().single()
            assertEquals("AGENT_COMPACT", sent.text("type"))
            assertEquals("claude", sent.text("agentId"))
            assertEquals("s", sent.text("sessionId"))
            assertEquals("e", sent.text("executionId"))
            begins.complete(Unit)
            assertTrue(compacting.await().isSuccess)
        }

    @Test
    fun `an answer without an executionId leaves it out`() =
        phone { phone ->
            val compacting = compact(phone)
            phone.machine.answer(phone.received().single(), "AGENT_SESSION_LOADED", """"sessionId":"s"""")
            runCurrent()
            val sent = phone.received().single()
            assertEquals("AGENT_COMPACT", sent.text("type"))
            assertEquals("s", sent.text("sessionId"))
            assertFalse("executionId" in sent)
            begins.complete(Unit)
            assertTrue(compacting.await().isSuccess)
        }

    @Test
    fun `without a sessionId nothing is sent`() =
        phone { phone ->
            val compacting = compact(phone)
            phone.machine.answer(phone.received().single(), "AGENT_SESSION_LOADED", """"executionId":"e"""")
            assertEquals(Reason.Unreadable, compacting.await().failure.reason)
            assertEquals(emptyList(), phone.received())
        }

    @Test
    fun `a session whose agent doesn't run isn't asked to make room`() =
        phone { phone ->
            val compacting = compact(phone)
            phone.machine.answer(phone.received().single(), "AGENT_ERROR", """"code":"session-expired"""")
            val failure = compacting.await().failure
            assertEquals(Reason.Refused, failure.reason)
            assertEquals("session-expired", failure.code)
            assertEquals(emptyList(), phone.received())
        }
}
