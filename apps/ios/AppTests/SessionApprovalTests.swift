import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// An approval as it arrives over the bridge. `request` is the frame's own JSON, without the names every request has.
private func approval(_ request: String) throws -> LiveApproval {
    var body = try #require(try JSONSerialization.jsonObject(with: Data(request.utf8)) as? [String: Any])
    body["sessionId"] = "exec-1"
    let frame: [String: Any] = ["type": "AGENT_PERMISSION_REQUEST", "chatId": "chat-1", "permissionId": "ask-1", "request": body]
    guard case .ask(.approval(let approval)) = try BridgeServerFrame.parse(JSONSerialization.data(withJSONObject: frame)) else {
        throw CocoaError(.coderInvalidValue)
    }
    return approval
}

private func fields(_ json: String) throws -> [String: CloudJSONValue] {
    try JSONDecoder().decode([String: CloudJSONValue].self, from: Data(json.utf8))
}

/// Claude's options in the cloud, with and without the ones that hold for longer.
private let once = #"""
[{"optionId":"allow_once","name":"Allow once","kind":"allow_once"},
 {"optionId":"reject_once","name":"Deny","kind":"reject_once"}]
"""#
private let claude = #"""
[{"optionId":"allow_once","name":"Allow once","kind":"allow_once"},
 {"optionId":"allow_always","name":"Allow for this chat","kind":"allow_always"},
 {"optionId":"allow_project","name":"Allow for this workspace: pnpm agent:merge *","kind":"allow_always_project"},
 {"optionId":"reject_once","name":"Deny","kind":"reject_once"}]
