package build.zeros.android.session.above

import android.app.Activity
import android.app.Instrumentation.ActivityResult
import android.content.Intent
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.runner.intent.IntentStubberRegistry
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SamplePull
import build.zeros.android.pressBack
import build.zeros.android.session.workspace.pictureWithDialogs
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class OpenPillFlowTest : AboveFlow() {
    private val words get() = field.fetchSemanticsNode().config[SemanticsProperties.InputText].text

    private fun openPill(
        query: String,
        choice: String,
    ): String {
        open()
        write("use $query")
        app.keyboard = 280.dp
        val suggestion = hasText(choice) and !hasSetTextAction()
        waitFor(suggestion)
        compose.onNode(suggestion).performClick()
        val draft = words
        field.performTouchInput { longClick(percentOffset(.18f, .5f)) }
        compose.onNodeWithText("Open").performClick()
        compose.waitForIdle()
        return draft
    }

    private fun show(
        query: String,
        choice: String,
        opened: String,
        name: String,
    ) {
        val draft = openPill(query, choice)
        waitFor(hasText(opened))
        Screenshots.save(compose.pictureWithDialogs(), "composer-062-$name")
        compose.onNodeWithText(opened).assertIsDisplayed()
        compose.pressBack()
        field.assertIsFocused()
        assertEquals(draft, words)
    }

    @Test
    fun aFolderShowsItsFiles() {
        show("@load", "loading/", "loader.tsx", "folder")
    }

    @Test
    fun aSkillShowsItsWords() {
        show("/par", "parity", "Match each phone to the desktop.", "skill")
    }

    @Test
    fun thePullRequestOfThisWorkspaceOpensHere() {
        show("#412", "#412", "run-stream into main", "pull")
    }

    @Test
    fun anotherPullRequestGoesToGitHub() {
        val route = "POST /v1/cloud-v2/workspaces/{id}/github"
        val github = app.cloud.routes.getValue(route)
        val other = SamplePull(413, workspace, "Update the gallery")
        app.cloud.routes[route] = {
            val reply = github(it)
            if (it.body["op"] != JsonPrimitive("gh.prList")) {
                reply
            } else {
                val pulls =
                    listOf(
                        other.document(),
                        app.cloud.github
                            .of(workspace)
                            .document(),
                    )
                JsonObject(reply + ("result" to JsonArray(pulls)))
            }
        }
        val pages = mutableListOf<String?>()
        IntentStubberRegistry.load {
            if (it.action != Intent.ACTION_VIEW) return@load null
            pages += it.dataString
            ActivityResult(Activity.RESULT_CANCELED, null)
        }
        try {
            val draft = openPill("#413", "#413")
            assertEquals(listOf("https://github.com/${workspace.repository}/pull/413"), pages)
            field.assertIsFocused()
            assertEquals(draft, words)
        } finally {
            IntentStubberRegistry.reset()
        }
    }

    @Test
    fun aFileReturnsToTheField() {
        show("@run-stream", "run-stream.tsx", "run-stream.tsx", "file")
    }
}
