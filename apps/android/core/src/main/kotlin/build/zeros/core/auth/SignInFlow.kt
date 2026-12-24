package build.zeros.core.auth

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first

/**
 * One sign-in as the first screen sees it, from the button through the browser and back. Everything here runs on one
 * thread, the one that shows it.
 */
public class SignInFlow(
    private val session: AuthSession,
) {
    public sealed interface Step {
        public data object Idle : Step

        public data object Starting : Step

        /** Whoever shows this opens [address] in a browser and says so with [opened]. */
        public class Open(
            public val address: String,
        ) : Step

        public data object Browser : Step

        public data object Finishing : Step

        /** The last one didn't go through. Closing the browser doesn't count. */
        public data object Failed : Step
    }

    private val mutableStep = MutableStateFlow<Step>(Step.Idle)
    public val step: StateFlow<Step> = mutableStep.asStateFlow()

    /** Does nothing while one is under way. */
    public suspend fun start() {
        if (step.value != Step.Idle && step.value != Step.Failed) return
        mutableStep.value = Step.Starting
        mutableStep.value =
            try {
                Step.Open(session.begin())
            } catch (_: AuthFailure) {
                Step.Failed
            }
    }

    /** [isOpen] is false when no browser could. */
    public fun opened(isOpen: Boolean) {
        if (step.value is Step.Open) mutableStep.value = if (isOpen) Step.Browser else Step.Failed
    }

    /**
     * The person is back without an answer. The sign-in itself stays open, because the browser can still bring the
     * answer after this.
     */
    public fun closed() {
        if (step.value == Step.Browser) mutableStep.value = Step.Idle
    }

    /** The browser couldn't bring an answer. Android may have closed the app behind it, so any step can come before. */
    public fun failed() {
        if (step.value != Step.Finishing) mutableStep.value = Step.Failed
    }

    /** The browser came back with [callback], also when Android closed the app behind it and it now starts again. */
    public suspend fun answered(callback: String) {
        val before = step.value
        // The browser of a sign-in that only begins isn't open yet, so it can't have answered.
        if (before == Step.Starting || before is Step.Open || before == Step.Finishing) return
        mutableStep.value = Step.Finishing
        mutableStep.value =
            try {
                session.state.first { it !is SignInState.Starting }
                session.complete(callback)
                Step.Idle
            } catch (failure: AuthFailure) {
                // Any page or app can open that address, so one nobody waits for says nothing.
                val isUnasked = failure.reason == AuthFailure.Reason.Callback && before != Step.Browser
                when {
                    isUnasked -> before

                    // Someone signed in, but this version may not open the account.
                    session.state.value is SignInState.Closed -> Step.Idle

                    else -> Step.Failed
                }
            }
    }
}
