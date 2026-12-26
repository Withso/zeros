package build.zeros.core.transcripts

import build.zeros.core.WireJson
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals

class TranscriptModelsTest {
    private val catalog =
        File(System.getProperty("zeros.fixtures"))
            .resolve("../../../../../catalogs/models-v1.json")
            .let { WireJson.parseToJsonElement(it.readText()).jsonObject }

    @Test
    fun `the names are those of the catalog that the Mac has`() {
        val names =
            catalog.objects("families").mapValues { (provider, models) ->
                models.jsonArray.map { model ->
                    val fields = model.jsonObject
                    val label = checkNotNull(fields.textOf("label"))
                    checkNotNull(fields.textOf("value")).removeSuffix("[1m]") to
                        if (provider == "claude") label.removePrefix("Claude ") else label
                }
            }
        assertEquals(names, TranscriptModels.NAMES)
    }

    @Test
    fun `the short names are those of the catalog that the Mac has`() {
        val short =
            catalog
                .objects("aliases")
                .mapValues { (_, names) -> names.jsonObject.mapValues { (_, id) -> id.asText.orEmpty() } }
                .filterValues { it.isNotEmpty() }
        assertEquals(short, TranscriptModels.SHORT)
    }

    @Test
    fun `a model is found by its id with a date or a context, and by its short name`() {
        assertEquals("Opus 5.6", TranscriptModels.name("claude", "claude-opus-5-6-20260901"))
        assertEquals("Sonnet 5", TranscriptModels.name("claude", "claude-sonnet-5[1m]"))
        assertEquals("Fable 5.2", TranscriptModels.name("claude", "Fable"))
        assertEquals("Auto", TranscriptModels.name("cursor", "auto"))
    }

    @Test
    fun `a model that nobody knows keeps its id`() {
        assertEquals("claude-opus-9", TranscriptModels.name("claude", "claude-opus-9"))
        assertEquals("claude-opus-5-7", TranscriptModels.name("claude", "claude-opus-5-7"))
        assertEquals("auto", TranscriptModels.name("codex", "auto"))
        assertEquals("anything", TranscriptModels.name("another", "anything"))
    }

    private fun JsonObject.objects(name: String): JsonObject = getValue(name).jsonObject
}
