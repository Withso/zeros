import Testing
@testable import Zeros

/// The Account board's "Signed in with" row names the provider's sign-in method in words, or shows no row.
@MainActor
struct AccountRowTests {
    @Test(arguments: [("GoogleOAuth", "Google"), ("GitHubOAuth", "GitHub"), ("AppleOAuth", "Apple"),
                      ("MicrosoftOAuth", "Microsoft"), ("Password", "Email and password"), ("MagicAuth", "Email code"),
                      ("Passkey", "Passkey"), ("SSO", "Single sign-on")])
    func signInMethodsReadAsOnTheBoard(_ method: String, _ name: String) {
        #expect(AccountView.methodName(method).map { String(localized: $0) } == name)
    }

    @Test func aMethodItDoesNotNameShowsNoRow() {
        #expect(AccountView.methodName("Impersonation") == nil)
        #expect(AccountView.methodName("") == nil)
    }
}
