package build.zeros.core.link

import build.zeros.core.composer.isCommands

/** What the workspace said on this connection that is still true, for a screen that comes later. */
internal class LinkMemory {
    var ready: LinkFrame? = null
        private set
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
                frame.fields.text("chatId")?.let {
                    sessions[it] = frame
                    turns -= it
                }
            }

            LinkProtocol.UPDATE -> {
                val chat = frame.fields.text("chatId") ?: return
                if (frame.isCommands) commands[chat] = frame
                if (frame.update?.text("sessionUpdate") == "turn_state") noteTurn(chat, frame)
            }

            in LinkProtocol.asks -> {
                frame.askId?.let { asks[it] = frame }
            }

            in LinkProtocol.settled -> {
                frame.askId?.let(asks::remove)
            }
        }
    }

    /** The end of an older turn can arrive after a new one has begun. */
    private fun noteTurn(
        chat: String,
        frame: LinkFrame,
    ) {
        val update = frame.update ?: return
        val id = update.text("turnId") ?: return
        val previous = turns[chat]?.update?.text("turnId")
        val running = update.text("state") == "running"
        if (!running && previous != id) return
        if (previous != null && (!running || previous != id)) {
            asks.values.removeAll { it.fields.text("chatId") == chat }
        }
        if (running) turns[chat] = frame else turns -= chat
    }

    fun forget(chatId: String) {
        sessions -= chatId
        turns -= chatId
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
