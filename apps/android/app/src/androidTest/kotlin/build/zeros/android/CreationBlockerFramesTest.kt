package build.zeros.android

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.onParent
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleCreation
import build.zeros.android.cloud.SampleProject
import build.zeros.android.cloud.SampleRefusal
import build.zeros.design.ZerosColors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
        val installed = "GET ${SampleCreation.BASE}/computer/repositories"
        start {
            membership("role", JsonPrimitive(role))
            cloud.routes[SampleCreation.PROJECTS] = { throw SampleRefusal(404, "not_found") }
            cloud.routes[installed] = {
                buildJsonObject {
                    putJsonArray("repositories") {
                        addJsonObject {
                            put("repository", cloud.running.repository)
                            put("defaultBranch", "main")
                        }
                    }
                }
            }
        }
        write()
        ready()
        button("Close").performClick()
        see(words)
        cloud.routes[installed] = { buildJsonObject { put("repositories", JsonNull) } }
        tap(words)
    }

    @Test
    fun adminCanBuild(): Unit =
        with(stage) {
            withoutComputer("admin")
            blocked("Build your Cloud Computer first, in Zeros on your Mac.")
            screenshot("new-044")
            text("zeros").assertIsDisplayed()
        }

    @Test
    fun memberNeedsAnAdmin(): Unit =
        with(stage) {
            withoutComputer("member")
            blocked("No Cloud Computer yet. Ask an admin to build it.")
            screenshot("new-045")
            text("zeros").assertIsDisplayed()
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
    fun repositoryAccessDenied(): Unit =
        with(stage) {
            setup.denied = project.repos.single()
            start()
            write()
            blocked("Your GitHub access doesn’t include zeros.")
            screenshot("new-051")
            text("zeros").assertIsDisplayed()
            tap("zeros")
            see("zeros, No access to zeros")
            text("zeros, No access to zeros").assertIsNotEnabled()
        }

    @Test
    fun aProjectWideDenialDoesNotOutliveTheProject(): Unit =
        with(stage) {
            setup.projects = listOf(SampleProject("Mobile", listOf("sample/app", "sample/api")))
            start {
                cloud.routes["POST ${SampleCreation.BASE}/cloud-projects/{id}/warm"] = {
                    throw SampleRefusal(403, "github_cloud_access_denied")
                }
            }
            write()
            val notice = "Your GitHub access doesn’t include Mobile."
            blocked(notice)
            text("Mobile").assertIsDisplayed()
            button("Close").performClick()
            see(words)
            setup.projects = listOf(project)
            tap(words)
            see("Choose project")
            text(notice).assertDoesNotExist()
            button("Send").assertIsNotEnabled()
        }

    @Test
    fun aProjectDenialUsesTheNewNameWhenRecheckingFails(): Unit =
        with(stage) {
            val warm = "POST ${SampleCreation.BASE}/cloud-projects/{id}/warm"
            setup.projects = listOf(SampleProject("Mobile", listOf("sample/app", "sample/api")))
            start { cloud.routes[warm] = { throw SampleRefusal(403, "github_cloud_access_denied") } }
            write()
            val old = "Your GitHub access doesn’t include Mobile."
            blocked(old)
            button("Close").performClick()
            see(words)
            val read = cloud.routes.getValue(SampleCreation.PROJECTS)
            cloud.routes[SampleCreation.PROJECTS] = { request ->
                val result = read(request)
                val projects = result.getValue("projects").jsonArray
                val current = projects.single().jsonObject
                val renamed = JsonObject(current + ("name" to JsonPrimitive("Tablet")))
                JsonObject(result + ("projects" to JsonArray(listOf(renamed))))
            }
            var rechecked = false
            cloud.routes[warm] = {
                rechecked = true
                throw SampleRefusal(503, "unavailable")
            }
            tap(words)
            app.waitUntil { rechecked }
            see("Tablet")
            text(old).assertDoesNotExist()
            text("Your GitHub access doesn’t include Tablet.").assertIsDisplayed()
            button("Send").assertIsNotEnabled()
        }

    private fun CreationStage.expiredConnection() {
        start {
            cloud.routes["POST ${SampleCreation.BASE}/cloud-projects/{id}/warm"] = {
                throw SampleRefusal(409, "github_authorization_expired")
            }
        }
        write()
        blocked(connectionNotice)
    }

    private val connectionNotice = "Your GitHub connection ended. Connect it again in Zeros on your Mac."

    private fun CreationStage.noticeLayout(): TextLayoutResult {
        val results = mutableListOf<TextLayoutResult>()
        text(connectionNotice).performSemanticsAction(SemanticsActions.GetTextLayoutResult) { check(it(results)) }
        return results.single().also { assertFalse(it.hasVisualOverflow) }
    }

    @Test
    fun connectionExpired(): Unit =
        with(stage) {
            expiredConnection()
            screenshot("new-052")
            noticeLayout()
            app.fontScale = 2f
            screenshot("new-052-large")
            noticeLayout()
        }

    @Test
    fun aNarrowNoticeBreaksBetweenSentences() =
        with(stage) {
            app.screenSize = DpSize(340.dp, 720.dp)
            expiredConnection()
            val layout = noticeLayout()
            assertEquals(2, layout.lineCount)
            assertEquals(connectionNotice.indexOf("Connect"), layout.getLineStart(1))
        }

    @Test
    fun aWideNoticeFitsOnOneLine() =
        with(stage) {
            app.screenSize = DpSize(680.dp, 720.dp)
            expiredConnection()
            assertEquals(1, noticeLayout().lineCount)
        }

    private fun CreationStage.switchCloudOff() =
        membership(
            "workspaceCapabilities",
            buildJsonObject {
                put("local", true)
                put("cloud", false)
            },
        )

    /** What was said stays readable, and there is nothing to write into. */
    @Test
    fun aChatWhileCloudIsDisabled() =
        with(stage) {
            start { switchCloudOff() }
            see(cloud.running.name)
            tap(cloud.running.name)
            app.waitUntil { button("More").isDisplayed() }
            see("Cloud workspaces are off")
            field().assertDoesNotExist()
            button("Add photos or files").assertDoesNotExist()
            screenshot("session-127", keyboard = false)
        }

    @Test
    fun cloudDisabled() =
        with(stage) {
            start { switchCloudOff() }
            see(cloud.running.name)
            val message = "Cloud workspaces are off"
            see(message)
            screenshot("new-053", keyboard = false)
            val label = text(message)
            val bar = label.onParent()
            bar.assertIsNotEnabled()
            bar.assertHasNoClickAction()
            label.assertHasNoClickAction()
            field().assertDoesNotExist()
            button("Add photos or files").assertDoesNotExist()
            button("Dictate").assertDoesNotExist()
            button("New session").assertDoesNotExist()
            button("Send").assertDoesNotExist()

            val pixels = bar.captureToImage().toPixelMap()
            val left = bar.fetchSemanticsNode().boundsInRoot.left
            val split = (label.fetchSemanticsNode().boundsInRoot.left - left).toInt()

            fun brightest(columns: IntRange) =
                columns.maxOf { x -> (0 until pixels.height).maxOf { y -> pixels[x, y].red } }

            fun dimmed(color: Color): Float {
                val faded = color.copy(alpha = .55f)
                return faded.compositeOver(ZerosColors.bg1).red
            }

            assertEquals(dimmed(ZerosColors.fg3), brightest(split until pixels.width), .02f)
            assertEquals(dimmed(ZerosColors.fg1), brightest(0 until split), .02f)
            assertEquals(dimmed(ZerosColors.bg2), pixels[split / 4, pixels.height / 2].red, .01f)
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
