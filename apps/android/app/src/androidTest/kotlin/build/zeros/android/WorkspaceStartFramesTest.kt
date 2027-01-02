package build.zeros.android

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.cloud.SampleChat
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.SampleWorkspace
import build.zeros.core.WorkspaceState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.IOException
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class WorkspaceStartFramesTest {
    private val stage = CreationStage()

    @get:Rule val rules = stage.rules

    @Test
    fun pendingMessageAndFollowUp() =
        with(stage) {
            start()
            write()
            begin()
            at(4, "Creating the workspace… 0:04")
            text(words).assertIsDisplayed()
            screenshot("new-029", keyboard = false)
            field().performTextInput("and take the words from the Mac")
            at(21, "Creating the workspace… 0:21")
            screenshot("new-030")
            app.closeKeyboard()
            button("Back").performClick()
            see("Setting up…")
            screenshot("new-033", keyboard = false)
        }

    @Test
    fun takingLonger() =
        with(stage) {
            start()
            write()
            begin()
            at(108, "It takes longer than usual… 1:48")
            screenshot("new-032", keyboard = false)
        }

    @Test
    fun createWithoutSending() =
        with(stage) {
            start()
            write()
            hold()
            screenshot("new-009")
            tap("Create without sending")
            see("New workspace")
            at(6, "0:06")
            field().assertTextContains(words)
            app.keyboard = 281.dp
            val pill = text("Creating the workspace").getUnclippedBoundsInRoot()
            val edge = field().getUnclippedBoundsInRoot().top - 13.dp
            assertEquals(28f, (edge - (pill.top + pill.bottom) / 2).value, .6f)
            screenshot("new-035")
            app.fontScale = 2f
            screenshot("new-035-large")
        }

    @Test
    fun offlineThenCancelled() =
        with(stage) {
            start()
            write()
            ready()
            compose.runOnIdle { cloud.isOnline = false }
            begin()
            see("Waiting for connection")
            screenshot("new-038", keyboard = false)
            button("More").performClick()
            tap("Stop")
            see("Create again")
            screenshot("new-036", keyboard = false)
            val end = text("Create again").getUnclippedBoundsInRoot().right
            assertEquals(10f, (card().right - end).value, .6f)
        }

    @Test
    fun cancelledWithoutAMessage() =
        with(stage) {
            start()
            write()
            hold()
            compose.runOnIdle { cloud.isOnline = false }
            tap("Create without sending")
            see("Waiting for connection")
            screenshot("new-038-low", keyboard = false)
            button("More").performClick()
            tap("Stop")
            see("Create again")
            screenshot("new-036-low", keyboard = false)
            assertEquals(48f, card().height.value, .6f)
        }

    /** What its edge surrounds. */
    private fun CreationStage.card() =
        compose
            .onAllNodes(
                SemanticsMatcher.expectValue(SemanticsProperties.IsTraversalGroup, true) and
                    hasAnyDescendant(hasText("Create again")),
            ).onLast()
            .getUnclippedBoundsInRoot()

    @Test
    fun noReceipt() =
        with(stage) {
            start { cloud.routes[create] = { throw IOException() } }
            write()
            begin()
            compose.mainClock.advanceTimeBy(15_000)
            see("Check again")
            screenshot("new-039", keyboard = false)
        }

    @Test
    fun preparationInProgress() =
        with(stage) {
            start { cloud.routes[create] = { throw SampleRefusal(409, "cloud_computer_preparing") } }
            write()
            begin()
            at(48, "Preparing the Cloud Computer… 0:48")
            screenshot("new-046", keyboard = false)
        }

    @Test
    fun refusedInTheChat() =
        with(stage) {
            start { cloud.routes[create] = { throw SampleRefusal(409, "cloud_computer_preparation_failed") } }
            write()
            begin()
            see("Try again")
            text(words).assertIsDisplayed()
            screenshot("new-041", keyboard = false)
        }

    @Test
    fun refusedAfterLeaving() =
        with(stage) {
            val reply = CompletableDeferred<Unit>()
            start {
                cloud.routes[create] = {
                    reply.await()
                    throw SampleRefusal(409, "cloud_computer_preparation_failed")
                }
            }
            write()
            begin()
            button("Back").performClick()
            see("Setting up…")
            reply.complete(Unit)
            see(words)
            tap(words)
            see("The workspace couldn’t be made.")
            field().assertTextContains(words)
            screenshot("new-040")
        }

    private fun CreationStage.runningChat(skipped: Int = 0): SampleChat {
        val workspace =
            SampleWorkspace(
                UUID.randomUUID().toString(),
                73,
                "One-line empty state",
                cloud.running.repository,
                "empty-state",
                WorkspaceState.Creating,
                startedAt,
                emptyList(),
            ).apply { repositories = mapOf(repository to "revision") }
        start {
            cloud.routes[create] = {
                cloud.workspaces += workspace
                buildJsonObject {
                    put("workspace", workspace.document())
                    if (skipped > 0) {
                        put(
                            "submoduleNotice",
                            "Some submodules weren't fetched: docs (not fetched), tests (not fetched).",
                        )
                        put("unreadableSubmoduleCount", skipped)
                    }
                }
            }
        }
        write()
        begin()
        app.waitUntil { workspace in cloud.workspaces }
        compose.runOnIdle { workspace.state = WorkspaceState.Running }
        see("One-line empty state")
        app.waitUntil { button("Stop the agent").isDisplayed() && text(words).isDisplayed() }
        assertEquals(1, cloud.prompts.sent.size)
        val chat =
            cloud.prompts.sent
                .single()
                .chat
        cloud.say(
            chat,
            SampleMessages.reading("/workspace/Home.kt"),
            SampleMessages.reading("/workspace/Search.kt"),
            SampleMessages.reading("/workspace/Chat.kt"),
            at = chat.updatedAt.plusMillis(1),
        )
        return chat
    }

    @Test
    fun openingPromptAndAnotherStartOnHome() =
        with(stage) {
            val chat = runningChat()
            val reply =
                "Home, Search and the chat each have their own empty state. I’ll look at the words on the Mac first."
            cloud.say(
                chat,
                SampleMessages.agent(reply),
                SampleMessages.reading("/workspace/EmptyState.kt", isDone = false),
                at = chat.updatedAt.plusMillis(1),
            )
            app.waitUntil { compose.onNodeWithText("Reading EmptyState.kt", substring = true).isDisplayed() }
            button("Stop the agent").assertIsDisplayed()
            screenshot("new-031", keyboard = false)
            app.closeKeyboard()
            compose.pressBack()
            see("One-line empty state")
            cloud.routes[create] = { awaitCancellation() }
            write("Check the new wording")
            begin()
            button("Back").performClick()
            see("Setting up…")
            see("One-line empty state")
            screenshot("new-034", keyboard = false)
        }

    @Test
    fun submoduleNoticeUnderThePrompt() =
        with(stage) {
            runningChat(skipped = 2)
            see("Skipped 2 submodules it can’t read")
            screenshot("new-037", keyboard = false)
            app.fontScale = 2f
            screenshot("new-037-large", keyboard = false)
        }
}
