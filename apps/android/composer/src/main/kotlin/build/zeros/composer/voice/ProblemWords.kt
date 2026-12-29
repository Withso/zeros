package build.zeros.composer.voice

import androidx.annotation.StringRes
import build.zeros.composer.R

/** The card above the field when there is no dictation. */
public class ProblemWords internal constructor(
    @param:StringRes @get:StringRes public val title: Int,
    @param:StringRes @get:StringRes public val reason: Int?,
    /** "Settings" for [DictationProblem.MicrophoneOff], "Try again" for the others. Null if neither would help. */
    @param:StringRes @get:StringRes public val action: Int?,
)

public val DictationProblem.words: ProblemWords
    get() =
        when (this) {
            DictationProblem.NothingHeard -> {
                ProblemWords(R.string.composer_voice_nothing, null, R.string.composer_try_again)
            }

            DictationProblem.MicrophoneOff -> {
                ProblemWords(R.string.composer_voice_off, null, R.string.composer_voice_settings)
            }

            DictationProblem.Call -> {
                cantStart(R.string.composer_voice_call)
            }

            DictationProblem.Taken -> {
                cantStart(R.string.composer_voice_taken)
            }

            DictationProblem.LanguageMissing -> {
                cantStart(R.string.composer_voice_language)
            }

            DictationProblem.NotOnThisPhone -> {
                ProblemWords(R.string.composer_voice_cant_start, R.string.composer_voice_keyboard, null)
            }

            DictationProblem.Unknown -> {
                cantStart(null)
            }
        }

private fun cantStart(
    @StringRes reason: Int?,
) = ProblemWords(R.string.composer_voice_cant_start, reason, R.string.composer_try_again)
