package build.zeros.composer.intake

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class FileNamesTest {
    @Test
    fun `a normal name stays as it is`() {
        assertEquals("brand guide (2).pdf", cleanName("brand guide (2).pdf"))
        assertEquals("übersicht 図.md", cleanName("übersicht 図.md"))
    }

    @Test
    fun `a name can't lead to another folder`() {
        assertEquals("passwd", cleanName(listOf("..", "..", "etc", "passwd").joinToString("/")))
        assertEquals("evil.txt", cleanName("..\\..\\evil.txt"))
        assertEquals("", cleanName(".."))
        assertEquals(".gitignore", cleanName("home/.gitignore"))
    }

    @Test
    fun `nothing invisible stays in it`() {
        assertEquals("invoicefdp.exe", cleanName("invoice\u202Efdp.exe"))
        assertEquals("a b.txt", cleanName("a\nb\u0000.txt"))
        assertEquals("", cleanName("\u200B"))
    }

    @Test
    fun `a very long name is cut before its ending`() {
        val name = cleanName("n".repeat(300) + ".swift")
        assertEquals(120, name.length)
        assertTrue(name.endsWith("n.swift"))
        assertEquals(99, cleanName("a" + "😀".repeat(100)).length, "a sign of two characters isn't cut in half")
        // The phone has no room for a file with more bytes in its name.
        assertEquals("図".repeat(65) + ".pdf", cleanName("図".repeat(100) + ".pdf"))
    }

    @Test
    fun `a number says nothing`() {
        assertTrue(saysNothing("1000012345.jpg"))
        assertTrue(saysNothing(""))
        assertFalse(saysNothing("IMG_0412.jpg"))
    }
}
