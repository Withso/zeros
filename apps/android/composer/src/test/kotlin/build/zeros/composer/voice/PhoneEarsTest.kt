package build.zeros.composer.voice

import android.speech.SpeechRecognizer
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class PhoneEarsTest {
    @Test
    fun `quiet is no problem`() {
        assertNull(problem(SpeechRecognizer.ERROR_NO_MATCH, isAllowed = true))
        assertNull(problem(SpeechRecognizer.ERROR_SPEECH_TIMEOUT, isAllowed = true))
    }

    @Test
    fun `the card names the reason`() {
        val reasons =
            mapOf(
                SpeechRecognizer.ERROR_AUDIO to DictationProblem.Taken,
                SpeechRecognizer.ERROR_RECOGNIZER_BUSY to DictationProblem.Taken,
                SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE to DictationProblem.LanguageMissing,
                SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED to DictationProblem.NotOnThisPhone,
                SpeechRecognizer.ERROR_CLIENT to DictationProblem.Unknown,
                SpeechRecognizer.ERROR_SERVER to DictationProblem.Unknown,
            )
        assertEquals(reasons, reasons.mapValues { problem(it.key, isAllowed = true) })
    }

    @Test
    fun `settings only help if this app may not listen`() {
        val error = SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS
        assertEquals(DictationProblem.MicrophoneOff, problem(error, isAllowed = false))
        assertEquals(DictationProblem.Unknown, problem(error, isAllowed = true))
    }

    @Test
    fun `loudness is between nothing and all`() {
        assertEquals(listOf(0f, 0f, .5f, 1f, 1f), listOf(-9f, -2f, 4f, 10f, 20f).map(::loudness))
    }
}
