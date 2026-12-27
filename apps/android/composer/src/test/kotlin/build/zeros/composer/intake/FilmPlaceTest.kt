package build.zeros.composer.intake

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.File
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class FilmPlaceTest {
    private val film = File.createTempFile("film", ".mp4")

    @AfterTest
    fun clean() {
        film.delete()
    }

    private fun bytes(write: DataOutputStream.() -> Unit) =
        ByteArrayOutputStream().also { DataOutputStream(it).write() }.toByteArray()

    private fun box(
        kind: String,
        vararg inside: ByteArray,
    ) = bytes {
        writeInt(8 + inside.sumOf { it.size })
        write(kind.toByteArray(Charsets.ISO_8859_1))
        inside.forEach(::write)
    }

    private fun words(text: String) = text.toByteArray()

    private fun value(text: String) = box("data", ByteArray(8), words(text))

    private fun entry(
        number: Int,
        text: String,
    ) = value(text).let { value ->
        bytes {
            writeInt(8 + value.size)
            writeInt(number)
            write(value)
        }
    }

    private fun cleaned(vararg boxes: ByteArray): String {
        film.writeBytes(boxes.fold(byteArrayOf(), ByteArray::plus))
        val length = film.length()
        removePlaceOfFilm(film)
        assertEquals(length, film.length())
        return film.readText(Charsets.ISO_8859_1)
    }

    @Test
    fun `the place of a film of an Android phone is gone and the rest stays`() {
        val place = box("\u00A9xyz", byteArrayOf(0, 18, 0x15, 0xC7.toByte()), words("+52.5200+013.4050/"))
        val more = box("free", words("unused"))
        val pictures = box("mdat", words("+52.5200 is only a picture here"))
        val text =
            cleaned(
                box("ftyp", words("isom")),
                box("moov", box("mvhd", words("head")), box("udta", place, more)),
                pictures,
            )
        assertFalse("+52.5200+013" in text)
        assertFalse("\u00A9xyz" in text)
        assertTrue(listOf("isom", "head", "unused", "+52.5200 is only").all(text::contains))
    }

    @Test
    fun `the place of a film of an iPhone is gone`() {
        val names = listOf("com.apple.quicktime.make", "com.apple.quicktime.location.ISO6709")
        val keys =
            box(
                "keys",
                ByteArray(4),
                bytes { writeInt(names.size) },
                *names.map { box("mdta", words(it)) }.toTypedArray(),
            )
        val list = box("ilst", entry(1, "Apple"), entry(2, "+52.5200+013.4050/"))
        for (version in listOf(byteArrayOf(), ByteArray(4))) {
            val text = cleaned(box("moov", box("meta", version, box("hdlr", words("mdta")), keys, list)))
            assertFalse("+52.5200" in text)
            assertTrue("Apple" in text)
        }
    }

    @Test
    fun `a place in the notes of a track or beside the title is gone, too`() {
        val track = box("trak", box("udta", box("loci", words("Berlin"))))
        val notes =
            box("udta", box("meta", ByteArray(4), box("hdlr"), box("ilst", box("\u00A9xyz", value("+52.5200")))))
        val text = cleaned(box("moov", track, notes))
        assertFalse("Berlin" in text)
        assertFalse("+52.5200" in text)
    }

    @Test
    fun `a film with large boxes is read, too`() {
        val pictures = words("pictures")
        val large =
            bytes {
                writeInt(1)
                write(words("mdat"))
                writeLong(16L + pictures.size)
                write(pictures)
            }
        val text = cleaned(large, box("moov", box("udta", box("loci", words("Berlin")))))
        assertFalse("Berlin" in text)
        assertTrue("pictures" in text)
    }

    @Test
    fun `boxes in boxes without an end are left alone`() {
        val levels = 100_000
        val bytes = bytes { repeat(levels) { writeInt(8 * (levels - it)).also { write(words("moov")) } } }
        film.writeBytes(bytes)
        removePlaceOfFilm(film)
        assertContentEquals(bytes, film.readBytes())
    }

    @Test
    fun `something else stays as it is`() {
        val broken = box("moov", box("udta", box("loci", words("Berlin")))).copyOf(20)
        for (bytes in listOf(
            byteArrayOf(),
            words("no film at all, only words"),
            broken,
            ByteArray(40),
            ByteArray(40) { -1 },
        )) {
            film.writeBytes(bytes)
            removePlaceOfFilm(film)
            assertContentEquals(bytes, film.readBytes())
        }
    }
}
