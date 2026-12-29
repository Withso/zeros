package build.zeros.android.session.above

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.session.workspace.pictureWithDialogs
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RecordedAnswerTest : AboveFlow() {
    private fun save(name: String) = Screenshots.save(compose.pictureWithDialogs(), "session-$name")

    private fun command(
        state: String,
        name: String,
    ) = SampleMessage(
        state,
        "tool",
        permission = buildJsonObject { put("state", state) }.takeUnless { state == "failed" },
        result =
            buildJsonObject {
                put("reason", "answered")
                put("replyId", "other-$state")
            },
    ) { at ->
        buildJsonObject {
            put("id", state)
            put("kind", "tool")
            put("toolKind", "execute")
            put("toolCallId", "call-$state")
            put("title", "Running $name")
            put("createdAt", at)
            put("updatedAt", at + 1000)
            putJsonObject("rawInput") { put("command", name) }
            put("status", if (state == "allowed") "completed" else "failed")
            if (state == "failed") {
                putJsonObject("rawOutput") {
                    put("output", "User denied this tool call.")
                    put("exitCode", 1)
                }
            } else {
                put("rawOutput", if (state == "allowed") "Done" else "Denied")
            }
        }
    }

    private fun steps() {
        val group =
            SemanticsMatcher("Open the steps") {
                it.config.getOrNull(SemanticsActions.OnClick)?.label == "Open the steps"
            }
        waitFor(group)
        val groups = compose.onAllNodes(group)
        groups[groups.fetchSemanticsNodes().lastIndex].performClick()
        compose.onNodeWithText("Allowed").assertIsDisplayed()
        compose.onNodeWithText("Asked to run pnpm agent:merge").assertIsDisplayed()
        compose.onNodeWithText("Denied").assertIsDisplayed()
    }

    @Test
    fun permissionStaysAfterOutputAndReload() {
        app.cloud.say(
            chat,
            SampleMessages.person("Check and merge"),
            command("allowed", "pnpm agent:merge"),
            command("denied", "git push"),
            command("failed", "pnpm test"),
        )
        open()
        steps()
        save("036-permission")
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        steps()
    }

    private fun question(reason: String) =
        SampleMessage(
            reason,
            "tool",
            result =
                buildJsonObject {
                    put("reason", reason)
                    if (reason == "answered") put("replyId", "other-phone")
                },
        ) { at ->
            buildJsonObject {
                put("id", reason)
                put("kind", "tool")
                put("toolKind", "question")
                put("toolCallId", "call-$reason")
                put("title", "User input")
                put("createdAt", at)
                put("status", "completed")
                val prompt =
                    if (reason ==
                        "answered"
                    ) {
                        "Which loader should a working row show?"
                    } else {
                        "What about motion?"
                    }
                putJsonObject("rawInput") {
                    putJsonArray("questions") {
                        add(
                            buildJsonObject {
                                put("prompt", prompt)
                                put("question", prompt)
                            },
                        )
                    }
                }
                putJsonObject("rawOutput") {
                    putJsonObject("zerosQuestion") {
                        put("outcome", if (reason == "answered") "answered" else "skipped")
                        if (reason == "answered") {
                            putJsonArray("answers") {
                                add(
                                    buildJsonObject {
                                        put("prompt", prompt)
                                        put("value", "Run stream")
                                    },
                                )
                            }
                        }
                    }
                }
            }
        }

    @Test
    fun winningAnswerAndTimeoutFromHistory() {
        app.cloud.say(chat, SampleMessages.person("Check the loader"), question("answered"), question("expired"))
        open()
        waitFor(hasText("Run stream"))
        compose.onNodeWithText("Not answered in time").assertIsDisplayed()
        compose.onNodeWithText("Submit").assertDoesNotExist()
        save("067-history")
    }
}
