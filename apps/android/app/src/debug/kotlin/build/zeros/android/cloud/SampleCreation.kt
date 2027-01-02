package build.zeros.android.cloud

import build.zeros.core.WorkspaceState
import build.zeros.core.auth.AccountKey
import build.zeros.core.create.CreateDelivery
import build.zeros.core.create.CreateDraft
import build.zeros.core.create.SavedCreates
import build.zeros.core.create.SavedCreation
import build.zeros.core.create.WorkspaceCreates
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import java.time.Instant
import java.util.UUID

internal class SampleCreates : SavedCreates {
    var transfer: suspend (AccountKey, CreateDelivery) -> Boolean = { _, _ -> false }
    var beforeWrite: suspend () -> Unit = {}
    var writes = 0
        private set
    private val rows = mutableMapOf<AccountKey, Map<String, SavedCreation>>()

    fun clear() = rows.clear()

    override suspend fun creations(account: AccountKey): Map<String, SavedCreation> =
        synchronized(rows) {
            rows[account].orEmpty()
        }

    override suspend fun saveCreation(
        account: AccountKey,
        organizationId: String,
        previous: String?,
        next: SavedCreation,
        delivery: CreateDelivery?,
    ): Boolean {
        beforeWrite()
        if (delivery != null) {
            if (creations(account)[organizationId.lowercase()]?.revision != previous) return false
            if (!transfer(account, delivery)) return false
        }
        return synchronized(rows) {
            val data = rows[account].orEmpty()
            val id = organizationId.lowercase()
            if (data[id]?.revision != previous) return@synchronized false
            rows[account] = data + (id to next)
            writes++
            true
        }
    }
}

internal class SampleProject(
    val name: String,
    var repos: List<String> = listOf("sample/${name.lowercase()}"),
    val personal: Boolean = false,
    var readyCopy: String = "ready",
    var defaultBranch: String = "main",
) {
    val id = UUID.randomUUID().toString()
}

internal class SampleCreation {
    var ears: build.zeros.composer.voice.Ears? = null
    var windows: androidx.activity.result.ActivityResultRegistryOwner? = null
    var projects = listOf(SampleProject("Library"))
    var denied: String? = null

    /** GitHub’s number with each repository of a project. */
    var hasNumbers = true
    var branches = listOf("main", "next", "release")
    var pulls = listOf("Update search")
    var fork: String? = null
    var submit: (suspend (WorkspaceCreates, CreateDraft, Boolean) -> String?)? = null

    fun install(cloud: SampleCloud) {
        cloud.creation = this
        val routes = cloud.routes
        routes[PROJECTS] = { request ->
            buildJsonObject {
                putJsonArray("projects") {
                    for (project in projects) {
                        addJsonObject {
                            put("id", project.id)
                            put("name", project.name)
                            put("organizationId", request.ids.first())
                            put("level", if (project.personal) "personal" else "organization")
                            put("readyCopy", project.readyCopy)
                            putJsonArray("repositories") {
                                project.repos.forEach { repo ->
                                    addJsonObject {
                                        put("repository", repo)
                                        if (hasNumbers) put("repositoryId", "${repo.hashCode().toUInt()}")
                                        put("defaultBranch", project.defaultBranch)
                                    }
                                }
                            }
                        }
                    }
                }
                putJsonObject("base") { put("state", "ready") }
            }
        }
        routes["POST $BASE/cloud-projects/{id}/warm"] = { request ->
            val project = projects.firstOrNull { it.id == request.ids.last() } ?: throw SampleRefusal(404, "not_found")
            val missing = denied
            if (missing in
                project.repos
            ) {
                throw SampleRefusal(
                    403,
                    "github_cloud_access_denied",
                    fields =
                        buildJsonObject {
                            putJsonObject("details") { put("repository", missing) }
                        },
                )
            }
            buildJsonObject { put("ok", true) }
        }
        routes["GET /v1/organizations/{id}/agent-connections"] = {
            buildJsonObject {
                putJsonArray("connections") {
                    addJsonObject {
                        put("provider", "claude")
                        put("connected", true)
                        putJsonArray("models") { add("claude-opus-5-5[1m]") }
                    }
                }
            }
        }
        for (repo in projects.flatMap { it.repos }) {
            routes["GET $BASE/github/repositories/$repo/branches"] = {
                buildJsonObject {
                    putJsonArray("branches") {
                        branches.sorted().take(100).forEach { branch ->
                            addJsonObject {
                                put("name", branch)
                                put("isDefault", branch == "main")
                            }
                        }
                    }
                }
            }
            routes["GET $BASE/github/repositories/$repo/pulls"] = {
                buildJsonObject {
                    putJsonArray("pullRequests") {
                        (pulls + listOfNotNull(fork)).take(50).forEachIndexed { index, title ->
                            addJsonObject {
                                val number = 214 - index
                                put("number", number)
                                put("title", title)
                                put("url", "https://github.com/$repo/pull/$number")
                                put("headRepository", if (title == fork) "copy/library" else repo)
                                put("headBranch", "topic-$number")
                                put("baseBranch", "main")
                                put("isDraft", index == 2)
                            }
                        }
                    }
                }
            }
        }
    }

