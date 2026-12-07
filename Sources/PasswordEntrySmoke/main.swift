import Foundation
import CryptoKit
import PasswordEntryCore

let path = FileManager.default.temporaryDirectory.appendingPathComponent("password-entry-smoke-\(UUID().uuidString).json")
let password = "TestVaultPassword-2026!"
let testDeviceSecret = Data("smoke-device-secret".utf8)
let store = VaultStore(fileURL: path, deviceSecretOverride: testDeviceSecret)
do {
    try store.unlock(password: "too-short")
    fatalError("weak password was accepted")
} catch VaultError.weakPassword {
} catch {
    fatalError("unexpected weak password error: \(error)")
}
try store.unlock(password: password)
try store.saveEntry(LoginEntry(name: "Example", domains: ["example.com"], username: "demo", password: "secret", totp: TotpConfig(secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ")))
let favicon = Data([0, 1, 2, 3])
try store.upsertLogin(name: "Example", domain: "https://example.com/login", username: "demo", password: "updated", faviconData: favicon, faviconMimeType: "image/png")
try store.upsertLogin(name: "Example local", domain: "http://example.com:3000/login", username: "demo", password: "local")
let savedEntries = try store.entries()
precondition(savedEntries.count == 2)
precondition(savedEntries[0].origins == ["https://example.com:443"])
precondition(savedEntries[1].origins == ["http://example.com:3000"])
let matched = try store.match(urlString: "https://example.com/sign-in")
precondition(matched.username == "demo" && matched.password == "updated")
precondition(matched.domains == ["example.com"])
precondition(matched.faviconData == favicon && matched.faviconMimeType == "image/png")
// The same host on another port is a separate login item, not an update.
let localMatched = try store.match(urlString: "http://example.com:3000/sign-in")
precondition(localMatched.username == "demo" && localMatched.password == "local")
precondition(localMatched.id != matched.id)
precondition((try? store.match(urlString: "https://login.example.com/sign-in")) == nil)
// Matching is origin-exact by default; other schemes and ports do not match.
precondition((try? store.match(urlString: "http://example.com/sign-in")) == nil)
precondition((try? store.match(urlString: "https://example.com:3000/sign-in")) == nil)
precondition((try? store.match(urlString: "https://example.com:8443/sign-in")) == nil)
let record = try JSONSerialization.jsonObject(with: Data(contentsOf: path)) as? [String: Any]
precondition(record?["version"] as? Int == 2)
let shareMaterial = try ShareCrypto.prepare(entry: matched, includeTotp: false)
precondition(shareMaterial.shareID.count >= 20)
precondition(shareMaterial.envelope.algorithm == "A256GCM")
precondition(!shareMaterial.envelope.iv.isEmpty && !shareMaterial.envelope.ciphertext.isEmpty)
// The share page renders the decrypted payload, so the payload itself must carry
// the canonical origin; otherwise `https://example.com:443` degrades to the host.
let shareKey = try ShareCrypto.decodeBase64URL(shareMaterial.viewSecret)
let shareIV = try ShareCrypto.decodeBase64URL(shareMaterial.envelope.iv)
let shareSealedBytes = try ShareCrypto.decodeBase64URL(shareMaterial.envelope.ciphertext)
let shareSealed = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: shareIV), ciphertext: shareSealedBytes.dropLast(16), tag: shareSealedBytes.suffix(16))
let shareAAD = Data("password-entry-share:v1:\(shareMaterial.shareID)".utf8)
let shareClear = try AES.GCM.open(shareSealed, using: SymmetricKey(data: shareKey), authenticating: shareAAD)
let sharePayload = try JSONSerialization.jsonObject(with: shareClear) as? [String: Any]
precondition(sharePayload?["origins"] as? [String] == matched.origins)
precondition(sharePayload?["domains"] as? [String] == matched.domains)
let localShare = ShareRecord(serverShareID: shareMaterial.shareID, entryID: matched.id, viewSecret: shareMaterial.viewSecret, revokeSecret: shareMaterial.revokeSecret, expiresAt: Date().addingTimeInterval(3600))
try store.saveShare(localShare)
let savedShares = try store.shares()
precondition(savedShares.count == 1)
let normalized = LoginEntry(name: "Aliyun", domains: ["https://SIGNIN.ALIYUN.COM/login.htm?callback=x"], username: "u", password: "p")
precondition(normalized.domains == ["signin.aliyun.com"])
let uri = try TotpConfig(otpauthURI: "otpauth://totp/Aliyun%3Au?secret=GEZDGNBVGY3TQOJQ&issuer=Aliyun&digits=6&period=30").validated()
precondition(uri.issuer == "Aliyun" && uri.digits == 6)
store.lockVault()
let reopened = VaultStore(fileURL: path, deviceSecretOverride: testDeviceSecret)
try reopened.unlock(password: password)
let reopenedEntries = try reopened.entries()
precondition(reopenedEntries.count == 2)
precondition(reopenedEntries[0].faviconData == favicon)
let reopenedShares = try reopened.shares()
precondition(reopenedShares.count == 1)
// A vault written by an older build may contain one record with several ports of
// the same host. The next unlock keeps the first origin and splits the rest into
// their own records so a later save cannot overwrite the other port's password.
try reopened.saveEntry(LoginEntry(name: "Merged", domains: ["192.168.2.101"], origins: ["http://192.168.2.101:3000", "http://192.168.2.101:15001"], username: "admin", password: "shared"))
reopened.lockVault()
let repairedStore = VaultStore(fileURL: path, deviceSecretOverride: testDeviceSecret)
try repairedStore.unlock(password: password)
let repairedEntries = try repairedStore.entries()
precondition(repairedEntries.count == 4)
let repairedMerged = repairedEntries.filter { $0.name == "Merged" }
precondition(repairedMerged.count == 2)
precondition(Set(repairedMerged.flatMap(\.origins)) == Set(["http://192.168.2.101:3000", "http://192.168.2.101:15001"]))
precondition(repairedMerged.allSatisfy { $0.origins.count == 1 && $0.username == "admin" && $0.password == "shared" })
let vector = try TOTP.generate(TotpConfig(secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", algorithm: "SHA1", digits: 8), date: Date(timeIntervalSince1970: 59))
precondition(vector == "94287082")
do { try reopened.unlock(password: "wrong-password"); fatalError("wrong password was accepted") } catch { }
try? FileManager.default.removeItem(at: path)
print("PasswordEntryCore smoke checks passed")
