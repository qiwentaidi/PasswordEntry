import XCTest
import CryptoKit
@testable import PasswordEntryCore

final class SharePayloadTests: XCTestCase {
    private func decryptedPayload(_ material: ShareMaterial) throws -> [String: Any] {
        let key = try ShareCrypto.decodeBase64URL(material.viewSecret)
        let iv = try ShareCrypto.decodeBase64URL(material.envelope.iv)
        let sealedBytes = try ShareCrypto.decodeBase64URL(material.envelope.ciphertext)
        let sealed = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: iv), ciphertext: sealedBytes.dropLast(16), tag: sealedBytes.suffix(16))
        let aad = Data("password-entry-share:v1:\(material.shareID)".utf8)
        let clear = try AES.GCM.open(sealed, using: SymmetricKey(data: key), authenticating: aad)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: clear) as? [String: Any])
    }

    func testSharedPayloadIncludesOriginWithPort() throws {
        let entry = LoginEntry(
            name: "情报收集平台",
            domains: ["192.168.2.101"],
            origins: ["http://192.168.2.101:3000"],
            username: "admin",
            password: "secret"
        )
        let payload = try decryptedPayload(try ShareCrypto.prepare(entry: entry, includeTotp: false))
        XCTAssertEqual(payload["origins"] as? [String], ["http://192.168.2.101:3000"])
        // Host-only domains stay in the payload so an older share page can still render a site.
        XCTAssertEqual(payload["domains"] as? [String], ["192.168.2.101"])
    }

    func testSharedPayloadKeepsEveryPortOfAMultiOriginEntry() throws {
        let entry = LoginEntry(
            name: "Same host, two ports",
            domains: ["192.168.2.101"],
            origins: ["http://192.168.2.101:3000", "http://192.168.2.101:15001"],
            username: "admin",
            password: "secret"
        )
        let payload = try decryptedPayload(try ShareCrypto.prepare(entry: entry, includeTotp: false))
        XCTAssertEqual(payload["origins"] as? [String], ["http://192.168.2.101:3000", "http://192.168.2.101:15001"])
    }

    func testLegacyEntryWithoutOriginsSendsHostFallback() throws {
        let entry = LoginEntry(name: "Legacy", domains: ["example.test"], origins: [], username: "alice", password: "secret")
        let payload = try decryptedPayload(try ShareCrypto.prepare(entry: entry, includeTotp: false))
        XCTAssertEqual(payload["origins"] as? [String], [])
        XCTAssertEqual(payload["domains"] as? [String], ["example.test"])
    }
}
