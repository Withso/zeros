package build.zeros.android

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import build.zeros.android.access.UpdateDialog
import build.zeros.android.access.WelcomeScreen
import build.zeros.core.AccountUser
import build.zeros.core.auth.AuthFailure.Reason
import build.zeros.core.auth.SignInFlow.Step
import build.zeros.core.auth.SignInState
import build.zeros.design.ZerosMark
import build.zeros.design.ZerosStart
import build.zeros.home.DeletionScreen

/** The whole app for each state of the sign-in. */
@Composable
fun ZerosRoot(
    state: SignInState,
    step: Step,
    isOnline: Boolean,
    isFresh: Boolean,
    isBusy: Boolean,
    onContinue: () -> Unit,
    onRetry: () -> Unit,
    onSignOut: () -> Unit,
    onSignInAgain: () -> Unit,
    onRestoreAccount: () -> Unit,
    onUpdate: () -> Unit,
    onLeave: () -> Unit,
    /** The screens of the person who is signed in. */
    account: @Composable (AccountUser) -> Unit,
) {
    val hasMark =
        when (state) {
            is SignInState.SignedOut -> true
            is SignInState.Closed -> state.failure.reason != Reason.UpgradeRequired
            else -> false
        }
    ZerosStart(
        plays = isFresh,
        isReady = state != SignInState.Starting,
        keepsMark = hasMark && LocalWindowInfo.current.containerDpSize.height >= TALL,
    ) { isOver ->
        when (state) {
            SignInState.Starting -> {
                Box(Modifier.fillMaxSize(), Alignment.Center) { ZerosMark() }
            }

            is SignInState.SignedOut -> {
                val isSigningIn = step != Step.Idle && step != Step.Failed
                WelcomeScreen(
                    notice = signInNotice(state, step, isOnline),
                    action = stringResource(if (isSigningIn) R.string.access_signing_in else R.string.access_continue),
                    isBusy = isSigningIn,
                    onAction = onContinue,
                )
            }

            is SignInState.SignedIn -> {
                account(state.me.user)
            }

            is SignInState.DeletionScheduled -> {
                DeletionScreen(
                    email = state.email,
                    at = state.at,
                    hasFailed = step == Step.Failed,
                    isRestoring = step != Step.Idle && step != Step.Failed,
                    isSigningOut = isBusy,
                    onRestore = onRestoreAccount,
                    onSignOut = onSignOut,
                )
            }

            is SignInState.Closed -> {
                when (state.failure.reason) {
                    Reason.UpgradeRequired -> {
                        // The card is a window of its own, so the start can't cover it.
                        if (isOver) UpdateDialog(onUpdate, onLeave)
                    }

                    Reason.Unavailable -> {
                        WelcomeScreen(
                            notice =
                                stringResource(if (isOnline) R.string.access_not_checked else R.string.access_offline),
                            action = stringResource(R.string.access_try_again),
                            isBusy = isBusy,
                            onAction = onRetry,
                            onSignOut = onSignOut,
                        )
                    }

                    // The server turned the saved sign-in down, or the phone can't read it.
                    else -> {
                        WelcomeScreen(
                            notice = stringResource(R.string.access_not_checked),
                            action = stringResource(R.string.access_sign_in_again),
                            isBusy = isBusy,
                            onAction = onSignInAgain,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun signInNotice(
    state: SignInState.SignedOut,
    step: Step,
    isOnline: Boolean,
): String? =
    when {
        step == Step.Failed -> stringResource(R.string.access_failed)
        step != Step.Idle -> null
        !isOnline -> stringResource(R.string.access_offline)
        state.endedElsewhere -> stringResource(R.string.access_ended_elsewhere)
        else -> null
    }

/** From this height on, the first screen has its mark in the middle, even with large type. */
private val TALL = 480.dp
