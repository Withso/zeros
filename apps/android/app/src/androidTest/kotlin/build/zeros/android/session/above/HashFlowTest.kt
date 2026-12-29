package build.zeros.android.session.above

import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SamplePull
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.android.session.workspace.pictureWithDialogs
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class HashFlowTest : AboveFlow() {
    private val repositoryRoute
        get() = "GET /v1/cloud-v2/organizations/{id}/github/repositories/${workspace.repository}/pulls"

    @Test
    fun aSlowRepositoryCannotHideTheBranch() {
        val gate = CompletableDeferred<Unit>()
        val reply = app.cloud.routes.getValue(repositoryRoute)
        app.cloud.routes[repositoryRoute] = {
            gate.await()
            reply(it)
        }
        open()
        write("#412")
        compose.onNode(hasText("#412") and !hasSetTextAction()).assertExists()
        compose.mainClock.advanceTimeBy(11_000)
        compose.onNode(hasText("#412") and !hasSetTextAction()).assertExists()
        gate.complete(Unit)
    }

    @Test
    fun anIncompleteSearchDoesNotSayThereAreNoMatches() {
        app.cloud.routes[repositoryRoute] = { throw SampleRefusal(503, "busy") }
        open()
        write("#loader")
        compose.onNodeWithText("Couldn’t load pull requests").assertExists()
    }

    @Test
    fun branchRowsStayAboveRepositoryMatches() {
        val ready = CompletableDeferred<Unit>()
        app.cloud.routes[repositoryRoute] = {
            ready.await()
            buildJsonObject {
                putJsonArray("pullRequests") {
                    for (number in listOf(1598, 1571, 1540)) {
                        addJsonObject {
                            put("number", number)
                            put("title", "Working rows $number")
                            put("url", "https://github.com/${workspace.repository}/pull/$number")
                            put("isDraft", false)
                        }
                    }
                }
            }
        }
        open()
        write("#")
        waitFor(hasText("#412"))
        ready.complete(Unit)
        waitFor(hasText("#1598"))
        val branch = compose.onNodeWithText("#412")
        val open = compose.onNodeWithText("#1598")
        assertTrue(branch.fetchSemanticsNode().boundsInRoot.top < open.fetchSemanticsNode().boundsInRoot.top)
        branch.assertIsSelected()
        field.performTextInput("15")
        waitFor(hasText("#1540"))
        open.assertIsSelected()
    }

    @Test
    fun theNewestMatchingNumberStandsNearestTheField() {
        val route = "POST /v1/cloud-v2/workspaces/{id}/github"
        val normal = app.cloud.routes.getValue(route)
        app.cloud.routes[route] = { request ->
            val reply = normal(request)
            if (request.body.text("op") == "gh.prList") {
                val pulls =
                    listOf(
                        SamplePull(1598, workspace, "Loader for working rows"),
                        SamplePull(1571, workspace, "Bottom bar on tablets").apply { merge() },
                        SamplePull(1540, workspace, "Icons in the menu").apply { merge() },
                    )
                buildJsonObject {
                    put("authority", reply.getValue("authority"))
                    put("result", JsonArray(pulls.map { it.document() }))
                }
            } else {
                reply
            }
        }
        open()
        write("do it as in #15")
        app.keyboard = 281.dp
        waitFor(hasText("#1540"))
        val best = compose.onNodeWithText("#1598").assertIsSelected()
        val middle =
            compose
                .onNodeWithText("#1571")
                .fetchSemanticsNode()
                .boundsInRoot.top
        assertTrue(
            middle >
                compose
                    .onNodeWithText("#1540")
                    .fetchSemanticsNode()
                    .boundsInRoot.top,
        )
        assertTrue(middle < best.fetchSemanticsNode().boundsInRoot.top)
        Screenshots.save(compose.pictureWithDialogs(), "composer-059-number")
    }

    @Test
    fun aTitleOnAnotherBranchSendsOnlyItsNumber() {
        app.cloud.routes[repositoryRoute] = {
            buildJsonObject {
                putJsonArray("pullRequests") {
                    addJsonObject {
                        put("number", 1598)
                        put("title", "Loader for working rows")
                        put("url", "https://github.com/${workspace.repository}/pull/1598")
                        put("isDraft", false)
                        put("headBranch", "loader")
                        put("baseBranch", "main")
                        put("headRepository", workspace.repository)
                    }
                }
            }
        }
        open()
        write("do it as in #loader")
        app.keyboard = 281.dp
        waitFor(hasText("#1598"))
        Screenshots.save(compose.pictureWithDialogs(), "composer-059-pulls")
        compose.onNodeWithText("#1598").performClick()
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("do it as in #1598", prompts.single().text)
    }

    @Test
    fun missingGitHubConnectionExplainsWhereToConnect() {
        app.cloud.github.isConnected = false
        open()
        write("#")
        waitFor(hasText("Connect GitHub again in Zeros on your Mac"))
    }
}
