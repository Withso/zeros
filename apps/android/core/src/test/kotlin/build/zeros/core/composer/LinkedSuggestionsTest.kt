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
    fun `the repository adds fifty open requests and keeps the branch state for duplicates`() =
        runTest {
            val open =
                (1..50).joinToString {
                    """{"number":$it,"title":"Item $it","url":"https://github.com/a/b/pull/$it","isDraft":true}"""
                }
            val client =
                CloudClient("https://api.example.com") { request ->
                    val body =
                        if (request.method == "GET") {
                            assertEquals(
                                "https://api.example.com/v1/cloud-v2/organizations/team/github/repositories/a/b/pulls",
                                request.url,
                            )
                            """{"pullRequests":[$open]}"""
                        } else {
                            """{"result":[{"number":1,"title":"Merged","url":"https://github.com/a/b/pull/1","state":"merged"}]}"""
                        }
                    HttpResponse(200, emptyMap(), body.encodeToByteArray())
                }
            val source = LinkedSuggestions(FakeWorkspace(backgroundScope), client, "space")
            val place = SuggestionPlace("team", "space", repository = "a/b")
            val list = place.branchPulls(source).withRepository(place.repositoryPulls(source))
            assertEquals(50, list.size)
            assertEquals("Merged", list.first().title)
            assertEquals(
                "#50",
                list
                    .last()
                    .row("item 50")
                    ?.title
                    ?.text,
            )
            assertEquals(
                "Draft",
                list
                    .last()
                    .row("50")
                    ?.state
                    ?.name,
            )
        }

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
