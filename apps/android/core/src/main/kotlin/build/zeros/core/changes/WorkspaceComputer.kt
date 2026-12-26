package build.zeros.core.changes

import build.zeros.core.CloudFailure
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** The computer of a workspace, which answers only while it is awake. */
public fun interface WorkspaceComputer {
    /** What it says to the request [name], such as `git.diff`. Throws [CloudFailure]. */
    public suspend fun ask(
        name: String,
        fields: JsonObject,
    ): JsonElement
}
