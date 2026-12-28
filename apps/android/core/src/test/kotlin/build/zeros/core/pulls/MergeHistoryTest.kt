package build.zeros.core.pulls

import build.zeros.core.CloudClient
import build.zeros.core.FakeSavedReads
import build.zeros.core.HttpResponse
import build.zeros.core.auth.AccountKey
import kotlinx.coroutines.test.runTest
import java.io.IOException
import java.time.Clock
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class MergeHistoryTest {
    @Test
    fun `merge lines survive a restart and a server without history`() =
        runTest {
            val saved = FakeSavedReads()
            var online = true
            val client =
                CloudClient("https://example.invalid") { request ->
                    if (!online) throw IOException()
                    assertTrue(request.url.contains("repository=one%2Fproject"))
                    val first = "&before=" !in request.url
                    if (!first) assertTrue(request.url.endsWith("&before=9"))
                    val number = if (first) 9 else 7
                    val next = if (first) 9 else null
                    val item = """{"repository":"one/project","number":$number,"mergedAt":10,"headSha":"original"}"""
                    val page = """{"items":[$item],"nextBefore":$next}"""
                    HttpResponse(200, emptyMap(), page.encodeToByteArray())
                }

            fun history() =
                MergeHistory(
                    FakeGithub.WORKSPACE,
                    client,
                    AccountKey("alpha", "me"),
                    saved,
                    backgroundScope,
                    Clock.systemUTC(),
                ) {}
            val live = history()
            live.read("one/project")
            live.read("one/project")
            assertEquals(listOf(9, 7), live.state.value.map { it.number })
            online = false
            val restored = history()
            restored.read("one/project")
            assertEquals(live.state.value, restored.state.value)
        }
}
