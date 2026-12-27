package build.zeros.core.asks

/**
 * What the server's own functions make of a call of each agent: the `request` of a question or of an approval. A parent
 * folder is written `..\/`, because a check of the repository takes any other for a file outside of the app.
 */
internal object RealRequests {
    /** `AskUserQuestion` with a recommendation, and one with several answers. */
    val claudeQuestions: String = """
        {"sessionId":"exec-1","questionId":"6f0c","nativeRequestId":"toolu_01","toolCallId":"toolu_01","source":
        "native_dialog","blocking":true,"expiresAt":1798315000000,"questions":[{"id":"q0","prompt":
        "Which loader should a working row show?","header":"Loader","multiSelect":false,"options":[{"id":"o0",
        "label":"Run stream (Recommended)","description":"The same as on the desktop"},{"id":"o1","label":
        "Agent puzzle","description":"As it is today","preview":"[::]"}],"allowOther":true},{"id":"q1","prompt":
        "Where should the run stream show?","header":"Places","multiSelect":true,"options":[{"id":"o0","label":
        "Working rows on Home"},{"id":"o1","label":"Pull to refresh"}],"allowOther":true}]}
    """

    /** `requestUserInput` with own words, and a secret. */
    val codexQuestions: String = """
        {"sessionId":"exec-1","questionId":"7a11","nativeRequestId":"i9","toolCallId":"i9","source":
        "native_rpc","blocking":true,"expiresAt":1798315000000,"questions":[{"id":"env","prompt":
        "Which environment?","header":"Deploy","multiSelect":false,"options":[{"id":"Staging","label":"Staging",
        "description":"Safe"},{"id":"Production","label":"Production","description":"Live"}],"allowOther":true,
        "secret":false},{"id":"token","prompt":"API token?","header":"Token","multiSelect":false,"options":[],
        "allowOther":true,"secret":true}]}
    """

    /** A form of a connected tool with every kind of field. */
    val form: String = """
        {"sessionId":"exec-1","questionId":"f0f0","nativeRequestId":"n1","toolCallId":"mcp-elicitation:n1",
        "source":"native_rpc","blocking":true,"allowDecline":true,"expiresAt":1798315000000,"questions":[{"id":
        "title","prompt":"linear is requesting information.\n\nFill in the issue\n\nTitle\nShort","header":
        "linear","mcpField":{"label":"Title","description":"Short"},"multiSelect":false,"options":[],
        "allowOther":true,"preserveFreeText":true},{"id":"due","prompt":
        "linear is requesting information.\n\nDue date","header":"linear","mcpField":{"label":"Due date"},
        "multiSelect":false,"options":[],"allowOther":true,"preserveFreeText":true},{"id":"team","prompt":
        "linear is requesting information.\n\nTeam","header":"linear","mcpField":{"label":"Team"},"multiSelect":
        false,"options":[{"id":"value:0","label":"Phone apps","description":"ios"},{"id":"value:1","label":
        "Mac","description":"mac"}],"allowOther":false},{"id":"points","prompt":
        "linear is requesting information.\n\nPoints","header":"linear","mcpField":{"label":"Points"},
        "multiSelect":false,"options":[{"id":"__zeros_omit__","label":"Skip (optional)","exclusive":true}],
        "allowOther":true},{"id":"priority","prompt":"linear is requesting information.\n\nPriority","header":
        "linear","mcpField":{"label":"Priority"},"multiSelect":false,"options":[{"id":"value:0","label":"Low",
        "description":"low"},{"id":"value:1","label":"High","description":"high"},{"id":"__zeros_omit__",
        "label":"Skip (optional)","exclusive":true}],"allowOther":false,"defaultOptionIds":["value:0"]},{"id":
        "labels","prompt":"linear is requesting information.\n\nLabels","header":"linear","mcpField":{"label":
        "Labels"},"multiSelect":true,"options":[{"id":"value:0","label":"bug"},{"id":"value:1","label":"ui"},{
        "id":"__zeros_empty_array__","label":"None","exclusive":true},{"id":"__zeros_omit__","label":
        "Skip (optional)","exclusive":true}],"allowOther":false},{"id":"notify","prompt":
        "linear is requesting information.\n\nNotify","header":"linear","mcpField":{"label":"Notify"},
        "multiSelect":false,"options":[{"id":"boolean:true","label":"Yes"},{"id":"boolean:false","label":"No"},{
        "id":"__zeros_omit__","label":"Skip (optional)","exclusive":true}],"allowOther":false,
        "defaultOptionIds":["boolean:true"]},{"id":"note","prompt":"linear is requesting information.\n\nNote",
        "header":"linear","mcpField":{"label":"Note"},"multiSelect":false,"options":[{"id":"__zeros_omit__",
        "label":"Skip (optional)","exclusive":true}],"allowOther":true,"allowEmptyFreeText":true,
        "preserveFreeText":true,"defaultFreeText":"none"}],"mcpForm":{"server":"linear","host":"linear.app",
        "message":"Fill in the issue"}}
    """

