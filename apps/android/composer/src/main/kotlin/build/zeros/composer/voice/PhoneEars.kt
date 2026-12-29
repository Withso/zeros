package build.zeros.composer.voice

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.LocaleList
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.SendChannel
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.launch

/**
 * Android's own dictation, and only the one that runs on the phone itself. The other one may send the voice to a
 * server, and the app promises that it stays here.
 */
public class PhoneEars(
    context: Context,
) : Ears {
    private val context = context.applicationContext
    private val audio = context.getSystemService(AudioManager::class.java)

    private val isAllowed
        get() = context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    override fun listen(enough: Job): Flow<Heard> =
        callbackFlow {
            val hindrance =
                when {
                    !isAllowed -> DictationProblem.MicrophoneOff
                    audio.mode != AudioManager.MODE_NORMAL -> DictationProblem.Call
                    !SpeechRecognizer.isOnDeviceRecognitionAvailable(context) -> DictationProblem.NotOnThisPhone
                    else -> null
                }
            if (hindrance != null) {
                send(Heard.Failed(hindrance))
                close()
                return@callbackFlow
            }
            // It rings, or somebody picked up.
            val calls =
                AudioManager.OnModeChangedListener {
                    if (it != AudioManager.MODE_NORMAL) fail(DictationProblem.Call)
                }
            audio.addOnModeChangedListener(context.mainExecutor, calls)
            val recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
            recognizer.setRecognitionListener(Listener(this, recognizer, enough))
            recognizer.startListening(request())
            launch {
                enough.join()
                recognizer.stopListening()
            }
            awaitClose {
                audio.removeOnModeChangedListener(calls)
                recognizer.destroy()
            }
        }.flowOn(Dispatchers.Main.immediate)

    /** Android ends after every sentence, so it is asked again until it is enough. */
    private inner class Listener(
        private val out: SendChannel<Heard>,
        private val recognizer: SpeechRecognizer,
        private val enough: Job,
    ) : RecognitionListener {
        private var isFirst = true
        private var misses = 0

        override fun onReadyForSpeech(params: Bundle?) {
            misses = 0
            if (isFirst) out.trySend(Heard.Ready)
            isFirst = false
        }

        override fun onRmsChanged(rmsdB: Float) {
            out.trySend(Heard.Loudness(loudness(rmsdB)))
        }

        override fun onPartialResults(partialResults: Bundle?) = hear(partialResults, isSure = false)

        override fun onSegmentResults(segmentResults: Bundle) = hear(segmentResults, isSure = true)

        override fun onEndOfSegmentedSession() = goOn()

        override fun onResults(results: Bundle?) {
            hear(results, isSure = true)
            goOn()
        }

        override fun onError(error: Int) {
            val problem = problem(error, isAllowed)
            // Without a start in between, the next try would end the same way.
            if (problem == null && misses++ < MOST_MISSES) return goOn()
            if (!enough.isCompleted) out.trySend(Heard.Failed(problem ?: DictationProblem.Unknown))
            if (problem == DictationProblem.LanguageMissing) fetchLanguage()
            // Only after what was asked last. Android 13 would forget it with the end of the recognizer.
            context.mainExecutor.execute { out.close() }
        }

        private fun hear(
            results: Bundle?,
            isSure: Boolean,
        ) {
            val best = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()
            if (!best.isNullOrBlank()) out.trySend(Heard.Words(best, isSure))
        }

        private fun goOn() {
            if (enough.isCompleted) out.close() else recognizer.startListening(request())
        }

        /** Android asks the person first, and has it for the next time. */
        private fun fetchLanguage() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) recognizer.triggerModelDownload(request())
        }

        override fun onBeginningOfSpeech() = Unit

        override fun onBufferReceived(buffer: ByteArray?) = Unit

        override fun onEndOfSpeech() = Unit

        override fun onEvent(
            eventType: Int,
            params: Bundle?,
        ) = Unit
    }

    /** In the first language of the phone. `Locale.getDefault()` would be the one of the app, so always English. */
    private fun request(): Intent =
        Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, LocaleList.getDefault()[0].toLanguageTag())
            .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
            .apply {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    // With commas and full stops, and without an end at the first breath.
                    putExtra(
                        RecognizerIntent.EXTRA_ENABLE_FORMATTING,
                        RecognizerIntent.FORMATTING_OPTIMIZE_QUALITY,
                    )
                    putExtra(
                        RecognizerIntent.EXTRA_SEGMENTED_SESSION,
                        RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS,
                    )
                    putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, BREATH)
                }
            }

    private companion object {
        const val MOST_MISSES = 3

        /** In milliseconds. */
        const val BREATH = 2_000
    }
}

private fun SendChannel<Heard>.fail(problem: DictationProblem) {
    trySend(Heard.Failed(problem))
    close()
}

/** Null if it only was quiet, which is no reason to stop. */
internal fun problem(
    error: Int,
    isAllowed: Boolean,
): DictationProblem? =
    when (error) {
        SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> null

        SpeechRecognizer.ERROR_AUDIO, SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> DictationProblem.Taken

        // Otherwise it is the phone's dictation that may not listen, and the page of this app can't change that.
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS if !isAllowed -> DictationProblem.MicrophoneOff

        SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> DictationProblem.LanguageMissing

        SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED -> DictationProblem.NotOnThisPhone

        else -> DictationProblem.Unknown
    }

/** Android tells it in decibels, from about -2 for silence to 10 for a loud voice. */
internal fun loudness(decibels: Float): Float = ((decibels + 2) / 12).coerceIn(0f, 1f)
