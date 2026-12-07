import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createCipheriv, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

// The share page decrypts the payload in the browser with WebCrypto, so the only
// faithful way to check what a recipient sees is to run it in a real browser.
const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const chromeAvailable = existsSync(chromePath);

const sharePage = readFileSync(new URL("../share-api/public/share.html", import.meta.url));
const shares = new Map();

const base64url = (value) => Buffer.from(value).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

function addShare(id, payload) {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`password-entry-share:v1:${id}`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final(), cipher.getAuthTag()]);
  shares.set(id, {
    viewSecret: base64url(key),
    envelope: { schemaVersion: 1, algorithm: "A256GCM", iv: base64url(iv), ciphertext: base64url(ciphertext) }
  });
}

const portShareId = "OriginWithPort123456789";
addShare(portShareId, {
  schemaVersion: 1,
  kind: "login",
  name: "情报收集平台",
  domains: ["192.168.2.101"],
  origins: ["http://192.168.2.101:3000"],
  username: "admin",
  password: "secret",
  totp: null
});

// Shares created before the payload carried origins must still render the host.
const legacyShareId = "LegacyPayload123456789";
addShare(legacyShareId, {
  schemaVersion: 1,
  kind: "login",
  name: "情报收集平台",
  domains: ["192.168.2.101"],
  username: "admin",
  password: "secret",
  totp: null
});

const server = createServer((request, response) => {
  const url = new URL(request.url || "/", "http://127.0.0.1");
  const match = url.pathname.match(/^\/v1\/shares\/([A-Za-z0-9_-]+)$/);
  if (match) {
    const share = shares.get(match[1]);
    if (!share) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "not found" }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(share.envelope));
    return;
  }
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(sharePage);
});

after(() => new Promise((resolve) => server.close(resolve)));

let baseUrl = "";
if (chromeAvailable) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
}

function renderShare(shareId) {
  const share = shares.get(shareId);
  assert.ok(share, `missing share fixture ${shareId}`);
  const profile = mkdtempSync(path.join(tmpdir(), "password-entry-share-"));
  return new Promise((resolve, reject) => {
    execFile(chromePath, [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--disable-crash-reporter",
      `--crash-dumps-dir=${profile}`,
      `--user-data-dir=${profile}`,
      "--virtual-time-budget=3000",
      "--dump-dom",
      `${baseUrl}/s/${shareId}#${share.viewSecret}`
    ], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      rmSync(profile, { recursive: true, force: true });
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function addressText(dom) {
  const match = dom.match(/<p id="itemDomain"[^>]*>([\s\S]*?)<\/p>/i);
  assert.ok(match, "the share page should render the site address");
  return match[1]
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .trim();
}

test("share page shows the full origin including a non-default port", { skip: !chromeAvailable && "Chrome is required" }, async () => {
  const dom = await renderShare(portShareId);
  assert.equal(addressText(dom), "http://192.168.2.101:3000");
});

test("share page falls back to the host for payloads created before origins existed", { skip: !chromeAvailable && "Chrome is required" }, async () => {
  const dom = await renderShare(legacyShareId);
  assert.equal(addressText(dom), "192.168.2.101");
});
