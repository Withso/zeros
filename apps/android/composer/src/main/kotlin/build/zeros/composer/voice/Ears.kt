package build.zeros.composer.voice

import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.Flow

/** What turns a voice into words. */
public interface Ears {
    /**
     * Listens as long as somebody collects. When [enough] is over, the last words still come and the flow ends, and it
     * ends by itself when a call comes.
     */
    public fun listen(enough: Job): Flow<Heard>
}

public sealed interface Heard {
    /** The microphone is open. */
    public data object Ready : Heard

    /** All words since the last sure ones. Unless they are sure, the next ones take their place. */
    public data class Words(
        val text: String,
        val isSure: Boolean,
    ) : Heard

    /** How loud it is, from 0 to 1. */
    public data class Loudness(
        val level: Float,
    ) : Heard

    /** The last one of a flow. */
    public data class Failed(
        val problem: DictationProblem,
    ) : Heard
}

/** Why there is no dictation. Each one is a card above the field. */
public enum class DictationProblem {
    NothingHeard,

    /** A person said no, and Android doesn't ask again. */
    MicrophoneOff,

    /** The phone is in a call. */
    Call,

    /** Another app has the microphone. */
    Taken,

    /** The phone can learn the language, but hasn't yet. */
    LanguageMissing,

    /** The phone can't do it without sending the voice away. */
    NotOnThisPhone,

    Unknown,
}
