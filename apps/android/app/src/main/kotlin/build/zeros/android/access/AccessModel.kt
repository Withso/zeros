package build.zeros.android.access

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider.AndroidViewModelFactory.Companion.APPLICATION_KEY
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import build.zeros.android.ZerosApp
import build.zeros.core.auth.AuthFailure
import build.zeros.core.auth.AuthSession
import build.zeros.core.auth.SignInFlow
import build.zeros.core.auth.SignInState
import build.zeros.core.auth.SignOutScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** Who is signed in, and the way in and out. */
class AccessModel(
    private val session: AuthSession,
) : ViewModel() {
    val state: StateFlow<SignInState> = session.state
    val signIn = SignInFlow(session)

    private val mutableIsBusy = MutableStateFlow(false)

    /** While the sign-in is checked or ended. */
    val isBusy: StateFlow<Boolean> = mutableIsBusy.asStateFlow()

    init {
        check()
    }

    /** At launch, and when the person asks for another try. */
    fun check() {
        run { session.restore() }
    }

    fun startSignIn() {
        viewModelScope.launch { signIn.start() }
    }

    fun finishSignIn(callback: String) {
        viewModelScope.launch { signIn.answered(callback) }
    }

    /** Keeps the account that waits for its deletion. */
    fun restoreAccount() {
        viewModelScope.launch { signIn.restoreAccount() }
    }

    fun signOut() {
        run {
            session.signOut(SignOutScope.Current)
            signIn.forget()
        }
    }

    /** Leaves a sign-in that doesn't open. */
    fun leave() {
        run { startOver() }
    }

    fun signInAgain() {
        run {
            startOver()
            signIn.start()
        }
    }

    private suspend fun startOver() {
        try {
            session.signOut(SignOutScope.Current)
        } catch (failure: AuthFailure) {
            // The phone can't read who is signed in, so there is no one to sign out at the server.
            if (failure.reason != AuthFailure.Reason.Storage) throw failure
            session.startOver()
        }
    }

    /** One at a time. [state] shows what became of it. */
    private fun run(step: suspend () -> Unit) {
        if (isBusy.value) return
        mutableIsBusy.value = true
        viewModelScope.launch {
            try {
                step()
            } catch (_: AuthFailure) {
            } finally {
                mutableIsBusy.value = false
            }
        }
    }

    companion object {
        val Factory = viewModelFactory { initializer { AccessModel((this[APPLICATION_KEY] as ZerosApp).session) } }
    }
}
