package build.zeros.core.composer

import build.zeros.core.WireJson
import build.zeros.core.link.LinkState
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put

/** Older workers can answer with their ordinary tree, without sizes. */
public suspend fun SuggestionPlace.sizes(
    source: SuggestionSource,
    visible: List<String>,
): Map<String, Long> {
    val groups = visible.groupBy { if (repositories.isEmpty()) null else it.substringBefore('/') }
    val known = mutableMapOf<String, Long>()
    for ((folder, paths) in groups) {
        if (source.state.value != LinkState.Open) break
        val repository = if (folder == null) null else repositories[folder] ?: continue
        val relative = if (folder == null) paths else paths.map { it.removePrefix("$folder/") }
        val request =
            buildJsonObject {
                put("workspaceId", key)
                repository?.let { put("repository", it) }
                put("limit", paths.size)
                put("includeSizes", true)
                put("sizePaths", JsonArray(relative.map(::JsonPrimitive)))
            }
        val answer =
            try {
                WireJson.decodeFromJsonElement<SizedFiles>(source.ask("file.tree", request))
            } catch (_: Exception) {
                currentCoroutineContext().ensureActive()
                continue
            }
        val sizes = answer.sizes ?: continue
        if (answer.files != relative || sizes.size != paths.size) continue
        paths.forEachIndexed { index, path -> sizes[index]?.takeIf { it >= 0 }?.let { known[path] = it } }
    }
    return known
}

@Serializable
private class SizedFiles(
    val files: List<String>,
    val sizes: List<Long?>? = null,
)
