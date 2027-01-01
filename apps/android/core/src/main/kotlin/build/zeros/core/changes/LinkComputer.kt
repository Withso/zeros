package build.zeros.core.changes

import build.zeros.core.CloudFailure
import build.zeros.core.Workspace
import build.zeros.core.link.WorkspaceLink
import build.zeros.core.link.request
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/** In the words of the workspace: only a part of this can be read. */
internal const val TOO_LARGE = "GIT_OUTPUT_TOO_LARGE"

/** As long as Git itself may take on the computer, and the way there and back. */
private val PATIENCE: Duration = 35.seconds

/** The computer at the other end of this link. [repository] is the one to ask about, where it has several. */
internal fun WorkspaceLink.computer(repository: () -> String?): WorkspaceComputer =
    WorkspaceComputer { name, fields ->
        val asked = fields.inRepository(repository())
        try {
            request(name, asked, PATIENCE)
        } catch (failure: CloudFailure) {
            // The link can't use an answer only when it is longer than a phone should take at once.
            val isTooLarge = failure.reason == CloudFailure.Reason.Unreadable
            throw if (isTooLarge) CloudFailure(CloudFailure.Reason.Refused, code = TOO_LARGE) else failure
        }
    }

internal fun JsonObject.inRepository(name: String?): JsonObject =
    if (name == null) this else JsonObject(this + ("repository" to JsonPrimitive(name)))

/** The repository that the changes are about, as `owner/name`. Null where the workspace has no other one. */
internal val Workspace.mainRepository: String?
    get() {
        val all = repositories?.takeIf { it.size > 1 } ?: return null
        return (all.find { it.repository.equals(repository, ignoreCase = true) } ?: all.first()).repository
    }

/** The report follows checkout. The original branches are fallbacks for a workspace without a report. */
public data class Checkout(
    val repository: String,
    val path: String?,
    val branch: String,
    val baseBranch: String,
)

public val Workspace.checkout: Checkout
    get() {
        val main = repositories?.find { it.repository.equals(repository, ignoreCase = true) }
        val report = mainPullRequest
        return Checkout(
            main?.repository ?: repository,
            main?.checkoutPath ?: checkoutPath,
            report?.branch ?: main?.branch ?: branch,
            report?.baseBranch ?: main?.baseBranch ?: baseBranch,
        )
    }

/** A missing checkout cannot be replaced by another repository in the project. */
public fun Workspace.checkoutFor(name: String): Checkout? {
    val all = repositories.orEmpty()
    if (all.isEmpty()) return checkout.takeIf { repository.equals(name, true) }
    val one = all.find { it.repository.equals(name, true) } ?: return null
    return copy(repository = one.repository, checkoutPath = one.checkoutPath, github = one.github).checkout
}
