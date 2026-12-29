package build.zeros.core.link

import build.zeros.core.CloudFailure
import build.zeros.core.HttpRequest
import kotlinx.serialization.Serializable
import java.net.URI
import java.net.URISyntaxException

/** Opens one connection, once and within a minute. Whoever has it is taken for this person, so it is never shown. */
@Serializable
internal class LinkTicket(
    private val url: String,
    private val protocols: List<String>,
) {
    /** The ticket travels as one of these. */
    val subprotocols: String get() = (protocols + LinkProtocol.NO_WAKING).joinToString(", ")

    /** Throws [CloudFailure] when it would travel in the open or can't be used. */
    fun request(onProtocol: ((String?) -> Unit)? = null): HttpRequest {
        val address =
            try {
                URI(url)
            } catch (_: URISyntaxException) {
                null
            }
        val isSafe = address?.scheme.equals("wss", ignoreCase = true) && !address?.host.isNullOrEmpty()
        // The network library names what is wrong with a header, and that would be the ticket.
        if (!isSafe || LinkProtocol.NAME !in protocols || !protocols.all(TOKEN::matches)) {
            throw CloudFailure(CloudFailure.Reason.Refused, code = "invalid_ticket")
        }
        return HttpRequest(
            "GET",
            url,
            mapOf(
                "X-Zeros-Client-Features" to
                    "interaction-result-v1, context-compact-v1, merge-preview-v1, setup-rerun-v1, " +
                    "file-sizes-v1, mcp-form-fields-v1, cut-revision-v1, attachment-resume-v1",
            ),
            onProtocol = onProtocol,
        )
    }

    override fun toString(): String = "ticket"
}

private val TOKEN = Regex("[!#$%&'*+.^_`|~0-9A-Za-z-]+")