"""#

@MainActor struct SessionApprovalTests {
    @Test func aCommandSaysWhatRunsAndWhere() throws {
        let ask = try approval(#"""
        {"toolCall":{"title":"Bash","kind":"other","rawInput":{"command":"pnpm agent:merge 1598",
         "description":"It merges pull request #1598 into main."}},"options":\#(claude)}
        """#)
        let face = SessionApprovalFace(ask, workspace: "zeros")
        #expect(face.title == "Do you want to run this command?")
        #expect(face.subject == .box("pnpm agent:merge 1598") && face.line == "pnpm agent:merge 1598")
        #expect(face.note == "In zeros. It merges pull request #1598 into main.")
        #expect(face.deny?.option.id == "reject_once" && face.deny?.name == nil && face.allow?.option.id == "allow_once")
        #expect(face.ways.map(\.kind) == [.chat("Allow all commands in this chat"), .project("Allow for this workspace: pnpm agent:merge *")] && face.rules.isEmpty && face.own.isEmpty)
        // Without the workspace's name only the agent's own words are left.
        #expect(SessionApprovalFace(ask).note == "It merges pull request #1598 into main.")
    }

    @Test func aCommandSaysTheFolderItRunsIn() throws {
        func note(_ folder: String) throws -> String? {
            let ask = try approval(#"""
            {"toolCall":{"title":"Shell","kind":"execute","rawInput":{"command":"ls","cwd":"\#(folder)"}},"options":\#(once)}
            """#)
            return SessionApprovalFace(ask, workspace: "zeros").note
        }
        #expect(try note("/home/user/zeros-labs/zeros") == "In zeros")
        #expect(try note("/home/user/zeros-labs/zeros/apps/ios") == "In zeros/apps/ios")
        #expect(try note("/home/user/other/place") == "In ~/other/place")
        #expect(try note("/tmp") == "In /tmp")
    }

    /// Codex names its own rules. "Cancel" ends the turn and so never reads as "Deny", and every option stands on the card once.
    @Test func codexRulesKeepTheirNames() throws {
        let ask = try approval(#"""
        {"toolCall":{"title":"Run: pnpm test:ios --only a","kind":"execute","rawInput":{"approvalKind":"command",
          "command":"pnpm test:ios --only a","cwd":"/home/user/zeros-labs/zeros","reason":"Check the change",
          "availableDecisions":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["pnpm","test:ios"]}},
            {"applyNetworkPolicyAmendment":{"network_policy_amendment":{"host":"npmjs.org","action":"allow"}}},"cancel"]}},
         "options":[{"optionId":"accept","name":"Approve once","kind":"allow_once"},
          {"optionId":"acceptWithExecpolicyAmendment:1","name":"Approve and remember command rule: pnpm test:ios","kind":"allow_always"},
          {"optionId":"applyNetworkPolicyAmendment:2","name":"Approve and allow npmjs.org","kind":"allow_always"},
          {"optionId":"cancel","name":"Cancel","kind":"reject_always"}],
         "useOptionNames":true,"allowLocalPolicies":false,"contextItems":["Network · https://npmjs.org","Write · /home/user/.cache/x"]}
        """#)
        let face = SessionApprovalFace(ask, workspace: "zeros")
        #expect(face.deny?.name == "Cancel" && face.deny?.option.id == "cancel")
        #expect(face.ways.isEmpty)
        #expect(face.rules.map(\.kind) == [.command("pnpm test:ios"), .other])
        #expect(face.rules.map(\.id) == ["acceptWithExecpolicyAmendment:1", "applyNetworkPolicyAmendment:2"])
        #expect(face.facts == ["Network: https://npmjs.org", "Write: ~/.cache/x"])
        #expect(face.note == "In zeros. Check the change")
    }

    /// Blocking a host for good is never the card's plain "no".
    @Test func theCardsNoOnlyEndsThisCall() throws {
        let ask = try approval(#"""
        {"toolCall":{"title":"Run: x","kind":"execute","rawInput":{"command":"x"}},"allowLocalPolicies":false,
         "options":[{"optionId":"accept","name":"Approve once","kind":"allow_once"},
          {"optionId":"applyNetworkPolicyAmendment:1","name":"Deny and block a.example","kind":"reject_always"},
          {"optionId":"cancel","name":"Cancel","kind":"reject_always"}]}
        """#)
        let face = SessionApprovalFace(ask)
        #expect(face.deny?.option.id == "cancel" && face.rules.map(\.id) == ["applyNetworkPolicyAmendment:1"])
    }

    @Test func onlyTheProvidersOwnOptionsBecomeTheButtons() throws {
        let cancel = try approval(#"""
        {"toolCall":{"title":"Run shell command","kind":"execute","rawInput":{}},
         "options":[{"optionId":"cancel","name":"Cancel unsupported approval","kind":"reject_always"}]}
        """#)
        let face = SessionApprovalFace(cancel)
        #expect(face.own.map(\.name) == ["Cancel unsupported approval"] && face.deny == nil && face.allow == nil && face.answerable)
        #expect(face.subject == .box("Run shell command"))
        let strange = try approval(#"{"toolCall":{"title":"X"},"options":[{"optionId":"a","name":"Later","kind":"wait"}]}"#)
        #expect(SessionApprovalFace(strange).own.map(\.name) == ["Later"])
        // An ask that is asked every time, with only a lasting yes: nothing the phone may send.
        let none = try approval(#"""
        {"toolCall":{"title":"X"},"requiresExplicitApproval":true,"options":[{"optionId":"a","name":"Always","kind":"allow_always"}]}
        """#)
        #expect(!SessionApprovalFace(none).answerable)
    }

    @Test func anAskMadeEveryTimeOffersOnlyOnce() throws {
        let body = #""toolCall":{"title":"Bash","rawInput":{"command":"x"}},"options":\#(claude),"requiresExplicitApproval":true"#
        let face = SessionApprovalFace(try approval("{\(body)}"))
        #expect(face.ways.isEmpty && face.rules.isEmpty && face.allow != nil && face.deny != nil)
        let kept = SessionApprovalFace(try approval("{\(body),\"offersAlways\":true}"))
        #expect(kept.ways.isEmpty && kept.rules.map(\.id) == ["allow_always"] && kept.rules.map(\.kind) == [.other])
    }

    @Test func writeAccessOutsideIsGivenOnce() throws {
        let ask = try approval(#"""
        {"title":"Do you want to allow write access outside the workspace?","contextItems":["Write · ../../Library/Xcode"],
         "toolCall":{"title":"Run: x","kind":"execute","rawInput":{"command":"x","cwd":"/home/user/zeros-labs/zeros",
          "codexWriteAccessPath":"../../Library/Xcode","reason":"The tests keep their result there."}},
         "options":[{"optionId":"accept","name":"Approve once","kind":"allow_once"},
          {"optionId":"acceptForSession","name":"Approve for session","kind":"allow_always"},
          {"optionId":"decline","name":"Decline","kind":"reject_once"},{"optionId":"cancel","name":"Cancel","kind":"reject_always"}]}
        """#)
        let face = SessionApprovalFace(ask, workspace: "zeros")
        #expect(face.subject == .box("~/Library/Xcode") && face.facts.isEmpty)
        #expect(face.note == "The tests keep their result there.")
        #expect(face.deny?.option.id == "decline" && face.allow?.option.id == "accept")
        #expect(face.ways.isEmpty && face.rules.isEmpty)
    }

    @Test func aConnectedToolShowsItsValues() throws {
        let ask = try approval(#"""
        {"toolCall":{"title":"mcp__Linear_0123456789abcdef0123456789abcdef__create_issue","kind":"other","rawInput":{
          "description":"The row in Search still uses the old loader. Use the same view as Home.","issue_title":"Old loader in Search",
          "team":"iPhone","labels":["ios",2],"priority":2,"urgent":true,"parent":null}},"options":\#(claude)}
        """#)
        let face = SessionApprovalFace(ask, workspace: "zeros")
        #expect(face.title == "Linear wants to use “Create issue”")
        #expect(face.note == nil && face.line == nil)
        guard case .values(let values) = face.subject else { Issue.record("no values"); return }
        #expect(values.map(\.name) == ["Issue title", "Labels", "Parent", "Priority", "Team", "Urgent", "Description"])
        #expect(values.map(\.text).prefix(6) == ["Old loader in Search", #"["ios",2]"#, "null", "2", "iPhone", "true"])
    }

    /// A tool set to Ask is asked by Zeros itself: its own title wins, and the tool's name isn't said twice.
    @Test func aToolSetToAskKeepsTheWorkspacesWords() throws {
        let ask = try approval(#"""
        {"title":"Linear wants to create an issue","contextItems":["create_issue","Can make changes"],"allowLocalPolicies":false,
         "toolCall":{"title":"create_issue","kind":"other","rawInput":{"title":"A"}},
         "mcpTool":{"server":"Linear","tool":"create_issue","readOnly":false,"account":"ada@acme.example"},
         "options":[{"optionId":"allow_once","name":"Allow once","kind":"allow_once"},
          {"optionId":"allow_always","name":"Always allow","kind":"allow_always"},{"optionId":"deny","name":"Deny","kind":"reject_once"}]}
        """#)
        let face = SessionApprovalFace(ask)
        #expect(face.title == "Linear wants to create an issue")
        #expect(face.facts == ["Can make changes", "As ada@acme.example"])
        #expect(face.rules.map(\.option.name) == ["Always allow"] && face.ways.isEmpty)
        #expect(ChatAllowances.Rule(ask, agent: "claude") == nil)
    }

    @Test func toolNamesReadAsWords() {
        #expect(SessionConnectedTool.words("create_issue") == "Create issue")
        #expect(SessionConnectedTool.words("createIssue") == "Create issue")
        #expect(SessionConnectedTool.words("get-GitHub_PR") == "Get GitHub PR")
        #expect(SessionConnectedTool.words("List Linear teams") == "List Linear teams")
    }

    @Test func otherToolsSayTheirAddressOrPath() throws {
        let page = SessionApprovalFace(try approval(#"""
        {"toolCall":{"title":"WebFetch","kind":"other","rawInput":{"url":"https://a.example/b","prompt":"Read it"}},"options":\#(claude)}
        """#))
        #expect(page.title == "Do you want to allow this action?")
        #expect(page.subject == .box("https://a.example/b") && page.note == "WebFetch")
        let file = SessionApprovalFace(try approval(#"""
        {"toolCall":{"title":"Read","kind":"other","rawInput":{"file_path":"/home/user/zeros-labs/zeros/a/b.swift"}},"options":\#(claude)}
        """#), workspace: "zeros")
        #expect(file.subject == .box("a/b.swift") && file.note == "Read")
        let access = SessionApprovalFace(try approval(#"""
        {"toolCall":{"title":"Permission: install","kind":"switch_mode","rawInput":{"permissions":{"network":{"enabled":true}},
          "reason":"install"}},"options":\#(once)}
        """#))
        #expect(access.subject == .values([SessionCallValue(id: "permissions", name: "Permissions", text: #"{"network":{"enabled":true}}"#)]))
        #expect(access.note == "install")
        let words = SessionApprovalFace(try approval(#"{"text":"Everything it does","toolCall":{"title":"Workflow"},"options":\#(once)}"#))
        #expect(words.subject == .box("Everything it does") && words.note == nil)
    }

    @Test func claudesEditShowsItsLines() throws {
        let ask = try approval(#"""
        {"toolCall":{"title":"Edit","kind":"other","rawInput":{"file_path":"/home/user/zeros-labs/zeros/App/Lead.swift",
          "old_string":"a\nb\nc","new_string":"a\nB\nBB\nc"}},"options":[{"optionId":"allow_once","name":"Allow once","kind":"allow_once"},
          {"optionId":"allow_always","name":"Allow for this chat","kind":"allow_always"},
          {"optionId":"allow_project","name":"Allow all edits in this workspace","kind":"allow_always_project"},
          {"optionId":"reject_once","name":"Deny","kind":"reject_once"}]}
        """#)
        let face = SessionApprovalFace(ask, workspace: "zeros")
        #expect(face.title == "Do you want to apply this change?" && face.line == "Lead.swift")
        // It reaches further than this one edit, so its own name stays.
        #expect(face.ways.map(\.kind) == [.chat("Allow for this chat"), .project("Allow all edits in this workspace")])
        guard case .files(let preview) = face.subject, let file = preview.files.first else { Issue.record("no file"); return }
        #expect(preview.files.count == 1 && file.path == "App/Lead.swift")
        let lines = try #require(SessionFileLines(file.source))
        #expect(lines.added == 2 && lines.removed == 1 && lines.more == 0)
        #expect(lines.lines.map(\.text) == ["a", "b", "B", "BB", "c"])
        #expect(lines.lines.map(\.change) == [.context, .removed, .added, .added, .context])
    }

    @Test func everyShapeOfAnEditIsRead() throws {
        func lines(_ title: String, _ input: String) throws -> SessionFileLines? {
            let ask = try approval(#"{"toolCall":{"title":"\#(title)","rawInput":\#(input)},"options":\#(once)}"#)
            let preview = try #require(SessionChangePreview(ask, workspace: nil, row: nil))
            return SessionFileLines(preview.files[0].source)
        }
        let long = (1...75).map { "line \($0)" }.joined(separator: #"\n"#)
        let written = try #require(try lines("Write", #"{"file_path":"/tmp/a.txt","content":"\#(long)"}"#))
        #expect(written.added == 75 && written.removed == 0 && written.lines.count == 60 && written.more == 15)
        #expect(written.lines.first?.number == 1)
        let several = try #require(try lines("MultiEdit", #"""
        {"file_path":"/tmp/a","edits":[{"old_string":"a","new_string":"b"},{"old_string":"c","new_string":""}]}
        """#))
        #expect(several.added == 1 && several.removed == 2 && several.lines.map(\.change) == [.removed, .added, .gap, .removed])
        let cell = try #require(try lines("NotebookEdit", #"{"notebook_path":"/tmp/a.ipynb","new_source":"x = 1"}"#))
        #expect(cell.added == 1)
        // Cursor's patch of a new file has no line numbers.
        let cursor = try #require(try lines("Write", #"{"path":"/tmp/a","diff":"--- a\n+++ b\n+one\n+two"}"#))
        #expect(cursor.lines.map(\.text) == ["one", "two"] && cursor.lines.allSatisfy { $0.number == nil })
        #expect(try lines("Write", #"{"file_path":"/tmp/a"}"#) == nil)
    }

    /// Codex names the files in the approval and puts their lines only in the call's own row.
    @Test func codexLinesComeFromTheRow() throws {
        let ask = try approval(#"""
        {"toolCall":{"toolCallId":"i","title":"Apply file changes","kind":"edit","rawInput":{"filePaths":["/home/user/zeros-labs/zeros/a.swift",
          "/home/user/zeros-labs/zeros/b/new.ts","/home/user/zeros-labs/zeros/c/new.ts"]}},"options":\#(once)}
        """#)
        let bare = SessionApprovalFace(ask, workspace: "zeros")
        #expect(bare.title == "Apply changes to 3 files?")
        #expect(bare.line == "a.swift, b/new.ts, c/new.ts")
        guard case .files(let names) = bare.subject else { Issue.record("no files"); return }
        #expect(names.files.allSatisfy { SessionFileLines($0.source) == nil })

        let row = try fields(#"""
        {"rawInput":{"changes":[
          {"path":"/home/user/zeros-labs/zeros/a.swift","kind":{"type":"update","move_path":null},
           "diff":"@@ -58,3 +58,3 @@\n seed\n-old\n+new\n end\n@@ -90 +90,2 @@\n x\n+y\n"},
          {"path":"/home/user/zeros-labs/zeros/new.ts","kind":{"type":"add"},"diff":"one\ntwo\n"},
          {"path":"/etc/hosts","kind":{"type":"delete"},"diff":"gone\n"},
          {"path":"/home/user/zeros-labs/zeros/o.ts","kind":{"type":"update","move_path":"/home/user/zeros-labs/zeros/lib/n.ts"},
           "diff":"@@ -1 +1 @@\n-a\n+b\n\nMoved to: lib/n.ts"}]}}
        """#)
        let face = SessionApprovalFace(ask, workspace: "zeros", row: row)
        #expect(face.title == "Apply changes to 4 files?")
        guard case .files(let preview) = face.subject else { Issue.record("no files"); return }
        // A file outside the workspace shows its whole path.
        #expect(preview.files.map(\.label) == ["a.swift", "new.ts", "/etc/hosts", "o.ts → lib/n.ts"])
        let drawn = try preview.files.map { try #require(SessionFileLines($0.source)) }
        #expect(drawn.map(\.added) == [2, 2, 0, 1] && drawn.map(\.removed) == [1, 0, 1, 1])
        #expect(drawn[0].lines.map(\.number) == [58, 59, 59, 60, nil, 90, 91])
        #expect(drawn[3].lines.map(\.text) == ["a", "b"])
    }

    @Test func pathsStartAtTheWorkspaceOrHome() {
        #expect(SessionPath.short("/home/user/zeros-labs/zeros/a/b", workspace: "Zeros") == "a/b")
        #expect(SessionPath.short("/home/user/zeros/repo/a", workspace: "zeros") == "repo/a")
        #expect(SessionPath.short("/home/user/zeros/repo/a", workspace: nil) == "~/zeros/repo/a")
        #expect(SessionPath.short("/home/user", workspace: "zeros") == "~")
        #expect(SessionPath.short("/home/username/a", workspace: "zeros") == "/home/username/a")
        #expect(SessionPath.resolved("../x/./y", from: "/a/b") == "/a/x/y")
        #expect(SessionPath.resolved("x", from: nil) == "x")
    }
}

@MainActor struct SessionPlanTests {
    @Test func aPlanGivesItsTitleAndSteps() {
        let plan = SessionPlan(markdown: """
        Intro words.

        # One loader for **working rows**

        Text.

        ## Steps
        1. Use the `Run_stream` for *working* rows
           and nothing else.
           - a detail
        2. Take the timing from [the Mac’s list](https://a.example)

           ```swift
           3. not a step
           ```
        - a point of step 2
        3. **Record** the test_pictures_again

        ## Check
        1. No step
        """)
        #expect(plan.title == "One loader for working rows")
        #expect(plan.steps == ["Use the Run_stream for working rows and nothing else.", "Take the timing from the Mac’s list",
                               "Record the test_pictures_again"])
    }

    @Test func aPlanWithoutAHeadingOrAListStillHasATitle() {
        let list = SessionPlan(markdown: "1. Read the plans.\n2. Draw the card.\n")
        #expect(list.title == "Read the plans." && list.steps.count == 2)
        let words = SessionPlan(markdown: "\nJust do it, _carefully_.\nThen stop.")
        #expect(words.title == "Just do it, carefully." && words.steps.isEmpty)
        #expect(SessionPlan(markdown: "```\ncode\n```").title == "Plan")
    }

    @Test func aBulletedListCountsTooAndLongStepsAreShortened() {
        let long = Array(repeating: "word", count: 40).joined(separator: " ")
        let plan = SessionPlan(markdown: "# A #\n\n* [ ] first \\* one\n* \(long)\n\nAfter the list.\n\n* another list")
        #expect(plan.title == "A" && plan.steps.count == 2 && plan.steps[0] == "first * one")
        #expect(plan.steps[1].hasSuffix("word…") && plan.steps[1].count <= SessionPlan.limit)
    }

    @Test func marksInsideWordsStay() {
        #expect(SessionPlan.plain("2 * 3 * 4 and snake_case_name") == "2 * 3 * 4 and snake_case_name")
        #expect(SessionPlan.plain("**Edit `a*b*c.ts`** ~~now~~ <https://a.example>") == "Edit a*b*c.ts now https://a.example")
        #expect(SessionPlan.plain("![shot](a.png) __bold__ _soft_, yes") == "shot bold soft, yes")
    }
}
