#if DEBUG
import Foundation

/// `-fixture-long-names`: the names a person gives are as long as they can get, to see that every screen keeps its form.
nonisolated enum FixtureLongNames {
    private static let isOn = ProcessInfo.processInfo.arguments.contains("-fixture-long-names")
    private static let names = [
        ("example/zeros", "international-example-organization/design-system-documentation-and-migration-tools"),
        ("example/project", "international-example-organization/design-system-documentation-and-migration-tools"),
        ("Example organization", "Internationale Gesellschaft für außergewöhnlich lange Namen und Partner mbH"),
        ("Opus 5.5", "Opus 5.5 with a name that is much longer than usual and goes on"),
    ]

    static func put(_ answer: Data) -> Data {
        guard isOn else { return answer }
        var text = String(decoding: answer, as: UTF8.self).replacing("\\/", with: "/")
        for (short, long) in names { text = text.replacing(short, with: long) }
        return Data(text.utf8)
    }
}
#endif
