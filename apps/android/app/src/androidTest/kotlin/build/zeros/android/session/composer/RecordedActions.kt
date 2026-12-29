package build.zeros.android.session.composer

import android.net.Uri
import build.zeros.composer.ComposerActions
import build.zeros.composer.intake.Received
import build.zeros.composer.intake.Source
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.CommandTab
import build.zeros.core.composer.ConnectedTool
import build.zeros.core.composer.Pill
import build.zeros.core.composer.Suggestion
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent

/** Writes down what a person did. */
internal class RecordedActions : ComposerActions {
    val done = mutableListOf<String>()

    var insertions = 0

    override fun inserted() {
        insertions++
    }

    override fun send() = note("send")

    override fun stopAgent() = note("stop")

    override fun stopChanging() = note("stop changing")

    override fun add(sources: List<Source>) = note("add ${sources.size}")

    override fun addChats(chats: List<TileContent.Chat>) = note("add chats ${chats.joinToString { it.title }}")

    override fun take(received: Received) = note("take ${received.files.size} ${received.text.orEmpty()}".trim())

    override fun takeOut(photos: List<Uri>) = note("take out ${photos.size}")

    override fun remove(tileId: String) = note("remove $tileId")

    override fun undoRemove() = note("undo")

    override fun move(
        tileId: String,
        index: Int,
    ) = note("move $tileId to $index")

    override fun retry(tileId: String) = note("retry $tileId")

    override fun explain(tile: Tile) = note("explain ${tile.id}")

    override fun useAsPictures(tileId: String) = note("pictures of $tileId")

    override fun open(content: TileContent) = note("open $content")

    override fun open(pill: Pill) = note("open $pill")

    override fun pick(row: Suggestion) = note("pick ${row.title.text}")

    override fun show(tab: CommandTab) = note("show $tab")

    override fun loadListAgain() = note("load the list")

    override fun startWorkspace() = note("start the workspace")

    override fun closeList() = note("close the list")

    override fun choose(choice: AgentChoice) = note("choose ${choice.agent} ${choice.model} ${choice.effort}")

    override fun choosePlan(isOn: Boolean) = note("plan $isOn")

    override fun chooseFast(isOn: Boolean) = note("fast $isOn")

    override fun loadAgents() = note("load agents")

    override fun loadTools() = note("load tools")

    override fun switch(
        tool: ConnectedTool,
        isOn: Boolean,
    ) = note("${tool.id} $isOn")

    override fun compact() = note("compact")

    override fun closeProblem() = note("close the problem")

    override fun missApp() = note("no app")

    private fun note(what: String) {
        done += what
    }
}