    /** A form that only wants a yes. */
    val formWithoutFields: String = """
        {"sessionId":"exec-1","questionId":"f0f0","nativeRequestId":"n1","toolCallId":"mcp-elicitation:n1",
        "source":"native_rpc","blocking":true,"allowDecline":true,"expiresAt":1798315000000,"questions":[{"id":
        "__zeros_confirm__","prompt":"linear is requesting access.\n\nContinue?","header":"linear",
        "multiSelect":false,"options":[{"id":"accept","label":"Continue"}],"allowOther":false}]}
    """

    val unsupportedForm: String = """
        {"sessionId":"exec-1","questionId":"f0f0","nativeRequestId":"n1","toolCallId":"mcp-elicitation:n1",
        "source":"native_rpc","blocking":true,"allowDecline":true,"expiresAt":1798315000000,"questions":[{"id":
        "__zeros_unsupported__","prompt":
        "linear requested a form with unsupported fields. Cancel the request to continue safely.","header":
        "linear","multiSelect":false,"options":[{"id":"cancel","label":"Cancel request"}],"allowOther":false}]}
    """

    /** Only sent to a Mac today. */
    val signInPage: String = """
        {"sessionId":"exec-1","questionId":"f0f0","nativeRequestId":"n1","toolCallId":"mcp-elicitation:n1",
        "source":"native_rpc","blocking":true,"allowDecline":true,"expiresAt":1798315000000,"questions":[{"id":
        "url-action","prompt":"linear is requesting access.\n\nSign in","header":"linear","multiSelect":false,
        "options":[{"id":"open","label":"Open linear.app","description":"https://linear.app/oauth/authorize",
        "externalAction":{"kind":"open-url","url":"https://linear.app/oauth/authorize"}}],"allowOther":false}]}
    """

    /** Codex asks for a connected tool. */
    val codexTool: String = """
        {"sessionId":"exec-1","questionId":"f0f0","nativeRequestId":"n1","toolCallId":"mcp-elicitation:n1",
        "source":"native_rpc","blocking":true,"allowDecline":true,"expiresAt":1798315000000,"questions":[{"id":
        "__zeros_confirm__","prompt":
        "Linear is requesting permission.\n\nAllow Linear to create an issue?\n\nTool: Create issue\n\ntitle: Crash",
        "header":"Linear","presentation":"one_click_approval","approvalPrompt":
        "Allow Linear to create an issue?","approvalKind":"tool","multiSelect":false,"options":[{"id":"accept",
        "label":"Allow"},{"id":"accept_session","label":"Allow for this session","description":
        "Remember this choice for this Codex session."},{"id":"accept_always","label":"Always allow",
        "description":"Remember this choice for future tool calls."}],"allowOther":false}]}
    """

    val codexCommand: String = """
        {"sessionId":"exec-1","toolCall":{"toolCallId":"i0","title":"Run: pnpm test","kind":"execute","status":
        "pending","rawInput":{"approvalKind":"command","command":"pnpm test","cwd":"/work/app","reason":
        "Run the tests","proposedExecpolicyAmendment":["pnpm","test"],"availableDecisions":["accept",{
        "acceptWithExecpolicyAmendment":{"execpolicy_amendment":["pnpm","test"]}},"decline","cancel"]}},
        "options":[{"optionId":"accept","name":"Approve once","kind":"allow_once"},{"optionId":
        "acceptWithExecpolicyAmendment:1","name":"Approve and remember command rule","kind":"allow_always"},{
        "optionId":"decline","name":"Decline","kind":"reject_once"},{"optionId":"cancel","name":"Cancel","kind":
        "reject_always"}],"useOptionNames":true,"allowLocalPolicies":false}
    """

    val codexLegacyCommand: String = """
        {"sessionId":"exec-1","toolCall":{"toolCallId":"i7","title":"Run: git commit -m it's done","kind":
        "execute","status":"pending","rawInput":{"command":"git commit -m it's done","argv":["git","commit",
        "-m","it's done"],"cwd":"/work/app"}},"options":[{"optionId":"accept","name":"Approve","kind":
        "allow_once"},{"optionId":"acceptForSession","name":"Approve for session","kind":"allow_always"},{
        "optionId":"decline","name":"Decline","kind":"reject_once"},{"optionId":"cancel","name":"Cancel","kind":
        "reject_always"}]}
    """

    val codexHumanCommand: String = """
        {"sessionId":"exec-1","requiresExplicitApproval":true,"approveOnce":true,"title":
        "Your organization requires your approval for this command","toolCall":{"toolCallId":"i8","title":
        "Run: rm -rf dist","kind":"execute","status":"pending","rawInput":{"approvalKind":"humanCommand",
        "command":"rm -rf dist","cwd":"/work/app"}},"options":[{"optionId":"accept","name":"Approve once",
        "kind":"allow_once"},{"optionId":"decline","name":"No","kind":"reject_once"}],"useOptionNames":true,
        "allowLocalPolicies":false}
    """

