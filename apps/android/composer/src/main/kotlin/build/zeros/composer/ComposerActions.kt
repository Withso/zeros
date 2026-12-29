package build.zeros.composer

import android.net.Uri
import build.zeros.composer.intake.Received
import build.zeros.composer.intake.Source
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.CommandTab
import build.zeros.core.composer.ConnectedTool
import build.zeros.core.composer.Pill
import build.zeros.core.composer.Suggestion
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent

/** What a person can do in and around the message field. */
public interface ComposerActions {
    /** The message, or the change of one that waits. Also the loader in the place of Send, which then stops waiting. */
    public fun send()

    /** An insertion from the keyboard, including paste and dictated words. */
    public fun inserted()

    public fun stopAgent()

    /** The message that waits stays as it was. */
    public fun stopChanging()

    /** Pictures, films and files, in their order. */
    public fun add(sources: List<Source>)

    public fun addChats(chats: List<TileContent.Chat>)

    /** From the clipboard, the keyboard or another app. */
    public fun take(received: Received)

    /** Tapped a second time in the photos of the phone. */
    public fun takeOut(photos: List<Uri>)

    public fun remove(tileId: String)

    /** Brings back the tile that was taken away last. */
    public fun undoRemove()

    public fun move(
        tileId: String,
        index: Int,
    )

    public fun retry(tileId: String)

    /** Why this tile can't go along. */
    public fun explain(tile: Tile)

    /** A film becomes a few pictures of itself. */
    public fun useAsPictures(tileId: String)

    /** The place a quote, a comment or a chat comes from, or a file in the app that shows it. */
    public fun open(content: TileContent)

    public fun open(pill: Pill)

    public fun pick(row: Suggestion)

    public fun show(tab: CommandTab)

    public fun loadListAgain()

    public suspend fun sizes(visible: List<String>): Map<String, Long> = emptyMap()

    /** Without the workspace there are no files and skills to list. */
    public fun startWorkspace()

    public fun closeList()

    public fun choose(choice: AgentChoice)

    /** The agent reads and plans, and changes nothing. */
    public fun choosePlan(isOn: Boolean)

    public fun chooseFast(isOn: Boolean)

    public fun loadAgents()

    /** Reads again what the agent may use. */
    public fun loadTools()

    public fun switch(
        tool: ConnectedTool,
        isOn: Boolean,
    )

    /** The agent sums up what was said, which makes room. */
    public fun compact()

    public fun closeProblem()

    /** This phone has no app for what was asked. */
    public fun missApp()
}
