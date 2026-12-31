package build.zeros.android.cloud

import build.zeros.core.auth.AccountKey
import build.zeros.core.create.CreateDelivery
import build.zeros.core.create.CreateDraft
import build.zeros.core.create.SavedCreates
import build.zeros.core.create.SavedCreation
import build.zeros.core.create.WorkspaceCreates
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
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
