package build.zeros.core.turns

import kotlin.test.Test
import kotlin.test.assertEquals

class TenseTest {
    private fun assertSaid(
        text: String,
        done: String,
        running: String,
    ) {
        assertEquals(done, inTense(text, isRunning = false))
        assertEquals(running, inTense(text, isRunning = true))
    }

    @Test
    fun `a usual first verb gets its form`() {
        assertSaid("Run the iOS tests", "Ran the iOS tests", "Running the iOS tests")
        assertSaid("Check the lint rules", "Checked the lint rules", "Checking the lint rules")
        assertSaid("Create a branch", "Created a branch", "Creating a branch")
        assertSaid("Verify the build", "Verified the build", "Verifying the build")
        assertSaid("Stop the server", "Stopped the server", "Stopping the server")
        assertSaid("Find unused code", "Found unused code", "Finding unused code")
        assertSaid("Display the log", "Displayed the log", "Displaying the log")
        assertSaid("Free the port", "Free the port", "Free the port")
        assertSaid("Commit the change", "Committed the change", "Committing the change")
    }

    @Test
    fun `a verb that already has a form changes to the right one`() {
        assertSaid("Running the iOS tests", "Ran the iOS tests", "Running the iOS tests")
        assertSaid("Opened the file", "Opened the file", "Opening the file")
    }

    @Test
    fun `the first letter is always large`() {
        assertSaid("list files", "Listed files", "Listing files")
    }

    @Test
    fun `a second verb follows the first`() {
        assertSaid("Build and test the app", "Built and tested the app", "Building and testing the app")
        assertSaid("Stage, commit and push", "Staged, committed and pushed", "Staging, committing and pushing")
        assertSaid(
            "Check git status and show recent commits",
            "Checked git status and showed recent commits",
            "Checking git status and showing recent commits",
        )
    }

    @Test
    fun `a thing that sounds like a verb stays`() {
        assertSaid("Check build and test output", "Checked build and test output", "Checking build and test output")
        assertSaid("Run typecheck and lint", "Ran typecheck and lint", "Running typecheck and lint")
    }

    @Test
    fun `anything else stays as it is`() {
        for (text in listOf(
            "",
            "Quick look at the logs",
            "run_tests now",
            "Build.gradle changes",
            "Überprüfe alles",
            "🙂",
        )) {
            assertSaid(text, text, text)
        }
    }
}
