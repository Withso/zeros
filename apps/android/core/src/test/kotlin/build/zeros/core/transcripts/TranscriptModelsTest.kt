package build.zeros.core.transcripts

import kotlin.test.Test
import kotlin.test.assertEquals

class TranscriptModelsTest {
    @Test
    fun `a model is found by its id with a date or a context, and by its short name`() {
        assertEquals("Opus 5.6", TranscriptModels.name("claude", "claude-opus-5-6-20260901"))
        assertEquals("Sonnet 5", TranscriptModels.name("claude", "claude-sonnet-5[1m]"))
        assertEquals("Fable 5.2", TranscriptModels.name("claude", "Fable"))
        assertEquals("Auto", TranscriptModels.name("cursor", "auto"))
    }

    @Test
    fun `a model that nobody knows keeps its id`() {
        assertEquals("claude-opus-9", TranscriptModels.name("claude", "claude-opus-9"))
        assertEquals("claude-opus-5-7", TranscriptModels.name("claude", "claude-opus-5-7"))
        assertEquals("auto", TranscriptModels.name("codex", "auto"))
        assertEquals("anything", TranscriptModels.name("another", "anything"))
    }
}