    companion object {
        const val BASE = "/v1/cloud-v2/organizations/{id}"
        const val PROJECTS = "GET $BASE/cloud-projects"
    }
}

internal fun SampleCloud.offerNewSessions(scope: CoroutineScope) {
    val repository = running.repository
    val project = SampleProject(repository.substringAfter('/'), listOf(repository))
    SampleCreation().apply {
        projects = listOf(project)
        pulls = emptyList()
        install(this@offerNewSessions)
    }

    chats.suggestedTitle = null
    val receipts = mutableMapOf<String, Pair<JsonObject, JsonObject>>()
    routes["POST /v1/cloud-v2/workspaces"] = { request ->
        val key = request.headers["Idempotency-Key"] ?: throw SampleRefusal(400, "invalid_request")
        val body = request.body
        val previous = receipts[key]
        if (previous != null) {
            if (previous.first != body) throw SampleRefusal(409, "idempotency_conflict")
            previous.second
        } else {
            if (body.text("organizationId") != SampleAccount.ORGANIZATION || body.text("projectId") != project.id) {
                throw SampleRefusal(404, "not_found")
            }
            if (body.text("repository") != repository) throw SampleRefusal(422, "invalid_request")
            val workspace = project.newWorkspace(body, workspaces.maxOf { it.number } + 1)
            workspaces.add(0, workspace)
            make(workspace, workspace.createdAt)
            scope.launch {
                delay(git.startTime)
                if (workspace.state == WorkspaceState.Creating) wake(workspace)
            }
            val receipt = buildJsonObject { put("workspace", workspace.document()) }
            receipts[key] = body to receipt
            workspace.fields["project"] =
                buildJsonObject {
                    put("id", project.id)
                    put("name", project.name)
                }
            workspace.fields["checkoutPath"] = JsonPrimitive("/home/user/${project.name}/${project.name}")
            receipt
        }
    }
    routes["POST /v1/cloud-v2/workspaces/{id}/stop"] = { request ->
        val workspace = workspace(request)
        if (workspace.state == WorkspaceState.Creating) sleep(workspace)
        buildJsonObject { put("workspace", workspace.document()) }
    }
}

private fun SampleProject.newWorkspace(
    body: JsonObject,
    number: Int,
): SampleWorkspace {
    val workspaceId = UUID.randomUUID().toString()
    val name = body.text("name") ?: this.name
    val slug =
        name
            .lowercase()
            .replace(Regex("[^a-z0-9]+"), "-")
            .trim('-')
            .take(40)
            .ifEmpty { "workspace" }
    return SampleWorkspace(
        id = workspaceId,
        number = number,
        name = name,
        repository = repos.single(),
        branch = body.text("sourceBranch") ?: "zeros/$slug-${workspaceId.take(8)}",
        state = WorkspaceState.Creating,
        createdAt = Instant.now(),
        chats = emptyList(),
    ).apply {
        fields["projectId"] = JsonPrimitive(this@newWorkspace.id)
        fields["baseBranch"] = JsonPrimitive(body.text("baseBranch") ?: defaultBranch)
        fields["chatEdits"] = JsonPrimitive(1)
        // The server only lists individual checkouts for a workspace with several repositories.
        fields["repositories"] = JsonNull
    }
}
