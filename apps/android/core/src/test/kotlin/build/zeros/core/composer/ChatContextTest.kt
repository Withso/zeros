package build.zeros.core.composer

import build.zeros.core.WireJson
import build.zeros.core.link.LinkFrame
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceLink
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.yield
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration

@OptIn(ExperimentalCoroutinesApi::class)
class ChatContextTest {
    private val link = Frames()

    private fun TestScope.context(agent: String = "claude"): ChatContext {
        val context = ChatContext(link, "chat", agent)
        backgroundScope.launch { context.follow() }
        runCurrent()
        return context
    }

    @Test
    fun `nothing is known until the agent works`() =
        runTest {
            assertNull(context().use.value)
        }

    @Test
    fun `the last one heard counts`() =
        runTest {
            val context = context()

            link.says(""""used":124000,"size":200000""")
            assertEquals(ContextUse(124_000, 200_000), context.use.value)
            assertEquals(0.62f, context.use.value?.part)

            link.says(""""used":9000,"size":200000""")
            assertEquals(ContextUse(9_000, 200_000), context.use.value)
        }

    @Test
    fun `what is missing stays as it was`() =
        runTest {
            val context = context()
            link.says(""""size":200000""")
            assertNull(context.use.value)

            link.says(""""used":1000,"size":200000""")
            link.says(""""used":2000""")
            assertEquals(ContextUse(2_000, 200_000), context.use.value)
            link.says(""""size":1000000""")
            assertEquals(ContextUse(2_000, 1_000_000), context.use.value)
        }

    @Test
    fun `a model of Cursor can have an unknown size`() =
        runTest {
            val context = context("cursor")

            link.says(""""used":5000,"size":0""")

            assertEquals(ContextUse(5_000, null), context.use.value)
            assertNull(context.use.value?.part)
        }

    @Test
    fun `Codex says zero while it does not know`() =
        runTest {
            val context = context("codex")
            link.says(""""used":5000,"size":100000""")

            link.says(""""used":0,"size":0""")

            assertEquals(ContextUse(5_000, 100_000), context.use.value)
        }

    @Test
    fun `more than fits is full`() {
        assertEquals(1f, ContextUse(210_000, 200_000).part)
    }

    @Test
    fun `other chats, other news and nonsense are ignored`() =
        runTest {
            val context = context()

            link.says(""""used":1,"size":2""", chat = "another")
            link.says(""""used":1,"size":2""", update = "plan")
            link.says(""""used":-1,"size":2""")
            link.says(""""used":"1","size":2""")
            link.frames.emit(LinkFrame("AGENT_SESSION_UPDATE", json("""{"chatId":"chat","notification":7}""")))
            link.frames.emit(LinkFrame("ENGINE_READY", json("""{"chatId":"chat"}""")))

            assertNull(context.use.value)
        }

    @Test
    fun `only Claude and Codex make room when asked`() {
        assertTrue(ChatContext(link, "chat", "claude").canCompact)
        assertTrue(ChatContext(link, "chat", "codex").canCompact)
        assertFalse(ChatContext(link, "chat", "cursor").canCompact)
    }

    /** The test goes on when it was heard. */
    private suspend fun Frames.says(
        fields: String,
        chat: String = "chat",
        update: String = "usage_update",
    ) {
        val notification = """{"sessionId":"one","update":{"sessionUpdate":"$update",$fields}}"""
        frames.emit(LinkFrame("AGENT_SESSION_UPDATE", json("""{"chatId":"$chat","notification":$notification}""")))
        yield()
    }

    private class Frames : WorkspaceLink {
        override val state = MutableStateFlow(LinkState.Open)
        override val frames = MutableSharedFlow<LinkFrame>()

        override suspend fun ask(
            type: String,
            fields: JsonObject,
            timeout: Duration,
        ): JsonElement = throw AssertionError("It only listens")

        override suspend fun send(
            type: String,
            fields: JsonObject,
        ): Unit = throw AssertionError("It only listens")
    }

    private companion object {
        fun json(text: String): JsonObject = WireJson.parseToJsonElement(text).jsonObject
    }
}
