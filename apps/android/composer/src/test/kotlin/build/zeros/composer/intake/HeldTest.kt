package build.zeros.composer.intake

import build.zeros.composer.intake.Held.Refused.Why
import kotlin.test.Test
import kotlin.test.assertEquals

class HeldTest {
    private val refused = setOf("application/zip", "application/x-tar", "application/vnd.android.package-archive")
    private val rules = IntakeRules(mostBytes = 100) { _, kind -> kind !in refused }

    private fun held(vararg mimeTypes: String) = Held.of(mimeTypes.toList(), rules)

    @Test
    fun `pictures, files, text and links are welcome`() {
        assertEquals(Held.Welcome, held("image/png"))
        assertEquals(Held.Welcome, held("text/plain", "text/html"))
        assertEquals(Held.Welcome, held("text/uri-list"))
        assertEquals(Held.Welcome, held("application/octet-stream"))
        assertEquals(Held.Welcome, held())
    }

    @Test
    fun `what can't be attached is refused before it is let go`() {
        assertEquals(Held.Refused(Why.Zip), held("application/zip"))
        assertEquals(Held.Refused(Why.Zip), held("Application/ZIP", "text/uri-list"))
        assertEquals(Held.Refused(Why.Other), held("application/x-tar"))
        assertEquals(Held.Refused(Why.Other), held("application/zip", "application/x-tar"))
    }

    @Test
    fun `good and bad together are welcome, and the bad ones say it on their tile`() {
        assertEquals(Held.Welcome, held("application/zip", "image/png"))
    }
}
