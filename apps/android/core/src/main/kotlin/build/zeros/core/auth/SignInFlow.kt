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

    /** The account that the sign-in under way is there to keep. */
    private var toKeep: SignInState.DeletionScheduled? = null

    private val isUnderWay get() = step.value != Step.Idle && step.value != Step.Failed

    /** Does nothing while one is under way. */
    public suspend fun start() {
        if (isUnderWay) return
        mutableStep.value = Step.Starting
        mutableStep.value = begin(toKeep = null)
    }

    private suspend fun begin(toKeep: SignInState.DeletionScheduled?): Step {
        this.toKeep = toKeep
        return try {
            Step.Open(session.begin(fresh = toKeep != null))
        } catch (_: AuthFailure) {
            Step.Failed
        }
    }

    /** Keeps the account that waits for its deletion. The server may want to see a new sign-in for that. */
    public suspend fun restoreAccount() {
        val account = session.state.value as? SignInState.DeletionScheduled
        if (isUnderWay || account == null) return
        mutableStep.value = Step.Finishing
        mutableStep.value = restore() ?: begin(toKeep = account)
    }

    /** Null when the server wants to see a new sign-in first. */
    private suspend fun restore(): Step? =
        try {
            session.restoreAccount()
            Step.Idle
        } catch (failure: AuthFailure) {
            Step.Failed.takeIf { failure.reason != AuthFailure.Reason.NeedsFreshSignIn }
        }

    /** The person signs out, so nothing before that is worth a word, and no late answer keeps the account after all. */
    public fun forget() {
        toKeep = null
        if (!isUnderWay) mutableStep.value = Step.Idle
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
                val state = session.state.value
                when {
                    isUnasked -> before

                    // Someone signed in, but this version may not open the account.
                    state is SignInState.Closed -> Step.Idle

                    failure.reason != AuthFailure.Reason.DeletionScheduled -> Step.Failed

                    state == toKeep -> restore() ?: Step.Failed

                    else -> Step.Idle
                }
            }
    }
}
