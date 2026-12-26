import Foundation

/// Turns what a step was asked to do into what it did and what it does: "Run the iPhone tests" into "Ran the iPhone
/// tests" and "Running the iPhone tests". Agents write a command's description as an order, and the chat tells a story.
nonisolated enum SessionVerbs {
    struct Forms: Equatable, Sendable {
        let done: String
        let doing: String
    }

    /// Nil when the words don't begin with a verb known here, such as a name or another language: then they stay as they are.
    static func tell(_ order: String) -> Forms? {
        var words = order.split(separator: " ", omittingEmptySubsequences: true).map(String.init)
        guard let first = words.first, let verb = forms[key(first)] else { return nil }
        var doing = words
        words[0] = capital(verb.done)
        doing[0] = capital(verb.doing)
        // "Install the packages and run the tests" has a second order in it.
        for index in words.indices.dropFirst() where index + 1 < words.count {
            let joins = ["and", "then"].contains(words[index].lowercased())
            guard joins, let next = forms[key(words[index + 1])], index == 1 || clear.contains(key(words[index + 1])) else { continue }
            words[index + 1] = next.done
            doing[index + 1] = next.doing
        }
        return Forms(done: words.joined(separator: " "), doing: doing.joined(separator: " "))
    }

    private static func key(_ word: String) -> String { word.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ",.:;")) }

    private static func capital(_ word: String) -> String { word.prefix(1).uppercased() + word.dropFirst() }

    /// Verbs that are rarely a thing, so that "find the build and test files" isn't told as two orders.
    private static let clear: Set<String> = [
        "run", "install", "verify", "show", "find", "create", "start", "stop", "remove", "delete", "restart", "get", "confirm",
        "add", "make", "write", "read", "fetch", "apply", "generate", "compare", "inspect", "close", "open", "push", "commit",
    ]

    private static let irregular = """
        run ran running|find found finding|build built building|rebuild rebuilt rebuilding|make made making|get got getting|\
        read read reading|write wrote writing|rewrite rewrote rewriting|take took taking|show showed showing|see saw seeing|\
        set set setting|reset reset resetting|put put putting|cut cut cutting|send sent sending|begin began beginning|\
        go went going|do did doing|keep kept keeping|bring brought bringing|give gave giving|undo undid undoing|\
        rerun reran rerunning|let let letting|hide hid hiding|split split splitting|try tried trying|verify verified verifying|\
        copy copied copying|apply applied applying|identify identified identifying|modify modified modifying|\
        simplify simplified simplifying|tidy tidied tidying|query queried querying|retry retried retrying|\
        stop stopped stopping|grep searched searching|plan planned planning|scan scanned scanning|commit committed committing|\
        submit submitted submitting|map mapped mapping|drop dropped dropping|strip stripped stripping|trim trimmed trimming|\
        wrap wrapped wrapping|zip zipped zipping|unzip unzipped unzipping|pin pinned pinning|debug debugged debugging|\
        swap swapped swapping|kill stopped stopping|sum summed summing|view viewed viewing|\
        log logged logging|format formatted formatting|sleep slept sleeping
        """

    private static let regular = """
        add analyze archive ask attach audit backup benchmark boot bump calculate call capture change check clean clear clone close \
        collect combine commence compare compile complete compress compute configure confirm connect convert correct count \
        crawl create decode define delete deploy detect determine diff disable display download draft dump echo edit enable encode \
        ensure enumerate estimate evaluate examine execute expand explain explore export extract fetch fill filter finish fix \
        flash follow force gather generate group handle help import improve include index initialize inspect install \
        investigate join kick launch lint list load locate lock look mark measure merge migrate mock monitor mount move note \
        obtain open optimize order pack parse pass patch pause perform ping poll post prepare preview print probe process \
        produce profile prune publish pull push raise rebase receive record redirect redraw reduce refactor refresh register \
        reinstall release reload remove rename render repair replace replay report reproduce request resolve restart restore \
        resume retrieve return review revert roll sample save screenshot search select serve sign simulate sketch sort stage \
        start stash store subscribe switch sync synchronize tag test toggle touch trace track train trigger truncate turn \
        type uninstall unlock unpack update upgrade upload use validate visit wait walk warm watch work
        """

    /// By the order, and by the words that already tell it.
    private static let forms: [String: Forms] = {
        var forms: [String: Forms] = [:]
        func add(_ verb: String, _ told: Forms) {
            forms[verb] = told
            for word in [told.done, told.doing] where forms[word] == nil { forms[word] = told }
        }
        for line in irregular.split(separator: "|") {
            let parts = line.split(separator: " ").map(String.init)
            if parts.count == 3 { add(parts[0], Forms(done: parts[1], doing: parts[2])) }
        }
        for verb in regular.split(separator: " ").map(String.init) {
            let stem = verb.hasSuffix("e") ? String(verb.dropLast()) : verb
            add(verb, Forms(done: stem + "ed", doing: stem + "ing"))
        }
        return forms
    }()
}
