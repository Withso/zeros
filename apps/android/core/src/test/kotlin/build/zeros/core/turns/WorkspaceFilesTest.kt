package build.zeros.core.turns

import build.zeros.core.WorkspaceRepository
import build.zeros.core.link.LinkPhone
import build.zeros.core.link.text
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import java.io.IOException
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.seconds

/** Reading files of a workspace, on a real link. */
class WorkspaceFilesTest {
    /** A workspace that answers what it is asked for, one request after the other. */
    private class Reader(
        val test: TestScope,
        repositories: List<WorkspaceRepository> = emptyList(),
    ) {
        val phone = LinkPhone(test)
        val files = WorkspaceFiles(phone.link, repositories)

        /** The parameters of everything that was asked, by operation. */
        val asked = mutableListOf<Pair<String?, JsonObject>>()

        /** Asks for [ask], and answers with [answers] in turn. A name alone is the code of an error. */
        suspend fun <T> get(
            vararg answers: String,
            ask: suspend WorkspaceFiles.() -> T,
        ): T {
            val asking = test.backgroundScope.async { files.ask() }
            answers.forEach(::answer)
            return asking.await()
        }

        fun answer(answer: String) {
            test.testScheduler.runCurrent()
            val request = phone.received().single()
            asked += request.text("op") to request["params"] as JsonObject
            if (answer.startsWith("{")) {
                phone.machine.result(request, answer)
            } else {
                phone.machine.answer(request, "WORKSPACE_ERROR", """"code":"$answer","message":"No"""")
            }
            test.testScheduler.runCurrent()
        }
    }

    private fun reader(
        vararg repositories: WorkspaceRepository,
        test: suspend Reader.() -> Unit,
    ) = runTest {
        val reader = Reader(this, repositories.toList())
        reader.phone.open()
        reader.test()
    }

    private fun picture(
        size: Int,
        version: String = "1:2",
    ) = """{"kind":"image","path":"a.png","bytes":$size,"media":{"mimeType":"image/png","version":"$version"}}"""

    private fun part(bytes: ByteArray) =
        """{"bytes":${bytes.size},"base64":"${Base64.getEncoder().encodeToString(bytes)}"}"""

    @Test
    fun `a file with words`() =
        reader {
            val words = get("""{"kind":"text","path":"a.md","bytes":5,"content":"Hall\u00f6"}""") { words("a.md") }
            assertEquals(FileAnswer.Words("Hallö", 5), words)
            val (operation, parameters) = asked.single()
            assertEquals("file.read", operation)
            assertEquals(setOf("path", "streamMedia"), parameters.keys)
            assertEquals("a.md", parameters.text("path"))
        }

    @Test
    fun `an empty file has no words, but is one`() =
        reader {
            val words = get("""{"kind":"text","path":"a.md","bytes":0,"content":""}""") { words("a.md") }
            assertEquals(FileAnswer.Words("", 0), words)
        }

    @Test
    fun `what has no words to show`() =
        reader {
            val answers =
                mapOf(
                    """{"kind":"too-large","bytes":3000000,"media":{"version":"v1"}}""" to FileAnswer.Foreign,
                    picture(9) to FileAnswer.Foreign,
                    picture(25_000_001) to FileAnswer.TooLarge,
                    """{"kind":"binary","path":"a.zip","bytes":9}""" to FileAnswer.Foreign,
                    """{"kind":"too-large","path":"a.log","bytes":9000000}""" to FileAnswer.TooLarge,
                    """{"kind":"error","bytes":0,"error":"file no longer exists on disk"}""" to FileAnswer.Missing,
                    """{"kind":"error","bytes":0,"error":"The file could not be read."}""" to FileAnswer.Failed,
                    """{"kind":"text","path":"a.md","bytes":5}""" to FileAnswer.Failed,
                    """{"kind":7}""" to FileAnswer.Failed,
                    "{}" to FileAnswer.Failed,
                    "NOT_FOUND" to FileAnswer.Failed,
                    "cloud_workspace_not_running" to FileAnswer.Asleep,
                )
            for ((answer, expected) in answers) assertEquals(expected, get(answer) { words("a") }, answer)
        }

    @Test
    fun `a large picture comes in parts`() =
        reader {
            val whole = ByteArray(1_200_000) { it.toByte() }
            val size = 512 * 1024
            val parts =
                listOf(
                    whole.copyOfRange(0, size),
                    whole.copyOfRange(size, 2 * size),
                    whole.copyOfRange(2 * size, whole.size),
                )
            val bytes = get(picture(whole.size), *parts.map(::part).toTypedArray()) { bytes("a.png") }
            assertContentEquals(whole, assertIs<FileAnswer.Bytes>(bytes).bytes)
            assertEquals(listOf<String?>("file.read") + List(3) { "file.readRange" }, asked.map { it.first })
            assertEquals(listOf("0", "$size", "${2 * size}"), asked.drop(1).map { it.second.text("offset") })
            assertEquals(listOf("$size", "$size", "151424"), asked.drop(1).map { it.second.text("length") })
            assertEquals(
                setOf("1:2" to "a.png"),
                asked
                    .drop(1)
                    .map {
                        it.second.text("version") to
                            it.second.text("path")
                    }.toSet(),
            )
        }

    @Test
    fun `the bytes of a file with words, and of one without any`() =
        reader {
            val words = get("""{"kind":"text","path":"a.md","bytes":3,"content":"abc"}""") { bytes("a.md") }
            assertContentEquals(byteArrayOf(97, 98, 99), assertIs<FileAnswer.Bytes>(words).bytes)
            val nothing = get(picture(0)) { bytes("a.png") }
            assertEquals(0, assertIs<FileAnswer.Bytes>(nothing).bytes.size)
        }

    @Test
    fun `a file that changed halfway is read once more from its start`() =
        reader {
            val new = byteArrayOf(4, 5)
            val bytes = get(picture(3), "FILE_CHANGED", picture(2, "3:4"), part(new)) { bytes("a.png") }
            assertContentEquals(new, assertIs<FileAnswer.Bytes>(bytes).bytes)
            assertEquals("3:4", asked.last().second.text("version"))

            val never = get(picture(3), "FILE_CHANGED", picture(3), "FILE_CHANGED") { bytes("a.png") }
            assertEquals(FileAnswer.Failed, never)
        }

    @Test
    fun `nothing is made up for a part that is wrong`() =
        reader {
            for (part in listOf(part(byteArrayOf(1)), part(ByteArray(4)), """{"bytes":3,"base64":"%%%"}""", "{}")) {
                assertEquals(FileAnswer.Failed, get(picture(3), part) { bytes("a.png") }, part)
            }
            assertEquals(FileAnswer.Failed, get("""{"kind":"image","bytes":3}""") { bytes("a.png") })
            assertEquals(FileAnswer.Failed, get(picture(-3)) { bytes("a.png") })
        }

    @Test
    fun `a file that is too large for a phone isn't fetched`() =
        reader {
            assertEquals(FileAnswer.TooLarge, get(picture(25_000_001)) { bytes("a.png") })
            assertEquals(1, asked.size)
        }

    @Test
    fun `many pictures at once wait for each other`() =
        reader {
            repeat(5) { test.backgroundScope.launch { files.bytes("$it.png") } }
            test.testScheduler.runCurrent()
            val first = phone.received()
            assertEquals(2, first.size)
            phone.machine.result(first.first(), "{}")
            test.testScheduler.runCurrent()
            assertEquals(1, phone.received().size)
        }

    @Test
    fun `with several repositories, the one that is meant is named`() =
        reader(
            WorkspaceRepository("example/app", null, "/home/user/project/app"),
            WorkspaceRepository("example/server", null, "/home/user/project/server"),
        ) {
            val file = """{"kind":"text","path":"a.md","bytes":0,"content":""}"""
            val places =
                mapOf(
                    "app/docs/a.md" to ("docs/a.md" to "example/app"),
                    "./server/a.md" to ("a.md" to "example/server"),
                    "/home/user/project/server/src/a.md" to ("src/a.md" to "example/server"),
                )
            for ((path, place) in places) {
                get(file) { words(path) }
                val parameters = asked.last().second
                assertEquals(place, parameters.text("path") to parameters.text("repository"))
                assertEquals(null, parameters["project"])
            }

            get(file) { words("/home/user/project/.context/plan.md") }
            val shared = asked.last().second
            assertEquals(
                listOf(".context/plan.md", null, "true"),
                listOf("path", "repository", "project").map(shared::text),
            )

            for (path in listOf("docs/a.md", "/etc/hosts", "app", "app/")) {
                assertEquals(FileAnswer.Missing, files.words(path), path)
                assertEquals(FileAnswer.Missing, files.bytes(path), path)
            }
            assertTrue(phone.received().isEmpty())
        }

    @Test
    fun `with one repository, a path goes as it is`() =
        reader(WorkspaceRepository("example/app", null, "/home/user/app")) {
            get("{}") { words("/home/user/app/a.md") }
            assertEquals("/home/user/app/a.md", asked.single().second.text("path"))
            assertEquals(null, asked.single().second["repository"])
        }

    @Test
    fun `a page with a file follows a workspace that wakes up`() =
        runTest {
            val reader = Reader(this)
            val shown = mutableListOf<FileAnswer>()
            reader.phone.machine.refusal = 409 to "cloud_workspace_not_running"
            reader.phone.show()
            val page = backgroundScope.launch { reader.files.follow("a.md").collect { shown += it } }
            testScheduler.runCurrent()
            assertEquals(listOf<FileAnswer>(FileAnswer.Asleep), shown)

            reader.phone.machine.refusal = null
            reader.phone.link.retry()
            testScheduler.runCurrent()
            reader.phone.ready()
            reader.answer("""{"kind":"text","bytes":2,"content":"Hi"}""")
            assertEquals(listOf(FileAnswer.Asleep, FileAnswer.Words("Hi", 2)), shown)
            assertTrue(page.isCompleted)
        }

    @Test
    fun `a page with a file is filled after a break`() =
        reader {
            val shown = mutableListOf<FileAnswer>()
            val page = test.backgroundScope.launch { files.follow("a.md").collect { shown += it } }
            test.testScheduler.runCurrent()
            phone.breaks(IOException())
            assertEquals(listOf<FileAnswer>(FileAnswer.Failed), shown)
            test.testScheduler.advanceTimeBy(5.seconds)
            phone.ready()
            answer("""{"kind":"text","bytes":2,"content":"Hi"}""")
            assertEquals(FileAnswer.Words("Hi", 2), shown.last())
            assertTrue(page.isCompleted)
        }
}
