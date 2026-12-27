package build.zeros.core.turns

import build.zeros.core.turns.SavedRows.json
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** The rules are those of `tool-command.ts` on the Mac. */
class ShellCommandTest {
    private fun shown(command: String) = json("""{"command":${JsonPrimitive(command)}}""").command()

    @Test
    fun `the shell around a command is taken off`() {
        assertEquals("pnpm test", shown("bash -lc 'pnpm test'"))
        assertEquals("pnpm test && echo \"ok\"", shown("/bin/zsh -lc 'pnpm test && echo \"ok\"'"))
        assertEquals("echo \"a\" \\n", shown("""sh -c "echo \"a\" \n""""))
        assertEquals("it's", shown("bash -l -c 'it'\\''s'"))
        assertEquals("pnpm test", json("""{"command":["bash","-lc","pnpm test"]}""").command())
    }

    @Test
    fun `anything that a shell would change stays as it is`() {
        val commands =
            listOf(
                "bash -lc \"echo \$HOME\"",
                "bash -lc 'pnpm test' extra",
                "bash -lc 'pnpm test' | tail",
                "bash -lc 'never ends",
                "bash script.sh",
                "echo 'hello'",
            )

        for (command in commands) assertEquals(command, shown(command))
    }

    @Test
    fun `a list of words is written as one would type it`() {
        assertEquals("git commit -m 'two words'", json("""{"command":["git","commit","-m","two words"]}""").command())
    }

    @Test
    fun `other names for the same field are known`() {
        assertEquals("ls", json("""{"cmd":"ls"}""").command())
        assertEquals("ls", json("""{"script":"ls"}""").command())
        assertNull(json("""{"command":7}""").command())
        assertNull(json("{}").command())
    }

    @Test
    fun `only one plain call of a program can be taken apart`() {
        fun words(command: String) = json("""{"command":${JsonPrimitive(command)}}""").plainCommand()

        assertEquals(listOf("gh", "pr", "checks", "42"), words("bash -lc 'gh pr checks 42'"))
        assertNull(words("gh pr checks 42 | cat"))
        assertNull(words("sleep 1\nls"))
    }
}
