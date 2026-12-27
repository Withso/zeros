package build.zeros.composer.intake

import java.io.File
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals

class PictureKindTest {
    private val file = File.createTempFile("picture", "")

    @AfterTest
    fun clean() {
        file.delete()
    }

    private fun kind(
        begin: String,
        given: String = "application/octet-stream",
    ): String? {
        file.writeText(begin.padEnd(100, '\u0000'), Charsets.ISO_8859_1)
        return pictureKind(file, given)
    }

    private fun box(vararg brands: String) =
        String(charArrayOf('\u0000', '\u0000', '\u0000', Char(12 + 4 * brands.size))) + "ftyp" + brands.first() +
            "\u0000\u0000\u0000\u0000" + brands.drop(1).joinToString("")

    @Test
    fun `photos and films say themselves what they are`() {
        assertEquals("image/jpeg", kind("\u00FF\u00D8\u00FF\u00E1"))
        assertEquals("image/png", kind("\u0089PNG\r\n\u001A\n"))
        assertEquals("image/gif", kind("GIF89a"))
        assertEquals("image/webp", kind("RIFF1234WEBPVP8 "))
        assertEquals("image/tiff", kind("II*\u0000"))
        assertEquals("image/heic", kind(box("heic", "mif1")))
        assertEquals("image/heic", kind(box("mif1", "heic")))
        assertEquals("image/avif", kind(box("mif1", "avif")))
        assertEquals("video/mp4", kind(box("isom", "iso2", "avc1")))
        assertEquals("video/mp4", kind(box("mp42")))
        assertEquals("video/quicktime", kind(box("qt  ")))
        assertEquals("video/3gpp", kind(box("3gp5")))
        assertEquals("video/quicktime", kind("\u0000\u0000\u0000\u0008wide"))
    }

    @Test
    fun `everything else is what it is called`() {
        val texts = listOf("", "# Rows", "The wide row", "GIF8 or PNG?", "%PDF-1.7")
        for (begin in texts + listOf("RIFF1234WAVEfmt ", box("M4A "), box("crx "), "\u0000ftyp")) {
            assertEquals(null, kind(begin))
        }
        file.writeText("GI")
        assertEquals(null, pictureKind(file, "text/plain"))
        file.writeText("\u0000\u0000\u0000\u0010ftypis")
        assertEquals(null, pictureKind(file, "video/mp4"))
    }

    @Test
    fun `a good name stays`() {
        assertEquals(null, kind("\u00FF\u00D8\u00FF", given = "image/png"))
        assertEquals(null, kind(box("isom"), given = "video/quicktime"))
        assertEquals(null, kind(box("isom"), given = "audio/mp4"))
        assertEquals("image/heic", kind(box("heic"), given = "image/jpeg"), "no agent can open it")
        assertEquals("image/jpeg", kind("\u00FF\u00D8\u00FF", given = "text/plain"))
    }
}
