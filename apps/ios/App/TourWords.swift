#if DEBUG
import Foundation

/// Only on the tour's branch: other names for everything a person names, to see where they break the screens.
nonisolated enum TourWords {
    private static let mode = ProcessInfo.processInfo.environment["TOUR_WORDS"] ?? ""
    static let many = mode == "many"

    private static let long: [(String, String)] = [
        ("iOS native redesign", "Reconcile the incremental workspace snapshot importer with every upstream change"),
        ("Parity executor", "Grundstücksverkehrsgenehmigungszuständigkeitsübertragungsverordnung prüfen"),
        ("iOS app coordinator", "Donaudampfschifffahrtselektrizitätenhauptbetriebswerkbauunterbeamtengesellschaft"),
        ("Recently revisited", "Überarbeitung der Benachrichtigungseinstellungen für Organisationsmitglieder"),
        ("Palette export", "Export the whole palette with every semantic alias as design tokens for three platforms"),
        ("Bedrock PR review", "Review-the-very-long-pull-request-without-a-single-space-in-its-generated-title"),
        ("example/zeros", "international-example-organization/design-system-documentation-and-migration-tools"),
        ("example/project", "international-example-organization/design-system-documentation-and-migration-tools"),
        ("example/notes", "example/the-notebook-of-everything-that-was-ever-decided-in-this-project"),
        ("Example organization", "Internationale Gesellschaft für außergewöhnlich lange Namen und Partner mbH"),
        ("Working rows", "Use one shared clock for every working row on Home, in Search and in the list of chats"),
        ("Bottom bar", "Die Leiste am unteren Rand auf kleinen Geräten und im Querformat überprüfen"),
        ("Search field", "Suchfeldbeschriftungsausrichtung"),
        ("how does the run stream loader work on iOS?", "https://example.invalid/a/very/long/address/without/any/space/that/has/to/break/somewhere?query=0123456789012345678901234567890123456789"),
        ("Use the Run stream for working rows", "Use the Run stream for all working rows on Home, in Search, in the list of chats and in every popup that shows one"),
        ("ios-native-redesign", "ada/reconcile-the-incremental-workspace-snapshot-importer-with-every-upstream-change-2027-01-02"),
        ("apps/ios/App/Design/ActivityLead.swift", "apps/ios/App/Design/Components/Indicators/ActivityLeadWithAnUnusuallyLongFileNameForTheList.swift"),
        ("Opus 5.5", "Opus 5.5 with a name that is much longer than usual"),
    ]

    private static let script: [(String, String)] = [
        ("iOS native redesign", "إعادة تصميم واجهة التطبيق بالكامل"),
        ("Parity executor", "कार्यस्थान की पुनर्स्थापना और समीक्षा"),
        ("iOS app coordinator", "🚀🔥 Launch ✨👩‍👩‍👧‍👦🏳️‍🌈"),
        ("Recently revisited", "पुनरीक्षित कार्यस्थान"),
        ("Palette export", "导出完整的调色板和所有别名"),
        ("Bedrock PR review", "مراجعة طلب السحب #41 (iOS)"),
        ("Claude context size", "ขนาดบริบททั้งหมดที่ใช้"),
        ("Docs cleanup", "Ứng dụng tiếng Việt: dọn tài liệu"),
        ("Example organization", "संगठन का उदाहरण 🏢"),
        ("Working rows", "صفوف العمل"),
        ("Bottom bar", "निचली पट्टी"),
        ("Search field", "検索フィールド"),
        ("how does the run stream loader work on iOS?", "كيف يعمل مؤشر التحميل على iOS؟ أريد شرحاً مفصلاً 🙏"),
        ("use the run stream loader for working rows, and match the timing of the Mac", "कृपया कार्य पंक्तियों के लिए वही लोडर उपयोग करें और समय Mac जैसा रखें"),
        ("already draws it, with the same pattern and timing as the Mac:", "يرسمه بالفعل بنفس النمط والتوقيت كما في Mac، ولا حاجة إلى تغيير أي شيء آخر:"),
        ("Use the Run stream for working rows", "استخدام مؤشر التشغيل للصفوف العاملة"),
    ]

    private static let none: [(String, String)] = [
        ("iOS native redesign", ""), ("Parity executor", " "), ("iOS app coordinator", ""), ("Recently revisited", ""),
        ("Example organization", ""), ("Working rows", ""), ("Bottom bar", ""), ("Use the Run stream for working rows", ""),
    ]

    static func change(_ data: Data) -> Data {
        let table = switch mode { case "long": long; case "script": script; case "none": none; default: [(String, String)]() }
        guard !table.isEmpty else { return data }
        // Keys of the fixtures themselves, such as a repository that is asked for, are changed with them.
        var text = String(decoding: data, as: UTF8.self).replacing("\\/", with: "/")
        for (old, new) in table { text = text.replacing(old, with: new) }
        return Data(text.utf8)
    }
}
#endif
