package build.zeros.android.session.above

import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.session.workspace.pictureWithDialogs
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class HashFlowTest : AboveFlow() {
    @Test
    fun aTitleOnAnotherBranchSendsOnlyItsNumber() {
        val route = "GET /v1/cloud-v2/organizations/{id}/github/repositories/${workspace.repository}/pulls"
        app.cloud.routes[route] = {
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
