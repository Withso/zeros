package build.zeros.composer.intake

/** What may go into a message. The app gives the rules it shares with the Mac. */
public class IntakeRules(
    /** No byte more than this is ever copied. */
    public val mostBytes: Long,
    /**
     * By the name and the kind of a file. The name is empty while the file is only held over the chat, because Android
     * tells it after the drop.
     */
    public val allows: (name: String, mimeType: String) -> Boolean,
)
