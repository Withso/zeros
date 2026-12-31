package build.zeros.composer.over

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.widget.photopicker.EmbeddedPhotoPickerProvider
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import build.zeros.composer.ComposerActions
import build.zeros.composer.ComposerLook
import build.zeros.composer.ComposerState
import build.zeros.composer.LocalField
import build.zeros.composer.Over
import build.zeros.composer.R
import build.zeros.composer.intake.IntakeWindows
import build.zeros.composer.intake.PhotoPanel
import build.zeros.composer.intake.hasPhotoPanel
import build.zeros.composer.intake.rememberIntakeWindows
import build.zeros.core.composer.AttachmentPolicy
import build.zeros.core.composer.ConnectedTool
import build.zeros.core.composer.pillAt
import build.zeros.design.ZerosMenu
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosMenuLine

/**
 * The menus, sheets and windows of the field, over the whole screen. The place for them is above everything else of the
 * chat, see [ComposerState.isCovered].
 */
@Composable
public fun ComposerOver(
    look: ComposerLook,
    state: ComposerState,
    actions: ComposerActions,
    chats: AddableChats = AddableChats(),
    /** Null for Android's own, see [PhotoPanel]. */
    photoWindow: EmbeddedPhotoPickerProvider? = null,
    onSignIn: ((ConnectedTool) -> Unit)? = null,
) {
    val windows = rememberIntakeWindows { actions.add(it) }
    val over = state.over
    val isGone =
        when (over) {
            is Over.OnTile -> look.tiles.none { it.id == over.id }
            is Over.Text -> look.tiles.none { it.id == over.id }
            is Over.OnPill -> state.words.words.pillAt(over.index) == null
            else -> false
        }
    // Such as with a message that waited for its files and went.
    LaunchedEffect(isGone) { if (isGone) state.over = null }
    PlusMenu(look, state, actions, windows)
    AgentMenu(look.agent, state, actions)
    ModeMenu(look.agent, state, actions)
    TileMenu(look, state, actions)
    PillMenu(state, actions)
    val reference = over as? Over.Reference
    ReferenceSheet(reference, onClose = {
        if (reference?.wasWriting == true) state.write() else state.over = null
    }) {
        actions.open(it)
        state.over = null
    }
    AddChatSheet(over is Over.Chats, chats, onAdd = {
        state.over = null
        actions.addChats(it)
    }) { state.over = null }
    TextSheet(look.tiles.firstOrNull { it.id == (over as? Over.Text)?.id }) { state.over = null }
    OpenedPicture(look.tiles, (over as? Over.Picture)?.id, actions::remove) { state.over = it?.let(Over::Picture) }
    RaisePhotos(state)
    val isRisen by remember(state) { derivedStateOf { state.rise.value > 0 } }
    // The last one as it goes down.
    var isWhole by remember(state) { mutableStateOf(false) }
    if (over is Over.Photos) isWhole = over.isWhole
    if (over is Over.Photos || isRisen) {
        PhotoSheet(
            isOpen = over is Over.Photos,
            isWhole = isWhole,
            rise = state.rise::value,
            chosen = look.photos,
            most = AttachmentPolicy.MAX_COUNT,
            windows = windows,
            actions = actions,
            provider = photoWindow,
            onWhole = { state.over = Over.Photos(it) },
            onClose = { state.over = null },
        )
    }
    ToolsSheet(over is Over.Tools, look.tools, actions::switch, actions::loadTools, onClose = {
        state.over = null
    }, onSignIn = onSignIn)
    ContextSheet(over is Over.Context, look.context, actions::compact, onClose = { state.over = null })
    DropGlass(state.drop)
    if (look.takesLong) AskForNotice()
}

/** Android asks by itself at most twice, and the upload goes on in any case. */
@Composable
private fun AskForNotice() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    val context = LocalContext.current
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
    LaunchedEffect(Unit) {
        val right = Manifest.permission.POST_NOTIFICATIONS
        if (context.checkSelfPermission(right) != PackageManager.PERMISSION_GRANTED) ask.launch(right)
    }
}

/** The first three bring something from the phone. The last three are the same as typing @, # and /. */
@Composable
private fun PlusMenu(
    look: ComposerLook,
    state: ComposerState,
    actions: ComposerActions,
    windows: IntakeWindows,
) {
    val name = stringResource(R.string.composer_add)

    fun open(window: IntakeWindows.() -> Boolean) {
        state.over = null
        if (!windows.window()) actions.missApp()
    }

    fun type(sign: String) {
        state.words.show(state.words.edited.startWord(sign))
        state.write()
    }
    ZerosMenu(
        page = Over.Plus.takeIf { state.over == Over.Plus },
        name = { name },
        onPage = { state.over = it },
        anchor = state.plusMenu,
        hasChecks = { false },
    ) {
        ZerosMenuItem(
            stringResource(R.string.composer_add_photos),
            { if (hasPhotoPanel) state.over = Over.Photos() else open { photos() } },
            icon = R.drawable.ic_composer_photos,
        )
        if (windows.hasCamera) {
            ZerosMenuItem(
                stringResource(R.string.composer_add_camera),
                { open { camera() } },
                icon = R.drawable.ic_composer_camera,
            )
        }
        ZerosMenuItem(
            stringResource(R.string.composer_add_files),
            { open { files() } },
            icon = R.drawable.ic_composer_folder,
        )
        if (actions is LocalField) return@ZerosMenu
        ZerosMenuLine()
        ZerosMenuItem(
            stringResource(R.string.composer_add_chat),
            { state.over = Over.Chats },
            icon = R.drawable.ic_composer_chat,
        )
        ZerosMenuItem(
            stringResource(R.string.composer_add_file),
            { type("@") },
            icon = R.drawable.ic_composer_file,
        )
        ZerosMenuItem(
            stringResource(R.string.composer_add_pull_request),
            { type("#") },
            icon = R.drawable.ic_composer_pull_request,
        )
        ZerosMenuItem(
            stringResource(R.string.composer_add_command),
            { type("/") },
            icon = R.drawable.ic_composer_book,
        )
        if (state.isModeInMenu && look.agent.choice != null) {
            ZerosMenuLine()
            ModeRows(look.agent, state, actions)
        }
    }
}

@Composable
private fun TileMenu(
    look: ComposerLook,
    state: ComposerState,
    actions: ComposerActions,
) {
    val resources = LocalResources.current
    ZerosMenu(
        page = look.tiles.firstOrNull { state.over == Over.OnTile(it.id) },
        name = { resources.nameOf(it.content) },
        onPage = { state.over = null },
        anchor = state.tileMenu,
        hasChecks = { false },
    ) { tile -> TileRows(tile, state, actions) }
}
