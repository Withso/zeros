package build.zeros.core.composer

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The cases of the Mac's own test, `workspace-paths.test.ts`. */
class PathRankingTest {
    private fun letters(
        path: String,
        query: String,
        isFolder: Boolean = false,
    ): List<Int>? = PathEntry(path, isFolder).match(query)?.letters?.flatten()

    private fun best(
        query: String,
        vararg paths: String,
    ): List<String> =
        paths
            .asList()
            .entries()
            .ranked(query)
            .map { it.entry.path }

    @Test
    fun `the letters that were found are the ones that count for the order`() {
        assertEquals((4..9).toList(), letters("src/button.tsx", "button"))
        assertEquals((7..10).toList(), letters("src/my-button.tsx", "butt"))
        assertEquals((0..5).toList(), letters("src/button.tsx", "src/bu"))
        assertEquals(listOf(4, 6, 7, 9), letters("src/button.tsx", "bttn"))
        assertEquals(listOf(0, 4, 6), letters("src/button.tsx", "sbt"))
        assertEquals((11..14).toList(), letters("src/latest-test.ts", "test"))
        assertEquals((4..7).toList(), letters("src/comp", "comp/", isFolder = true))
        assertEquals(emptyList(), letters("src/a.ts", ""))
        assertNull(letters("src/a.ts", "zzz"))
        // Its small letter is longer, so the places don't fit the name.
        assertEquals(emptyList(), letters("\u0130/i.ts", "i"))
    }

    @Test
    fun `the name counts before the path, and whole words before parts`() {
        val order =
            listOf(
                "main" to 0,
                "maintenance-x" to 1,
                "feature-main" to 2,
                "v1.main" to 2,
                "domain-tools" to 12,
                "main/tools" to 60,
                "my-api-index-new" to 200,
                "ma/in" to 400,
            )
        assertEquals(order.map { it.second }, order.map { (path) -> PathEntry(path, false).match("main")?.score })
    }

    @Test
    fun `files higher up come first, then shorter ones`() {
        assertEquals(
            listOf("client.ts", "src/client.ts", "src/deep/client.ts"),
            best("client", "src/deep/client.ts", "src/client.ts", "client.ts", "lib.ts"),
        )
    }

    @Test
    fun `folders are read off the files`() {
        assertEquals(
            listOf(
                PathEntry("a/b/c.ts", false),
                PathEntry("a/d.ts", false),
                PathEntry("a", true),
                PathEntry("a/b", true),
                PathEntry("empty", true),
            ),
            listOf("a/b/c.ts", "a/d.ts", "a/d.ts", "empty/", "").entries(),
        )
    }

    @Test
    fun `without letters files come before folders`() {
        assertEquals(listOf("a.ts", "docs/b.md", "docs"), best("", "docs/b.md", "a.ts"))
    }

    @Test
    fun `after a space only names with that space are left`() {
        assertEquals(listOf("my file.md"), best("my ", "my file.md", "my-notes.md"))
        assertTrue(best("run ", "run-stream.tsx").isEmpty())
        assertEquals(listOf("README.md"), best("./readme", "README.md"))
    }
}
