package build.zeros.session.chat

import build.zeros.core.link.LinkFrame
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceLink
import build.zeros.core.turns.LiveAgent
import build.zeros.core.turns.WorkspaceFiles
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import okhttp3.OkHttpClient
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.time.Duration

class WorkspaceSourcesTest {
    /** An open workspace that says [answer] to everything. */
    private class Workspace(
        private val answer: String,
    ) : WorkspaceLink {
        val asked = mutableListOf<String>()
        override val state = MutableStateFlow(LinkState.Open)
        override val frames = emptyFlow<LinkFrame>()

        override suspend fun ask(
            type: String,
            fields: JsonObject,
            timeout: Duration,
        ): JsonElement {
            asked += type
            return Json.parseToJsonElement(answer)
        }

        override suspend fun send(
            type: String,
            fields: JsonObject,
        ) = Unit

        val sources =
            WorkspaceSources(
                chat = null,
                LiveAgent(this, "chat", "claude", CoroutineScope(Dispatchers.Default)),
                WorkspaceFiles(this),
                WebPictures(OkHttpClient()),
            )
    }

    @Test
    fun `a file of the workspace is words, a picture or neither`(): Unit =
        runBlocking {
            val states =
                mapOf(
                    """{"kind":"text","bytes":2,"content":"Hi"}""" to FileState.Words("Hi", 2),
                    """{"kind":"binary","bytes":2}""" to FileState.Foreign,
                    """{"kind":"too-large","bytes":2}""" to FileState.TooLarge,
                    """{"kind":"error","error":"file no longer exists on disk"}""" to FileState.Unreadable,
                )
            for ((answer, state) in states) assertEquals(state, Workspace(answer).sources.file("a").first(), answer)

            val words = Workspace("""{"kind":"text","bytes":2,"content":"Hi"}""")
            assertContentEquals("Hi".encodeToByteArray(), words.sources.bytes("a.md"))
            assertNull(Workspace("{}").sources.bytes("a.png"))
        }

    @Test
    fun `an address on the web isn't looked for in the workspace`(): Unit =
        runBlocking {
            val workspace = Workspace("""{"kind":"text","bytes":2,"content":"Hi"}""")
            assertNull(workspace.sources.bytes("http://localhost/a.png"))
            assertEquals(emptyList(), workspace.asked)
        }

    @Test
    fun `a task printed something, or its output is gone`(): Unit =
        runBlocking {
            val printed = Workspace("""{"taskId":"a","output":"Hi","truncated":true}""")
            assertEquals(TaskOutput.Printed("Hi", isCut = true), printed.sources.output("a").first())
            assertEquals(TaskOutput.Gone, Workspace("{}").sources.output("a").first())
        }
}
