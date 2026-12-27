package build.zeros.composer.voice

import kotlinx.coroutines.CompletableJob
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withTimeoutOrNull

public sealed interface DictationState {
    /** The field is as always, with a card above it if there is a [problem]. */
    public data class Off(
        val problem: DictationProblem? = null,
    ) : DictationState

    /** The bar with the voice stands where the field was. */
    public data class On(
        val step: Step = Step.Starting,
        /** Words the phone is sure of. */
        val sure: String = "",
        /** The words after them, which may still change. */
        val guess: String = "",
        /** How loud it was, from 0 to 1, the newest last. */
        val levels: List<Float> = List(LEVELS) { 0f },
        val seconds: Int = 0,
    ) : DictationState {
        /** Everything that was said. */
        internal val words: String get() = join(sure, guess)

        public enum class Step { Starting, Listening, Finishing }
    }

    private companion object {
        const val LEVELS = 24
    }
}

/**
 * Speaking into the field. Whatever ends it, [onWords] gets the words that were said, once; only [throwAway] loses
 * them. Everything runs on the main thread, and [scope] outlives the screen, so that [leave] still delivers.
 */
public class Dictation(
    private val ears: Ears,
    private val scope: CoroutineScope,
    private val onWords: (String) -> Unit,
) {
    private val current = MutableStateFlow<DictationState>(DictationState.Off())
    public val state: StateFlow<DictationState> = current.asStateFlow()

    private var enough: CompletableJob = Job()
    private var work: Job? = null

    /** Only after the person allowed the microphone. */
    public fun start() {
        if (current.value is DictationState.On) return
        turn(DictationState.On())
        val enough = Job().also { this.enough = it }
        work = scope.launch { listen(enough) }
    }

    /** The check: the last words still come, then all of them go into the field. */
    public fun done() {
        val on = current.value as? DictationState.On ?: return
        if (on.step == DictationState.On.Step.Starting) return throwAway()
        change { it.copy(step = DictationState.On.Step.Finishing) }
        enough.complete()
    }

    /** The ×. What stood in the field before stays. */
    public fun throwAway() {
        if (current.value is DictationState.On) turn(DictationState.Off())
    }

    /** The chat or the app is left. */
    public fun leave(): Unit = done()

    /** The person said no. If Android will ask again after the next tap, there is nothing to tell. */
    public fun denied(asksAgain: Boolean): Unit =
        turn(DictationState.Off(DictationProblem.MicrophoneOff.takeUnless { asksAgain }))

    /** The person writes on, so the card has been read. */
    public fun dismiss() {
        if (current.value is DictationState.Off) turn(DictationState.Off())
    }

    private fun turn(next: DictationState) {
        work?.cancel()
        current.value = next
    }

    private suspend fun listen(enough: Job) {
        var words = SpokenWords()
        var problem: DictationProblem? = null
        coroutineScope {
            var quiet = 0
            val clock =
                launch(start = CoroutineStart.LAZY) {
                    while (quiet < QUIET_ENDS) {
                        delay(SECOND)
                        quiet++
                        change { it.copy(seconds = it.seconds + 1) }
                    }
                    if (words.all.isEmpty()) problem = DictationProblem.NothingHeard
                    done()
                }
            val hearing =
                launch {
                    ears.listen(enough).collect { heard ->
                        when (heard) {
                            Heard.Ready -> {
                                clock.start()
                                change { it.copy(step = DictationState.On.Step.Listening) }
                            }

                            is Heard.Words -> {
                                quiet = 0
                                words = words.hear(heard)
                                change { it.copy(sure = words.sure, guess = words.guess) }
                            }

                            is Heard.Loudness -> {
                                change { it.copy(levels = it.levels.drop(1) + heard.level) }
                            }

                            is Heard.Failed -> {
                                problem = heard.problem
                            }
                        }
                    }
                }
            select {
                hearing.onJoin {}
                enough.onJoin {}
            }
            // Nobody waits longer for words that may never come.
            if (problem == null) withTimeoutOrNull(LAST_WORDS) { hearing.join() }
            hearing.cancel()
            clock.cancel()
        }
        if (words.all.isNotEmpty()) onWords(words.all)
        current.value = DictationState.Off(problem.takeIf { words.all.isEmpty() })
        if (words.all.isEmpty() && problem == DictationProblem.NothingHeard) {
            delay(CARD_STAYS)
            current.value = DictationState.Off()
        }
    }

    private inline fun change(next: (DictationState.On) -> DictationState.On) {
        current.update { if (it is DictationState.On) next(it) else it }
    }

    private companion object {
        const val SECOND = 1_000L
        const val QUIET_ENDS = 10
        const val LAST_WORDS = 3_000L
        const val CARD_STAYS = 5_000L
    }
}
