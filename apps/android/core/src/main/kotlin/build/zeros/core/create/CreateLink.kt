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

// URLSearchParams treats a percent without two hex digits as a literal percent.
private val literalPercent = Regex("%(?![0-9a-fA-F]{2})")

private fun String.decoded(): String = URLDecoder.decode(literalPercent.replace(this, "%25"), "UTF-8")

private fun Int.isForbiddenControl(): Boolean = Character.isISOControl(this) && this != '\n'.code && this != '\t'.code

private fun String.hasForbiddenText(raw: String): Boolean =
    raw.any { it.code.isForbiddenControl() } ||
        codePoints().anyMatch {
            it.isForbiddenControl() || it in 0x202A..0x202E || it in 0x2066..0x2069 ||
                it == 0x200E || it == 0x200F || it == 0x061C || it in 0xE0000..0xE007F
        }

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
    // URL cleanup can erase controls from a value but never changes the pair separators.
    val rawPairs = address.substringBefore('#').substringAfter('?', "").splitToSequence('&')
    val pairs = target.substringAfter('?', "").splitToSequence('&')
    for ((pair, raw) in pairs.zip(rawPairs)) {
        if (pair.isEmpty()) continue
        val key = pair.substringBefore('=').decoded()
        if (key !in parameters || key in fields) return null
        val value = pair.substringAfter('=', "").decoded()
        if (key != "repo" && value.hasForbiddenText(raw.substringAfter('=', ""))) return null
        fields[key] = value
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
