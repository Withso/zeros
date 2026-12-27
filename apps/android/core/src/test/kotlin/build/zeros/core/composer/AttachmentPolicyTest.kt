package build.zeros.core.composer

import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AttachmentPolicyTest {
    private val source = SharedRules.read("attachment-policy.ts")

    @Test
    fun `the limits are those of the workspace and the Mac`() {
        assertEquals(AttachmentPolicy.MAX_BYTES, number(source, "MAX_ATTACHMENT_BYTES"))
        assertEquals(AttachmentPolicy.CHUNK_BYTES.toLong(), number(source, "ATTACHMENT_CHUNK_BYTES"))

        val count = "attachments: z.array(attachment).max(${AttachmentPolicy.MAX_COUNT})"
        assertContains(SharedRules.read("cloud-v2-prompts.ts"), count)

        val limit = number(SharedRules.read("long-paste.ts"), "LONG_PASTE_CHARACTER_LIMIT")
        assertEquals(AttachmentPolicy.MAX_PASTED_CHARACTERS.toLong(), limit)
    }

    @Test
    fun `the lists are those of the workspace and the Mac`() {
        assertEquals(list("EXCLUDED_EXTENSIONS"), AttachmentPolicy.excludedExtensions.toList())
        assertEquals(list("EXCLUDED_MIME_TYPES"), AttachmentPolicy.excludedMimeTypes.toList())
        assertEquals(list("DOCUMENT_CONTAINERS"), AttachmentPolicy.documentContainers.toList())
    }

    @Test
    fun `packed files, installers, disk images and programs are not allowed`() {
        val refused =
            listOf(
                "files.zip",
                "files.RAR",
                "files.tar.gz",
                " files.7z ",
                "package.apk",
                "package.dmg",
                "disk.iso",
                "program.exe",
                "library.so",
                "library.so.1",
                "Library.SO.1.2",
            )
        for (name in refused) assertFalse(AttachmentPolicy.allows(name, ""), name)

        assertFalse(AttachmentPolicy.allows("notes.txt", "application/zip"))
        assertFalse(AttachmentPolicy.allows("", "Application/ZIP; charset=binary"))
        assertFalse(AttachmentPolicy.allows("report.docx", "application/x-tar"))
    }

    @Test
    fun `everything else goes`() {
        val fine = listOf("page.png", "clip.mov", "script.sh", "data.bin", "scene.obj", "LICENSE", "so.1.txt", "a.zip.")
        for (name in fine) assertTrue(AttachmentPolicy.allows(name, ""), name)

        assertTrue(AttachmentPolicy.allows("report.docx", "application/zip"))
        assertTrue(AttachmentPolicy.allows("Book.EPUB", "application/x-zip-compressed"))
        assertTrue(AttachmentPolicy.allows("data", "application/octet-stream"))
        assertTrue(AttachmentPolicy.allows("", ""))
    }

    @Test
    fun `the size counts before the kind`() {
        assertNull(AttachmentPolicy.fault("film.mov", "video/quicktime", AttachmentPolicy.MAX_BYTES))
        assertNull(AttachmentPolicy.fault("empty.txt", "text/plain", 0))
        assertEquals(TileState.TooLarge, AttachmentPolicy.fault("film.mov", "", AttachmentPolicy.MAX_BYTES + 1))
        assertEquals(TileState.TooLarge, AttachmentPolicy.fault("files.zip", "", AttachmentPolicy.MAX_BYTES + 1))
        assertEquals(TileState.NotAllowed, AttachmentPolicy.fault("files.zip", "", 1))
    }

    @Test
    fun `a pasted text is too long from 3001 characters on, and an emoji is one`() {
        assertFalse(AttachmentPolicy.isTooLongToPaste("a".repeat(3_000)))
        assertTrue(AttachmentPolicy.isTooLongToPaste("a".repeat(3_001)))
        assertFalse(AttachmentPolicy.isTooLongToPaste("😀".repeat(3_000)))
        assertTrue(AttachmentPolicy.isTooLongToPaste("😀".repeat(3_001)))
    }

    @Test
    fun `the workspace names a file like the Mac`() {
        val names =
            mapOf(
                "spec.md" to "spec.md",
                "Screenshot 2026-12-26 at 9.41.png" to "Screenshot_2026-12-26_at_9.41.png",
                "folder/über uns.txt" to "_ber_uns.txt",
                "a😀 b" to "a_b",
                "folder/" to "attachment",
                ".." to "attachment",
                ".env" to ".env",
                "a".repeat(100) to "a".repeat(80),
                "a".repeat(100) + ".jpeg" to "a".repeat(75) + ".jpeg",
                "a." + "b".repeat(100) to "a." + "b".repeat(78),
            )
        for ((name, safe) in names) assertEquals(safe, AttachmentPolicy.safeFilename(name))
    }

    @Test
    fun `a prompt names a file like the Mac`() {
        val path = "/home/user/zeros/.context/attachments/a/My_page.png"
        assertEquals(
            """
            Attached file: "My \"page\".png" (image/png)
            Path: "$path"
            Open this image with an image-reading tool before using it.
            """.trimIndent(),
            AttachmentPolicy.reference("My \"page\".png", "image/png", path),
        )
        for (type in listOf("image/png", "text/plain")) {
            assertContains(source, "\"${AttachmentPolicy.reference("a", type, "b").lines().last()}\"")
        }
        assertContains(source, "`Attached file: \${JSON.stringify(input.name)} (\${input.mimeType})`")
        assertContains(source, "`Path: \${JSON.stringify(input.path)}`")
    }

    private fun number(
        text: String,
        name: String,
    ): Long {
        val value = checkNotNull(Regex("const $name = ([0-9_ *]+);").find(text)).groupValues[1]
        return value.split("*").fold(1) { product, factor -> product * factor.trim().replace("_", "").toLong() }
    }

    private fun list(name: String): List<String> {
        val body = source.substringAfter("const $name = new Set([").substringBefore("]);")
        return Regex("\"([^\"]+)\"").findAll(body).map { it.groupValues[1] }.toList()
    }

    @Test
    fun `a person reads only the names of the files in an answer`() {
        val names = listOf("Bild \"1\" (neu).png" to "image/png", "notes.txt" to "text/plain")
        val files = names.map { (name, type) -> AttachmentPolicy.reference(name, type, ".context/a\\b/$name") }
        val answer = (listOf("Like this") + files).joinToString("\n\n")
        assertEquals("Like this\n\nBild \"1\" (neu).png\n\nnotes.txt", AttachmentPolicy.withNames(answer))
        assertEquals("Attached file: none", AttachmentPolicy.withNames("Attached file: none"))
    }
}
