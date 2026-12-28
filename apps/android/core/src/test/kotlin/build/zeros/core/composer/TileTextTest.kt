package build.zeros.core.composer

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class TileTextTest {
    @Test
    fun `preview keeps code intact and passes binary files to the system without reading large copies`() {
        val code = "fun main() {\n    println(42)\n}"
        val file = TileContent.File("App.kt", "application/octet-stream", code.length.toLong(), "copy")
        assertEquals(code, file.previewText(code.encodeToByteArray()))
        assertEquals(code, file.copy(name = "Dockerfile").previewText(code.encodeToByteArray()))
        assertNull(file.previewText(ByteArray(code.length)))
        assertNull(file.copy(size = Long.MAX_VALUE).previewLength)
        assertNull(file.copy(name = "report.pdf", mimeType = "application/pdf").previewLength)
    }
}
