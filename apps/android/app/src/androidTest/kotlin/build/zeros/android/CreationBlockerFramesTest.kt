package build.zeros.android

import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleCreation
import build.zeros.android.cloud.SampleRefusal
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class CreationBlockerFramesTest {
    private val stage = CreationStage()

    @get:Rule val rules = stage.rules

    private fun CreationStage.membership(
        name: String,
        value: JsonElement,
    ) {
        val account = SampleAccount.me()
        val current =
            account
                .getValue("organizations")
                .jsonArray
                .single()
                .jsonObject
        val changed = JsonObject(current + (name to value))
        cloud.routes["GET /v1/me"] = { JsonObject(account + ("organizations" to JsonArray(listOf(changed)))) }
    }

    @Test
    fun selectedAgentRemoved() =
        with(stage) {
            val route = "GET /v1/cloud-v2/workspaces/{id}/agent-options"
            val options = cloud.routes.getValue(route)
            var selected = "cursor"
            start {
                cloud.routes[route] = { request ->
                    val result = options(request)
                    val offered = result.getValue("agents").jsonArray
                    val agents = offered.filter { it.jsonObject["id"] == JsonPrimitive(selected) }
                    JsonObject(result + ("agents" to JsonArray(agents)))
                }
            }
            write()
            ready()
            button("Close").performClick()
            see(words)
            selected = "claude"
            tap(words)
            blocked("Cursor isn’t set up for Zeros.")
            screenshot("new-042")
        }

    @Test
    fun noAgentConnected() =
        with(stage) {
            cloud.workspaces.clear()
            start {
                cloud.routes["GET /v1/organizations/{id}/agent-connections"] = {
                    buildJsonObject { putJsonArray("connections") {} }
                }
            }
            write()
            blocked("No agent is set up. Add one in Zeros on your Mac.")
            screenshot("new-043")
        }

    private fun CreationStage.withoutComputer(role: String) {
        start {
            membership("role", JsonPrimitive(role))
            cloud.routes[SampleCreation.PROJECTS] = { throw SampleRefusal(404, "not_found") }
            cloud.routes["GET ${SampleCreation.BASE}/computer/repositories"] = {
                buildJsonObject { put("repositories", JsonNull) }
            }
        }
        write()
    }

    @Test
    fun adminCanBuild() =
        with(stage) {
            withoutComputer("admin")
            blocked("Build your Cloud Computer first, in Zeros on your Mac.")
            screenshot("new-044")
        }

    @Test
    fun memberNeedsAnAdmin() =
        with(stage) {
            withoutComputer("member")
            blocked("No Cloud Computer yet. Ask an admin to build it.")
            screenshot("new-045")
        }

    @Test
    fun buildingStillAllowsSend() =
        with(stage) {
            project.readyCopy = "building"
            start()
            write()
            ready()
            see("zeros is still being built. This takes a little longer.")
            screenshot("new-047")
        }

    private fun CreationStage.seatChanged(seat: String) {
        start()
        write()
        ready()
        membership("seat", JsonPrimitive(seat))
        val home = app.home
        val scope = CoroutineScope(Dispatchers.Default)
        try {
            val refresh = scope.launch { home.checkAgain() }
            app.waitUntil { refresh.isCompleted }
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun proRequired() =
        with(stage) {
            seatChanged("free")
            blocked("New workspaces need Pro.")
            screenshot("new-048")
        }

    @Test
    fun seatOnHold() =
        with(stage) {
            seatChanged("hold")
            blocked("You’re on hold in Zeros. Ask an owner to free a seat.")
            screenshot("new-049")
        }

    @Test
    fun repositoryAccessDenied() =
        with(stage) {
            setup.denied = project.repos.single()
            start()
            write()
            blocked("Your GitHub access doesn’t include zeros.")
            screenshot("new-051")
        }

    @Test
    fun connectionExpired() =
        with(stage) {
            start {
                cloud.routes["POST ${SampleCreation.BASE}/cloud-projects/{id}/warm"] = {
                    throw SampleRefusal(409, "github_authorization_expired")
                }
            }
            write()
            blocked("Your GitHub connection ended. Connect it again in Zeros on your Mac.")
            screenshot("new-052")
            app.fontScale = 2f
            screenshot("new-052-large")
        }

    @Test
    fun cloudDisabled() =
        with(stage) {
            start {
                membership(
                    "workspaceCapabilities",
                    buildJsonObject {
                        put("local", true)
                        put("cloud", false)
                    },
                )
            }
            see(cloud.running.name)
            see("Cloud workspaces are off")
            screenshot("new-053", keyboard = false)
        }

    @Test
    fun anotherOrganizationWhileWriting() =
        with(stage) {
            val account = SampleAccount.me(UUID.randomUUID().toString(), UUID.randomUUID().toString())
            val names = listOf("Zeros", "Withso", "Personal")
            val choices =
                account.getValue("organizations").jsonArray.mapIndexed { index, entry ->
                    JsonObject(entry.jsonObject + ("name" to JsonPrimitive(names[index])))
                }
            start {
                cloud.routes["GET /v1/me"] = { JsonObject(account + ("organizations" to JsonArray(choices))) }
            }
            write()
            ready()
            button("Close").performClick()
            see(words)
            button("Account and organization").performClick()
            see("Withso")
            screenshot("new-054", keyboard = false)
        }
}
