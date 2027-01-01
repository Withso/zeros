package build.zeros.core.pulls

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * What this person wants an agent to know for its jobs in one repository, as they wrote it in the settings of the Mac.
 * It is asked for with the first job and then kept, so each opening of a workspace makes its own.
 *
 * Without an answer there are no instructions: they only add to a job, which is complete without them.
 */
public class RepositoryInstructions(
    private val organizationId: String,
    /** `owner/name`. */
    private val repository: String,
    private val client: CloudClient,
) {
    private val reading = Mutex()
    private var known: RepositoryPrompts? = null

    public fun forRepository(name: String): RepositoryInstructions =
        if (name.equals(repository, true)) this else RepositoryInstructions(organizationId, name, client)

    public suspend fun createPullRequest(): String? = prompts()?.createPullRequest.written

    public suspend fun resolveConflicts(): String? = prompts()?.resolveConflicts.written

    public suspend fun fixErrors(): String? = prompts()?.fixErrors.written

    /** Whoever comes while it is read waits for the same answer. After a failure the next job asks again. */
    private suspend fun prompts(): RepositoryPrompts? =
        reading.withLock {
            known ?: try {
                client
                    .get(
                        organizationId,
                        "repository-behavior?repository=${client.encoded(repository)}",
                        RepositoryBehavior.serializer(),
                    ).let { it.prompts ?: RepositoryPrompts() }
                    .also { known = it }
            } catch (_: CloudFailure) {
                null
            }
        }

    private val String?.written: String? get() = this?.trim()?.ifEmpty { null }
}

/** `GET /v1/cloud-v2/organizations/{id}/repository-behavior`. */
@Serializable
private class RepositoryBehavior(
    /** Left out as long as none is written. */
    val prompts: RepositoryPrompts?,
)

@Serializable
private class RepositoryPrompts(
    @SerialName("create_pr")
    val createPullRequest: String? = null,
    @SerialName("resolve_merge_conflicts")
    val resolveConflicts: String? = null,
    @SerialName("fix_errors")
    val fixErrors: String? = null,
)
