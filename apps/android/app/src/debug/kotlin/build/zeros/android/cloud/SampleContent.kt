package build.zeros.android.cloud

import build.zeros.android.cloud.SampleMessages.agent
import build.zeros.android.cloud.SampleMessages.editing
import build.zeros.android.cloud.SampleMessages.person
import build.zeros.android.cloud.SampleMessages.reading
import build.zeros.android.cloud.SampleMessages.running
import build.zeros.android.cloud.SampleMessages.thought
import build.zeros.core.WorkspaceState
import java.time.Duration
import java.time.Instant

/** The workspaces and sessions of the design's frames, which were all used shortly before [now]. */
internal class SampleContent(
    private val now: Instant,
) {
    /** Runs. Its first session is the one that nearly every frame shows. */
    val running =
        SampleWorkspace(
            id = "44444444-4444-4444-8444-444444444401",
            number = 41,
            name = "iOS native redesign",
            repository = "withso/zeros",
            branch = "run-stream",
            state = WorkspaceState.Running,
            createdAt = ago(days = 9),
            pullRequest = 412,
            files =
                mapOf(
                    RULES to RULES_TEXT,
                    "desktop/src/renderer/shared/ui/run-stream.tsx" to "export const beat = 95",
                ),
            chats =
                listOf(
                    chat(1, "Working rows", ago(minutes = 20), redesign()),
                    chat(2, "Snapshots on both phones", ago(minutes = 40), code()),
                    chat(3, "Easing on the desktop", ago(hours = 2), easing()),
                    chat(4, "Release note", ago(days = 1), note()),
                ),
        )

    /** Its machine is stopped. */
    val asleep =
        SampleWorkspace(
            id = "44444444-4444-4444-8444-444444444402",
            number = 38,
            name = "Docs cleanup",
            repository = "withso/0colors",
            branch = "docs-cleanup",
            state = WorkspaceState.Stopped,
            createdAt = ago(days = 12),
            chats = listOf(chat(5, "Docs cleanup", ago(days = 3), docs())),
        )

    /** Runs, and belongs to a colleague. */
    val viewOnly =
        SampleWorkspace(
            id = "44444444-4444-4444-8444-444444444403",
            number = 40,
            name = "Onboarding copy",
            repository = "withso/zeros",
            branch = "onboarding-copy",
            state = WorkspaceState.Running,
            createdAt = ago(days = 7),
            isViewOnly = true,
            chats = listOf(chat(6, "Onboarding copy", ago(hours = 5), onboarding())),
        )

    private fun ago(
        days: Long = 0,
        hours: Long = 0,
        minutes: Long = 0,
    ): Instant = now - Duration.ofDays(days).plusHours(hours).plusMinutes(minutes)

    private fun chat(
        number: Int,
        title: String,
        startedAt: Instant,
        messages: List<SampleMessage>,
    ) = SampleChat("55555555-5555-4555-8555-55555555550$number", title, startedAt, messages)

    /** Questions, two groups of tools and answers. */
    fun redesign() = firstTurn() + secondTurn()

    fun firstTurn() =
        listOf(
            person("how does the run stream loader work on iOS?"),
            reading(GLYPH),
            reading(LEAD),
            reading("/workspace/ios/Tests/PuzzleVectorTests.swift"),
            reading("/workspace/desktop/src/renderer/shared/ui/run-stream.tsx"),
            agent(
                """
                It is already in the app. `PuzzleGlyph` draws it with the same pattern and the same timing as the Mac:

                - **Beat:** a new row starts every 95 ms
                - **Slide:** each row moves one tile in 140 ms
                - **Cycle:** 1,520 ms for a full pass
                """.trimIndent(),
            ),
        )

    private fun secondTurn() =
        listOf(
            person("use it for the working rows, and match the desktop easing"),
            thought("The desktop moves its tiles with cubic-bezier(0.55, 0, 0.25, 1). The app still has ease-in-out."),
            editing(
                LEAD,
                line = 56,
                " case .agent:",
                " PuzzleGlyph(",
                "   seed: seed, working: on,",
                "-  style: waiting ? .stream : .agent,",
                "+  style: on ? .stream : .agent,",
                "+  easing: .desktop,",
                "   size: metrics.glyph)",
            ),
            editing(
                GLYPH,
                line = 118,
                " let beat = 95.0",
                " let slide = 140.0",
                "-let curve = Curve.easeInOut",
                "+let curve = Curve(0.55, 0, 0.25, 1)",
                " let round = 1520.0",
            ),
            running(
                command = "cd ios && pnpm test:ios --sizes compact,regular",
                description = "Run the iOS tests",
                output = "✓ ZerosCoreTests    39 passed\n✓ PuzzleVectorTests 12 passed\n",
            ),
            agent("Done. Working rows now use the run stream, with the easing of the Mac. All 51 tests pass."),
        )

    /** A block of code and a table. */
    private fun code() =
        listOf(
            person("how do I use it, and how is the last CI run?"),
            agent(
                """
                Give it a seed and a style:

                ```swift
                PuzzleGlyph(
                  seed: id,
                  working: true,
                  style: .stream
                )
                ```

                The last run on `main`:

                | Check | Status | Time | Runner |
                | --- | --- | --- | --- |
                | Unit tests | Passed | 1m 12s | macOS |
                | Snapshots | Passed | 3m 40s | macOS |
                | TestFlight | Waiting | – | macOS |

                Only the upload to TestFlight waits.
                """.trimIndent(),
            ),
        )

    private fun easing() =
        listOf(
            person("which easing does the loader have on the desktop?"),
            agent("`cubic-bezier(0.55, 0, 0.25, 1)`, for each tile."),
        )

    private fun note() =
        listOf(
            person("write the release note"),
            agent("Working rows now move with the run stream, as on the Mac."),
        )

    private fun docs() =
        listOf(
            person("remove the pages that nothing links to"),
            agent("Three pages had no links to them. They are gone, and the build has no broken link."),
        )

    private fun onboarding() =
        listOf(
            person("make the first page shorter"),
            agent("It is two sentences now, and the button says what happens next."),
        )

    companion object {
        /** A file that an answer can link to. */
        const val RULES = "docs/menu-rules.md"
        val RULES_TEXT =
            """
            # Rules for menus

            - A row is 44 high
            - The check stands on the right
            - No blue when something is on
            - Long names end with three dots

            ## Where they open

            Right under the button that was tapped. A choice behind the arrow takes the place of the menu.
            """.trimIndent()

        private const val GLYPH = "/workspace/ios/App/PuzzleGlyph.swift"
        private const val LEAD = "/workspace/ios/App/ActivityLead.swift"
    }
}
