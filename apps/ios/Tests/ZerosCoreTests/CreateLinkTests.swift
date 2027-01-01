import Foundation
import Testing
import ZerosCore

struct CreateLinkTests {
    private func read(_ query: String, channel: AppChannel = .alpha) -> CreateLink? {
        URL(string: "zeros-alpha://create?" + query).flatMap { CreateLink($0, channel: channel) }
    }

    @Test func channelsAndFormDecoding() throws {
        let link = try #require(read("repo=Acme%2Fweb.app&%62ranch=feature%2Fa%2Bb&prompt=a+b%2Bc%26d%3D"))
        #expect(link.repository == "Acme/web.app")
        #expect(link.branch == "feature/a+b")
        #expect(link.prompt == "a b+c&d=")
        #expect(read("repo=a/b", channel: .production) == nil)
        let production = try #require(URL(string: "zeros://create?repo=a/b"))
        #expect(CreateLink(production, channel: .alpha) == nil)
        let plain = try #require(CreateLink(production, channel: .production))
        #expect(plain.branch == nil && plain.prompt == nil)
    }

    @Test func rejectsWholeLink() {
        for address in ["zeros-dev://create", "zeros-alpha://open", "zeros-alpha://user@create",
                        "zeros-alpha://create:44", "zeros-alpha://create:", "zeros-alpha://create/", "zeros-alpha://create/x",
                        "zeros-alpha://%63reate", "zeros-alpha://invite", "zeros-alpha://auth"] {
            if let url = URL(string: address + "?repo=a/b") { #expect(CreateLink(url, channel: .alpha) == nil) }
        }
        for query in ["", "branch=main", "repo=", "repo=a", "repo=a/b/c", "repo=-a/b", "repo=a/..",
                      "repo=a/.", "repo=a+b/c", "repo=a/b#x", "repo=a/b#", "repo=a/b&repo=x/y",
                      "repo=a/b&%72epo=x/y", "repo=a/b&branch=a&%62ranch=b", "repo=a/b&prompt=x&pro%6Dpt=y",
                      "repo=a/b&other=x", "repo=a/b&prompt=%FF", "repo=a/b&prompt=%00",
                      "repo=" + String(repeating: "a", count: 40) + "/b",
                      "repo=a/" + String(repeating: "b", count: 101)] {
            #expect(read(query) == nil)
        }
        for branch in ["", "@", "-a", "refs/heads/main", "a..b", "//", "a//b", ".a", "/a", "a/.b", "x.lock",
                       "a.lock/b", "a/", "a.", "a@%7B1%7D", "a+b", "a%20b", "%0Amain", "%7F", "%EF%BB%BF",
                       "a~b", "a%5Eb", "a:b", "a?b", "a*b", "a%5Bb", "a%5Cb", "a%2F.b", "%FF"] {
            #expect(read("repo=a/b&branch=" + branch) == nil)
        }
    }

    @Test func rejectsHiddenTextInEitherField() throws {
        for value in [0x01, 0x0D, 0x1B, 0x7F, 0x85, 0x9F, 0x061C, 0x200E, 0x200F,
                      0x202A, 0x202B, 0x202C, 0x202D, 0x202E, 0x2066, 0x2067, 0x2068, 0x2069,
                      0xE0000, 0xE0061, 0xE007F] {
            let scalar = try #require(Unicode.Scalar(value))
            let encoded = try #require(String(scalar).addingPercentEncoding(withAllowedCharacters: .alphanumerics))
            #expect(read("repo=a/b&prompt=read\(encoded)this&branch=main") == nil)
            #expect(read("repo=a/b&branch=ma\(encoded)in&prompt=read") == nil)
        }
    }

    @Test func preservesReadableFormattingAndEmojiJoiners() throws {
        let emoji = "%F0%9F%91%A9%E2%80%8D%F0%9F%92%BB"
        let link = try #require(read("repo=a/b&prompt=first%0A%09\(emoji)&branch=fix/\(emoji)"))
        #expect(link.prompt == "first\n\t👩‍💻")
        #expect(link.branch == "fix/👩‍💻")
        #expect(read("repo=a/b&branch=fix%09name") == nil)
        #expect(read("repo=a/b&branch=fix%0Aname") == nil)
    }

    @Test func limits() {
        let branch = "repo=a/b&branch=" + String(repeating: "%F0%9F%8C%B1", count: 127)
        #expect(read(branch + "a") != nil)
        #expect(read(branch + "ab") == nil)
        let words = "repo=a/b&prompt=" + String(repeating: "a", count: 4000)
        #expect(read(words) != nil)
        #expect(read(words + "a") == nil)
    }
}
