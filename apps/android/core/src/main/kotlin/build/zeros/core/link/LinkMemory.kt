package build.zeros.core.link

import build.zeros.core.composer.isCommands

/** What the workspace said on this connection that is still true, for a screen that comes later. */
internal class LinkMemory {
    private var ready: LinkFrame? = null
    private val sessions = LinkedHashMap<String, LinkFrame>()
    private val commands = LinkedHashMap<String, LinkFrame>()
    private val turns = LinkedHashMap<String, LinkFrame>()
    private val asks = LinkedHashMap<String, LinkFrame>()

    val frames: List<LinkFrame> get() =
        listOfNotNull(ready) + sessions.values + commands.values + turns.values +
            asks.values

    fun note(frame: LinkFrame) {
        when (frame.type) {
            LinkProtocol.READY -> {
                clear()
                ready = frame
            }

            LinkProtocol.LOADED, LinkFrame.NOT_LOADED -> {
                frame.fields.text("chatId")?.let { sessions[it] = frame }
            }

            LinkProtocol.UPDATE -> {
                val update = frame.update
                if (update?.text("sessionUpdate") == "turn_state") {
                    val id = frame.fields.text("chatId") ?: return
                    if (update.text("state") == "running") turns[id] = frame else turns.remove(id)
                }
                if (frame.isCommands) frame.fields.text("chatId")?.let { commands[it] = frame }
            }

            in LinkProtocol.asks -> {
                frame.askId?.let { asks[it] = frame }
            }

            in LinkProtocol.settled -> {
                frame.askId?.let(asks::remove)
            }
        }
    }

    fun forget(chatId: String) {
        sessions -= chatId
    }

    fun clear() {
        ready = null
        sessions.clear()
        commands.clear()
        turns.clear()
        asks.clear()
    }

    private val LinkFrame.askId: String? get() = fields.text("questionId") ?: fields.text("permissionId")
}
