package build.zeros.core.composer

import build.zeros.core.WireJson
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ConnectedToolTest {
    @Test
    fun `the tools of the group for them win and their keys are cleaned`() {
        val answer =
            toolsAnswer(
                WireJson.parseToJsonElement(
                    """
                    {"state":"partial","entries":[{"name":"old","status":"connected"}],"groups":[
                      {"kind":"plugins","state":"ready","entries":[{"name":"plugin","status":"enabled"}]},
                      {"kind":"mcp","state":"ready","entries":[
                        {"id":"1","name":"Linear_${"0a".repeat(16)}","status":"connected","toolCount":12},
                        {"name":"zeros_workspace","status":"connected","toolCount":3},
                        {"name":"figma","label":"Figma · Team","status":"needs-auth"},
                        {"name":"","status":"connected"},
                        {"status":"connected"},
                        {"name":"later","status":"a new one","toolCount":-1}
                      ]}
                    ]}
                    """,
                ),
            )

        assertTrue(answer.isComplete)
        assertEquals(
            listOf(
                ConnectedTool("1", "Linear", ConnectedTool.State.Connected, 12),
                ConnectedTool("figma", "Figma · Team", ConnectedTool.State.SignIn),
                ConnectedTool("later", "later", ConnectedTool.State.Unknown),
            ),
            answer.tools,
        )
    }

    @Test
    fun `every status has its state`() {
        val states =
            listOf(
                "connected" to ConnectedTool.State.Connected,
                "available" to ConnectedTool.State.Connected,
                "connecting" to ConnectedTool.State.Connecting,
                "deferred" to ConnectedTool.State.StartsLater,
                "error" to ConnectedTool.State.Failed,
                "unavailable" to ConnectedTool.State.Failed,
                "unverified" to ConnectedTool.State.NotVerified,
                "disabled" to ConnectedTool.State.Off,
                "excluded" to ConnectedTool.State.OffForRepository,
            )

        states.forEach { (status, state) ->
            val answer = """{"state":"ready","entries":[{"name":"one","status":"$status"}]}"""
            assertEquals(state, toolsAnswer(WireJson.parseToJsonElement(answer)).tools.single().state)
        }
        assertNull(toolsAnswer(WireJson.parseToJsonElement("{}")).tools.firstOrNull())
    }
}