    val codexInput: String = """
        {"sessionId":"exec-1","toolCall":{"toolCallId":"i8","title":"Send input to running terminal","kind":
        "execute","status":"pending","rawInput":{"approvalKind":"writeStdin","cwd":"/work/app",
        "availableDecisions":["accept","decline"]}},"options":[{"optionId":"accept","name":"Approve once",
        "kind":"allow_once"},{"optionId":"decline","name":"Decline","kind":"reject_once"}],"useOptionNames":
        true,"allowLocalPolicies":false}
    """

    val codexUnsupported: String = """
        {"sessionId":"exec-1","toolCall":{"toolCallId":"i8","title":"Run: ls","kind":"execute","status":
        "pending","rawInput":{"approvalKind":"command","command":"ls","availableDecisions":["future-grant"]}},
        "options":[{"optionId":"cancel","name":"Cancel unsupported approval","kind":"reject_always"}],
        "useOptionNames":true,"allowLocalPolicies":false}
    """

    val codexChanges: String = """
        {"sessionId":"exec-1","toolCall":{"toolCallId":"i1","title":"Apply file changes","kind":"edit","status":
        "pending","rawInput":{"reason":"Needs both files","grantRoot":"/work/shared","filePaths":["src/a.ts",
        "src/b.ts"]}},"options":[{"optionId":"accept","name":"Approve","kind":"allow_once"},{"optionId":
        "acceptForSession","name":"Approve for session","kind":"allow_always"},{"optionId":"decline","name":
        "Decline","kind":"reject_once"},{"optionId":"cancel","name":"Cancel","kind":"reject_always"}]}
    """

    val codexOutsideWrite: String = """
        {"sessionId":"exec-1","title":"Do you want to allow write access outside the workspace?","toolCall":{
        "toolCallId":"i2","title":"Run: cp a ..\/shared/a","kind":"execute","status":"pending","rawInput":{
        "approvalKind":"command","command":"cp a ..\/shared/a","cwd":"/work/app","reason":"Share the report",
        "additionalPermissions":{"fileSystem":{"write":["/work/shared"]}},"availableDecisions":["accept",
        "decline"],"codexWriteAccessPath":"..\/shared"}},"options":[{"optionId":"accept","name":"Approve once",
        "kind":"allow_once"},{"optionId":"decline","name":"Decline","kind":"reject_once"}],"useOptionNames":
        true,"allowLocalPolicies":false,"contextItems":["Write · ..\/shared"]}
    """

    val codexMixed: String = """
        {"sessionId":"exec-1","toolCall":{"toolCallId":"i2","title":"Run: cp /etc/hosts ..\/shared/a","kind":
        "execute","status":"pending","rawInput":{"approvalKind":"command","command":"cp /etc/hosts ..\/shared/a",
        "cwd":"/work/app","additionalPermissions":{"fileSystem":{"read":["/etc"],"write":["/work/shared"]}},
        "availableDecisions":["accept","decline"]}},"options":[{"optionId":"accept","name":"Approve once",
        "kind":"allow_once"},{"optionId":"decline","name":"Decline","kind":"reject_once"}],"useOptionNames":
        true,"allowLocalPolicies":false,"contextItems":["Read · /etc","Write · /work/shared"]}
    """

    val codexNetwork: String = """
        {"sessionId":"exec-1","toolCall":{"toolCallId":"i3","title":"Run: curl https://api.example.com","kind":
        "execute","status":"pending","rawInput":{"approvalKind":"command","command":
        "curl https://api.example.com","cwd":"/work/app","networkApprovalContext":{"host":"api.example.com",
        "protocol":"https"},"availableDecisions":["accept",{"applyNetworkPolicyAmendment":{
        "network_policy_amendment":{"host":"api.example.com","action":"allow"}}},{"applyNetworkPolicyAmendment":
        {"network_policy_amendment":{"host":"api.example.com","action":"deny"}}},"decline"]}},"options":[{
        "optionId":"accept","name":"Approve once","kind":"allow_once"},{"optionId":
        "applyNetworkPolicyAmendment:1","name":"Approve and allow api.example.com","kind":"allow_always"},{
        "optionId":"applyNetworkPolicyAmendment:2","name":"Deny and block api.example.com","kind":
        "reject_always"},{"optionId":"decline","name":"Decline","kind":"reject_once"}],"useOptionNames":true,
        "allowLocalPolicies":false,"contextItems":["Network · https://api.example.com"]}
    """

    val codexPermissions: String = """
        {"sessionId":"exec-1","toolCall":{"toolCallId":"i4","title":"Permission: Read the docs","kind":
        "switch_mode","status":"pending","rawInput":{"permissions":{"network":{"enabled":true}},"reason":
        "Read the docs"}},"options":[{"optionId":"accept","name":"Approve","kind":"allow_once"},{"optionId":
        "acceptForSession","name":"Approve for session","kind":"allow_always"},{"optionId":"decline","name":
        "Decline","kind":"reject_once"},{"optionId":"cancel","name":"Cancel","kind":"reject_always"}]}
    """
}
