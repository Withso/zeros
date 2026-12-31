package build.zeros.core.create

import build.zeros.core.auth.Channel
import java.net.URLDecoder

/** Foreign text for the local editor. The repository is not an authorization to look it up. */
public class CreateLink internal constructor(
    public val repository: String,
    public val branch: String?,
    public val prompt: String?,
)

private val repositoryName = Regex("""[A-Za-z0-9][A-Za-z0-9-]{0,38}/(?!\.\.?$)[A-Za-z0-9._-]{1,100}""")

// An empty username, password or port disappears when the Mac normalizes the URL.
private val createHost = Regex("""(?::?@)?create:?""")
private val parameters = setOf("repo", "branch", "prompt")

public fun Channel.createLink(address: String): CreateLink? {
    val scheme =
        when (this) {
            Channel.Alpha -> "zeros-alpha"
            Channel.Production -> "zeros"
        }
    // As with URL on the Mac, discard literal line breaks before decoding. Encoded ones remain data.
    val text = address.trim { it <= ' ' || it.isWhitespace() || it == '\uFEFF' }.filterNot { it in "\t\r\n" }
    if (text.substringBefore("://").lowercase() != scheme || text.substringAfter('#', "").isNotEmpty()) return null
    val target = text.substringAfter("://", "").substringBefore('#')
    if (!createHost.matches(target.substringBefore('?'))) return null
    val fields = mutableMapOf<String, String>()
    try {
        for (pair in target.substringAfter('?', "").splitToSequence('&')) {
            if (pair.isEmpty()) continue
            val key = URLDecoder.decode(pair.substringBefore('='), "UTF-8")
            if (key !in parameters || key in fields) return null
            fields[key] = URLDecoder.decode(pair.substringAfter('=', ""), "UTF-8")
        }
    } catch (_: IllegalArgumentException) {
        return null
    }
    val repository = fields["repo"]?.takeIf(repositoryName::matches) ?: return null
    val branch = fields["branch"]
    if (branch != null && !branch.isBranch()) return null
    val prompt = fields["prompt"]
    if (prompt != null && prompt.length > 4000) return null
    return CreateLink(repository, branch, prompt?.takeIf { it.isNotBlank() })
}

private fun String.isBranch(): Boolean =
    length in 1..255 && this != "@" && first() !in "-/." && last() !in "/." &&
        !startsWith("refs/") && ".." !in this && "//" !in this && "@{" !in this && "/." !in this &&
        ".lock/" !in this && !endsWith(".lock") &&
        none { it.isWhitespace() || it.isISOControl() || it in "~^:?*[\\\uFEFF" }
