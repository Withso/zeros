package build.zeros.android.session.composer

import build.zeros.composer.voice.Ears
import build.zeros.composer.voice.Heard
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.launch

/** Hears what the test says, until it is enough. */
internal class FakeEars : Ears {
    private val voice = Channel<Heard>(Channel.UNLIMITED)

    /** The last words are on their way until this ends. */
    var lastWords: Job? = null

    override fun listen(enough: Job): Flow<Heard> =
        channelFlow {
            val hearing = launch { for (heard in voice) send(heard) }
            enough.join()
            lastWords?.join()
            hearing.cancel()
        }

    fun hear(vararg heard: Heard) = heard.forEach { voice.trySend(it) }
}
