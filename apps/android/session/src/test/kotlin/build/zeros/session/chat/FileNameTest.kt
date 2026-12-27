package build.zeros.session.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class FileNameTest {
    @Test
    fun `a name leads nowhere else`() {
        assertEquals("passwd", fileName("/etc/passwd"))
        assertEquals("a.png", fileName("/a.png"))
        assertEquals("Zeros", fileName("/"))
        assertEquals("Zeros", fileName(""))
        assertEquals("Menu rules.md", fileName("docs/Menu rules.md"))
    }

    @Test
    fun `a long name keeps its ending and whole signs`() {
        for (sign in listOf("a", "ü", "語", "🙂")) {
            for (count in listOf(50, 100, 255, 400)) {
                val name = fileName(sign.repeat(count) + ".jpeg")
                assertTrue(name.toByteArray().size <= 255, "$sign $count")
                assertEquals("", name.removeSuffix(".jpeg").replace(sign, ""), "$sign $count")
                assertTrue(name.endsWith("$sign.jpeg"))
            }
        }
        assertEquals("x".repeat(255), fileName("x".repeat(300)))
        assertEquals(255, fileName("a." + "x".repeat(300)).length)
    }
}
