package build.zeros.composer.voice

import build.zeros.composer.voice.DictationState.Off
import build.zeros.composer.voice.DictationState.On
import build.zeros.composer.voice.DictationState.On.Step
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.consumeAsFlow
import kotlinx.coroutines.flow.onCompletion
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class DictationTest {
    /** Says what a test wants, and knows when the microphone is closed again. */
    private class FakeEars : Ears {
        private var voice = Channel<Heard>(Channel.UNLIMITED)
        var enough: Job? = null
        var times = 0
        var isOpen = false

        override fun listen(enough: Job): Flow<Heard> {
            times++
            isOpen = true
            this.enough = enough
            voice = Channel(Channel.UNLIMITED)
            return voice.consumeAsFlow().onCompletion { isOpen = false }
        }

        fun hear(vararg heard: Heard) = heard.forEach { voice.trySend(it) }

        fun end() = voice.close()
    }

    private val ears = FakeEars()
    private val field = mutableListOf<String>()

    private fun TestScope.dictation() =
        Dictation(
            ears,
            CoroutineScope(backgroundScope.coroutineContext + StandardTestDispatcher(testScheduler)),
            field::add,
        )

    private fun guess(text: String) = Heard.Words(text, isSure = false)

    private fun sure(text: String) = Heard.Words(text, isSure = true)

    private fun TestScope.listening(vararg heard: Heard): Dictation =
        dictation().also {
            it.start()
            runCurrent()
            ears.hear(Heard.Ready, *heard)
            runCurrent()
        }

    private val Dictation.on: On get() = assertIs(state.value)

    @Test
    fun `it listens once the microphone is open`() =
        runTest {
            val dictation = dictation()
            assertEquals(Off(), dictation.state.value)
            dictation.start()
            assertEquals(Step.Starting, dictation.on.step)
            runCurrent()
            ears.hear(Heard.Ready)
            runCurrent()
            assertEquals(Step.Listening, dictation.on.step)
            dictation.start()
            runCurrent()
            assertEquals(1, ears.times, "a second tap changes nothing")
        }

    @Test
    fun `the last words are grey until the phone is sure`() =
        runTest {
            val dictation = listening(guess("make the timing"))
            assertEquals("" to "make the timing", dictation.on.run { sure to guess })
            ears.hear(guess("make the timing match the desk"))
            runCurrent()
            assertEquals("make the timing" to "match the desk", dictation.on.run { sure to guess })
            ears.hear(guess("make the tiling match"))
            runCurrent()
            assertEquals("make the" to "tiling match", dictation.on.run { sure to guess })
            ears.hear(sure("Make the timing match."), guess("And then"))
            runCurrent()
            assertEquals("Make the timing match." to "And then", dictation.on.run { sure to guess })
        }

    @Test
    fun `the check waits for the last words`() =
        runTest {
            val dictation = listening(guess("match the desk"))
            dictation.done()
            runCurrent()
            assertEquals(Step.Finishing, dictation.on.step)
            assertTrue(ears.enough!!.isCompleted)
            assertEquals(emptyList(), field)
            ears.hear(sure("Match the desktop."))
            ears.end()
            runCurrent()
            assertEquals(listOf("Match the desktop."), field)
            assertEquals(Off(), dictation.state.value)
        }

    @Test
    fun `the check doesn't wait for ever`() =
        runTest {
            val dictation = listening(sure("One."), guess("two"))
            dictation.done()
            advanceTimeBy(3_001)
            assertEquals(listOf("One. two"), field)
            assertEquals(Off(), dictation.state.value)
            assertEquals(false, ears.isOpen)
        }

    @Test
    fun `the cross loses only what was said`() =
        runTest {
            val dictation = listening(sure("Not this."))
            dictation.throwAway()
            runCurrent()
            assertEquals(Off(), dictation.state.value)
            assertEquals(emptyList(), field)
            assertEquals(false, ears.isOpen)
        }

    @Test
    fun `the cross works before it listens and while it finishes`() =
        runTest {
            val dictation = dictation()
            dictation.start()
            runCurrent()
            dictation.throwAway()
            runCurrent()
            assertEquals(Off(), dictation.state.value)
            assertEquals(false, ears.isOpen)

            dictation.start()
            runCurrent()
            ears.hear(Heard.Ready, guess("no"))
            runCurrent()
            dictation.done()
            dictation.throwAway()
            advanceTimeBy(10_000)
            assertEquals(emptyList(), field)
        }

    @Test
    fun `ten quiet seconds without a word are nothing heard`() =
        runTest {
            val dictation = listening()
            advanceTimeBy(9_999)
            assertEquals(9, dictation.on.seconds)
            advanceTimeBy(2)
            assertEquals(Off(DictationProblem.NothingHeard), dictation.state.value)
            assertEquals(false, ears.isOpen)
            advanceTimeBy(5_001)
            assertEquals(Off(), dictation.state.value, "the card goes away by itself")
        }

    @Test
    fun `writing on takes the card away and a new start too`() =
        runTest {
            val dictation = listening()
            advanceTimeBy(10_001)
            dictation.dismiss()
            assertEquals(Off(), dictation.state.value)
            dictation.start()
            advanceTimeBy(6_000)
            assertIs<On>(dictation.state.value, "the old card's end doesn't end the new dictation")
        }

    @Test
    fun `every word starts the ten seconds again, and then the words are kept`() =
        runTest {
            val dictation = listening()
            advanceTimeBy(9_500)
            ears.hear(guess("so"))
            advanceTimeBy(9_000)
            assertEquals(18, dictation.on.seconds)
            advanceTimeBy(5_000)
            assertEquals(listOf("so"), field)
            assertEquals(Off(), dictation.state.value)
        }

    @Test
    fun `noise is no word`() =
        runTest {
            val dictation = listening(Heard.Loudness(.2f), Heard.Loudness(.9f))
            assertEquals(listOf(0f, .2f, .9f), dictation.on.levels.takeLast(3))
            assertEquals(24, dictation.on.levels.size)
            repeat(10) {
                ears.hear(Heard.Loudness(.5f))
                advanceTimeBy(1_001)
            }
            assertEquals(Off(DictationProblem.NothingHeard), dictation.state.value)
        }

    @Test
    fun `it says why it can't start`() =
        runTest {
            val dictation = dictation()
            dictation.start()
            runCurrent()
            ears.hear(Heard.Failed(DictationProblem.Call))
            ears.end()
            runCurrent()
            assertEquals(Off(DictationProblem.Call), dictation.state.value)
            advanceTimeBy(60_000)
            assertEquals(Off(DictationProblem.Call), dictation.state.value, "it stays until somebody does something")
        }

    @Test
    fun `words said before something broke are kept`() =
        runTest {
            val dictation = listening(sure("Keep this."), Heard.Failed(DictationProblem.Taken))
            ears.end()
            runCurrent()
            assertEquals(listOf("Keep this."), field)
            assertEquals(Off(), dictation.state.value)
        }

    @Test
    fun `a call ends it and keeps the words`() =
        runTest {
            val dictation = listening(guess("half a sentence"))
            ears.end()
            runCurrent()
            assertEquals(listOf("half a sentence"), field)
            assertEquals(Off(), dictation.state.value)
        }

    @Test
    fun `leaving the app keeps the words`() =
        runTest {
            val dictation = listening(guess("half a sentence"))
            dictation.leave()
            ears.end()
            runCurrent()
            assertEquals(listOf("half a sentence"), field)
            dictation.start()
            dictation.leave()
            runCurrent()
            assertEquals(Off(), dictation.state.value, "nothing was said yet")
        }

    @Test
    fun `only the second no says that the microphone is off`() =
        runTest {
            val dictation = dictation()
            dictation.denied(asksAgain = true)
            assertEquals(Off(), dictation.state.value)
            dictation.denied(asksAgain = false)
            assertEquals(Off(DictationProblem.MicrophoneOff), dictation.state.value)
        }
}
