package build.zeros.core.trouble

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

/** The connected tools of an organization, with only what a sign-in sends back. */
@Serializable
internal class ToolList(
    val extensions: List<Tool>,
) {
    @Serializable
    class Tool(
        val id: String,
        val revision: Int,
        val config: JsonElement,
    )
}

@Serializable
internal class ToolSignInRequest(
    val config: JsonElement,
    val extensionId: String,
    val expectedRevision: Int,
)

@Serializable
internal class ToolSignInPage(
    val authorizationUrl: String,
)
