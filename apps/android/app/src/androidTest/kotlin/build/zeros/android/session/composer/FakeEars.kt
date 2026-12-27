package build.zeros.android.session.composer

import build.zeros.composer.voice.Ears
import build.zeros.composer.voice.Heard
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.launch
import kotlin.time.Duration.Companion.seconds

/** Hears what the test says, until it is enough. */
internal class FakeEars : Ears {
    private val voice = Channel<Heard>(Channel.UNLIMITED)

    /** Takes a second for the last words. */
    var isSlow = false

    override fun listen(enough: Job): Flow<Heard> =
        channelFlow {
            val hearing = launch { for (heard in voice) send(heard) }
            enough.join()
            if (isSlow) delay(1.seconds)
            hearing.cancel()
        }

    fun hear(vararg heard: Heard) = heard.forEach { voice.trySend(it) }
}
