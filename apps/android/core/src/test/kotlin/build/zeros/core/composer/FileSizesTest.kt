package build.zeros.core.composer

import build.zeros.core.WireJson
import build.zeros.core.link.LinkState
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals

class FileSizesTest : SuggestionSource {
    override val state = MutableStateFlow(LinkState.Open)
    private val asked = mutableListOf<JsonObject>()
    private var answer = """{"files":["docs/a","docs/b"],"sizes":[0,null]}"""

    override suspend fun ask(
        operation: String,
        parameters: JsonObject,
    ): JsonElement {
        assertEquals("file.tree", operation)
        asked += parameters
        return WireJson.parseToJsonElement(answer)
    }

    override suspend fun openPulls(
        organizationId: String,
        repository: String,
    ): JsonObject = error("No repository")

    override suspend fun askGithub(body: JsonObject): JsonElement = error("No GitHub request")

    @Test
    fun `only visible paths in the right repository get confirmed sizes`() =
        runTest {
            val place = SuggestionPlace("org", "ws", repositories = mapOf("app" to "team/app"))
            val shown = listOf("app/docs/a", "app/docs/b")
            assertEquals(mapOf("app/docs/a" to 0L), place.sizes(this@FileSizesTest, shown))
            assertEquals(JsonPrimitive("team/app"), asked.single()["repository"])
            assertEquals(JsonPrimitive(true), asked.single()["includeSizes"])
            assertEquals("""["docs/a","docs/b"]""", asked.single()["sizePaths"].toString())
            answer = """{"files":["docs/a","docs/b"]}"""
            assertEquals(emptyMap(), place.sizes(this@FileSizesTest, shown))
            answer = """{"files":["docs/b","docs/a"],"sizes":[20,30]}"""
            assertEquals(emptyMap(), place.sizes(this@FileSizesTest, shown))
            state.value = LinkState.Asleep
            assertEquals(emptyMap(), place.sizes(this@FileSizesTest, shown))
            assertEquals(3, asked.size)
        }
}
