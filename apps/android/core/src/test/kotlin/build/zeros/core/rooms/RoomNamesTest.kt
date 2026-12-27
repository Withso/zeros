package build.zeros.core.rooms

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** The same names as on the Mac, whose tests have most of these cases. */
class RoomNamesTest {
    @Test
    fun `sends no more than the server takes`() {
        assertEquals("short", compactPrompt("  short \n"))
        assertEquals("😀".repeat(500), compactPrompt("😀".repeat(500)))
        assertEquals(
            "a".repeat(400) + "b".repeat(100),
            compactPrompt("a".repeat(400) + "-".repeat(50) + "b".repeat(100)),
        )
    }

    @Test
    fun `takes three to five words as a name`() {
        assertEquals("Fix the login button", usableTitle("\"Fix the login button.\"\nBecause it is broken"))
        assertEquals("One two three four five", usableTitle("One two three four five six"))
        assertEquals("Écran d’accueil à refaire", usableTitle("Écran d’accueil à refaire…"))
        assertNull(usableTitle("Too short"))
        assertNull(usableTitle(""))
        assertNull(usableTitle("One two - three"))
        assertNull(usableTitle("a".repeat(30) + " " + "b".repeat(30) + " " + "c".repeat(30)))
    }

    @Test
    fun `an excuse or markup is no name`() {
        for (answer in listOf(
            "Error while reading the file",
            "Failed to name this chat",
            "Please sign in to continue",
            "User authentication failed for you",
            "Unauthorised access to this",
            "Request timed out after 5",
            "Fix <b>the</b> login",
            "Fix the {login} button",
            "Fix the \u202Elogin button",
        )) {
            assertNull(usableTitle(answer), answer)
        }
        assertEquals("Errors in the list", usableTitle("Errors in the list"))
    }

    @Test
    fun `takes the first words without links, signs and closing marks`() {
        assertEquals(
            "Fix the login button please it",
            openingWords("# Fix the **login** button please it is"),
        )
        assertEquals("Look at now", openingWords("Look at https://example.com/?token=secret now!"))
        assertEquals("Look at now", openingWords("Look at ht\u200Dtps://example.com/?token=secret now"))
        assertEquals("Look at now", openingWords("Look at x\u202Ehttps://example.com now"))
        assertEquals("Second line", openingWords("https://example.com\r\n---\r\nSecond line."))
        assertEquals("Tab and bell", openingWords("Tab\tand\u0007bell"))
        assertNull(openingWords("https://example.com"))
        assertNull(openingWords("… !!! ???"))
        assertNull(openingWords(""))
    }

    @Test
    fun `cuts a long beginning between two characters`() {
        val name = checkNotNull(openingWords("😀a".repeat(40)))
        assertEquals(60, name.codePointCount(0, name.length))
        assertEquals("…", name.takeLast(1))
        assertEquals("a".repeat(60), openingWords("a".repeat(60)))
    }

    @Test
    fun `keeps the joiners that some scripts need`() {
        assertEquals("می\u200Cخواهم صفحه", openingWords("می\u200Cخواهم صفحه"))
    }

    @Test
    fun `an unusual space separates words too`() {
        assertEquals("One two three", openingWords("One\u00A0two\u3000three\uFEFF"))
    }
}
