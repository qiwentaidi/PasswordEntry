import XCTest
@testable import PasswordEntryCore

final class CryptoVaultMatchingTests: XCTestCase {
    private func makeStore(legacyHostMatching: Bool = false) throws -> (VaultStore, URL) {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("PasswordEntryTests-\(UUID().uuidString)")
            .appendingPathComponent("vault.json")
        let store = VaultStore(fileURL: url, deviceSecretOverride: Data(repeating: 7, count: 32), legacyHostMatching: legacyHostMatching)
        try store.unlock(password: "a sufficiently long test password")
        return (store, url)
    }

    private func entry(origin: String) -> LoginEntry {
        LoginEntry(name: "test", domains: ["example.test"], origins: [origin], username: "alice", password: "secret")
    }

    func testMatchesOnlyExactOriginByDefault() throws {
        let (store, url) = try makeStore()
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        try store.saveEntry(entry(origin: "http://example.test:3000"))

        XCTAssertEqual(try store.matches(urlString: "http://example.test:3000").count, 1)
        XCTAssertTrue(try store.matches(urlString: "http://example.test:3001").isEmpty)
        XCTAssertTrue(try store.matches(urlString: "https://example.test:3000").isEmpty)
        XCTAssertTrue(try store.matches(urlString: "http://other.example.test:3000").isEmpty)
    }

    func testLegacyHostMatchingIsOptIn() throws {
        let (strictStore, strictURL) = try makeStore()
        defer { try? FileManager.default.removeItem(at: strictURL.deletingLastPathComponent()) }
        try strictStore.saveEntry(entry(origin: "http://example.test:3000"))
        XCTAssertTrue(try strictStore.matches(urlString: "http://example.test:3001").isEmpty)

        let (compatStore, compatURL) = try makeStore(legacyHostMatching: true)
        defer { try? FileManager.default.removeItem(at: compatURL.deletingLastPathComponent()) }
        try compatStore.saveEntry(entry(origin: "http://example.test:3000"))
        XCTAssertEqual(try compatStore.matches(urlString: "http://example.test:3001").count, 1)
    }
}
