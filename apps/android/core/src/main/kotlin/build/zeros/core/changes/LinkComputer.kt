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
        val asked = repository()?.let { JsonObject(fields + ("repository" to JsonPrimitive(it))) } ?: fields
        try {
            request(name, asked, PATIENCE)
        } catch (failure: CloudFailure) {
            // The link can't use an answer only when it is longer than a phone should take at once.
            val isTooLarge = failure.reason == CloudFailure.Reason.Unreadable
            throw if (isTooLarge) CloudFailure(CloudFailure.Reason.Refused, code = TOO_LARGE) else failure
        }
    }

/** The repository that the changes are about, as `owner/name`. Null where the workspace has no other one. */
internal val Workspace.mainRepository: String?
    get() {
        val all = repositories?.takeIf { it.size > 1 } ?: return null
        return (all.find { it.repository.equals(repository, ignoreCase = true) } ?: all.first()).repository
    }
