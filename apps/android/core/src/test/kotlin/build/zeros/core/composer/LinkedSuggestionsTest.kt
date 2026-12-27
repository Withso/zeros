package build.zeros.core.composer

import build.zeros.core.CloudClient
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals

class LinkedSuggestionsTest {
    @Test
    fun `pull requests come from the server and never wake the workspace`() =
        runTest {
            val asked = mutableListOf<HttpRequest>()
            val client =
                CloudClient("https://api.example.com") {
                    asked += it
                    HttpResponse(200, emptyMap(), """{"result":[]}""".encodeToByteArray())
                }
            val source = LinkedSuggestions(FakeWorkspace(backgroundScope), client, "work space")
            val answer = source.askGithub(buildJsonObject { put("op", "gh.prList") })

            assertEquals("""{"result":[]}""", answer.toString())
            val request = asked.single()
            assertEquals("POST", request.method)
            assertEquals("https://api.example.com/v1/cloud-v2/workspaces/work+space/github", request.url)
            assertEquals("""{"op":"gh.prList"}""", request.body?.decodeToString())
            assertEquals(36, request.headers["Idempotency-Key"]?.length)
        }
}
