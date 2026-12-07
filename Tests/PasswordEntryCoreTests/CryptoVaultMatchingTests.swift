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

    func testUpsertUpdatesOnlyTheSameOrigin() throws {
        let (store, url) = try makeStore()
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }

        try store.upsertLogin(name: "Test", domain: "http://192.168.2.101:3000/login", username: "admin", password: "first")
        try store.upsertLogin(name: "Test", domain: "http://192.168.2.101:3000/other", username: "admin", password: "second")

        let entries = try store.entries()
        XCTAssertEqual(entries.count, 1)
        XCTAssertEqual(entries[0].origins, ["http://192.168.2.101:3000"])
        XCTAssertEqual(try store.match(urlString: "http://192.168.2.101:3000/").password, "second")
    }

    func testUpsertKeepsDifferentPortsOfTheSameIPSeparate() throws {
        let (store, url) = try makeStore()
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }

        try store.upsertLogin(name: "App", domain: "http://192.168.2.101:3000/", username: "admin", password: "app")
        try store.upsertLogin(name: "Other app", domain: "http://192.168.2.101:15001/", username: "admin", password: "other")

        let entries = try store.entries()
        XCTAssertEqual(entries.count, 2)
        XCTAssertEqual(try store.match(urlString: "http://192.168.2.101:3000/").password, "app")
        XCTAssertEqual(try store.match(urlString: "http://192.168.2.101:15001/").password, "other")
    }

    func testUnlockSplitsRecordsMergedByOlderBuilds() throws {
        let (store, url) = try makeStore()
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        try store.saveEntry(LoginEntry(
            name: "App",
            domains: ["192.168.2.101"],
            origins: ["http://192.168.2.101:3000", "http://192.168.2.101:15001"],
            username: "admin",
            password: "shared"
        ))

        store.lockVault()
        try store.unlock(password: "a sufficiently long test password")

        let entries = try store.entries()
        XCTAssertEqual(entries.count, 2)
        XCTAssertEqual(Set(entries.flatMap(\.origins)), ["http://192.168.2.101:3000", "http://192.168.2.101:15001"])
        XCTAssertTrue(entries.allSatisfy { $0.origins.count == 1 && $0.username == "admin" && $0.password == "shared" })
    }
}
