import XCTest
@testable import PasswordEntryCore

final class FaviconTests: XCTestCase {
    private func pngData(width: UInt32 = 32, height: UInt32 = 32) -> Data {
        var bytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
        withUnsafeBytes(of: width.bigEndian) { bytes.append(contentsOf: $0) }
        withUnsafeBytes(of: height.bigEndian) { bytes.append(contentsOf: $0) }
        bytes.append(contentsOf: [8, 6, 0, 0, 0])
        return bytes
    }

    private func makeStore() throws -> (VaultStore, URL) {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("PasswordEntryFaviconTests-\(UUID().uuidString)")
            .appendingPathComponent("vault.json")
        let store = VaultStore(fileURL: url, deviceSecretOverride: Data(repeating: 3, count: 32))
        try store.unlock(password: "a sufficiently long test password")
        return (store, url)
    }

    func testRecognisesSupportedImageBytes() {
        XCTAssertEqual(FaviconFormat.mimeType(for: pngData()), "image/png")
        XCTAssertEqual(FaviconFormat.mimeType(for: Data([0x00, 0x00, 0x01, 0x00, 0x01, 0x00])), "image/x-icon")
        XCTAssertEqual(FaviconFormat.mimeType(for: Data([0xFF, 0xD8, 0xFF, 0xE0])), "image/jpeg")
        XCTAssertEqual(FaviconFormat.mimeType(for: Data("GIF89a".utf8)), "image/gif")
        XCTAssertEqual(FaviconFormat.mimeType(for: Data("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".utf8)), "image/svg+xml")
        XCTAssertEqual(FaviconFormat.mimeType(for: Data([0xEF, 0xBB, 0xBF]) + Data("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".utf8)), "image/svg+xml")
    }

    func testRejectsHTMLAndOversizedPayloads() {
        XCTAssertNil(FaviconFormat.mimeType(for: Data("<!doctype html><html><svg></svg></html>".utf8)))
        XCTAssertNil(FaviconFormat.mimeType(for: Data("<html><body>404</body></html>".utf8)))
        XCTAssertNil(FaviconFormat.mimeType(for: Data(repeating: 0x89, count: FaviconFormat.maxBytes + 1)))
        XCTAssertNil(FaviconFormat.mimeType(for: Data()))
    }

    func testUpdateFaviconOnlyTouchesTheRequestedEntry() throws {
        let (store, url) = try makeStore()
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        let entry = LoginEntry(name: "Example", domains: ["example.test"], origins: ["https://example.test:443"], username: "alice", password: "secret")
        try store.saveEntry(entry)
        let other = LoginEntry(name: "Other", domains: ["other.test"], origins: ["https://other.test:443"], username: "bob", password: "secret")
        try store.saveEntry(other)

        let icon = pngData()
        XCTAssertTrue(try store.updateFavicon(entryID: entry.id, data: icon, mimeType: "image/png"))

        let entries = try store.entries()
        let updated = try XCTUnwrap(entries.first(where: { $0.id == entry.id }))
        XCTAssertEqual(updated.faviconData, icon)
        XCTAssertEqual(updated.faviconMimeType, "image/png")
        XCTAssertEqual(updated.password, "secret")
        let untouched = try XCTUnwrap(entries.first(where: { $0.id == other.id }))
        XCTAssertNil(untouched.faviconData)
        XCTAssertFalse(try store.updateFavicon(entryID: UUID(), data: icon, mimeType: "image/png"))
    }
}
