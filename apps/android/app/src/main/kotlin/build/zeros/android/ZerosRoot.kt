package build.zeros.android

import androidx.annotation.StringRes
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
import build.zeros.core.auth.AuthFailure.Reason
import build.zeros.core.auth.SignInFlow.Step
import build.zeros.core.auth.SignInState
import build.zeros.design.ZerosMark
import build.zeros.design.ZerosQuiet
import build.zeros.design.ZerosStart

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
    onStartOver: () -> Unit,
    onSignOut: () -> Unit,
    onUpdate: () -> Unit,
    onLeave: () -> Unit,
) {
    ZerosStart(
        plays = isFresh,
        isReady = state != SignInState.Starting,
        keepsMark = state is SignInState.SignedOut && LocalWindowInfo.current.containerDpSize.height >= TALL,
    ) { isOver ->
        when (state) {
            SignInState.Starting -> {
                Box(Modifier.fillMaxSize(), Alignment.Center) { ZerosMark() }
            }

            is SignInState.SignedOut -> {
                WelcomeScreen(
                    notice = signInNotice(state, step, isOnline),
                    isBusy = step != Step.Idle && step != Step.Failed,
                    onContinue = onContinue,
                )
            }

            // Home takes this place.
            is SignInState.SignedIn -> {
                ZerosQuiet(
                    state.me.user.email,
                    action = stringResource(R.string.access_sign_out),
                    busy = isBusy,
                    onAction = onSignOut,
                )
            }

            is SignInState.Closed -> {
                when (state.failure.reason) {
                    Reason.UpgradeRequired -> {
                        // The card is a window of its own, so the start can't cover it.
                        if (isOver) UpdateDialog(onUpdate, onLeave)
                    }

                    Reason.Unavailable -> {
                        NotChecked(R.string.access_try_again, isBusy, onRetry)
                    }

                    // The server turned the saved sign-in down, or the phone can't read it.
                    else -> {
                        NotChecked(R.string.access_sign_in_again, isBusy, onStartOver)
                    }
                }
            }
        }
    }
}

@Composable
private fun NotChecked(
    @StringRes action: Int,
    isBusy: Boolean,
    onAction: () -> Unit,
) {
    ZerosQuiet(
        text = stringResource(R.string.access_not_checked),
        action = stringResource(action),
        busy = isBusy,
        onAction = onAction,
    )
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
