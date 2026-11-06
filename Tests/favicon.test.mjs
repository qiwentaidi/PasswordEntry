import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_FAVICON_BYTES,
  buildFaviconCandidates,
  bytesToBase64,
  fetchBestFavicon,
  sanitizeCandidates,
  sniffImage
} from "../src/favicon.mjs";

function png(width = 32, height = 32) {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}

function ico(size = 32) {
  const bytes = new Uint8Array(22);
  bytes.set([0x00, 0x00, 0x01, 0x00], 0);
  bytes.set([0x01, 0x00], 4);
  bytes[6] = size === 256 ? 0 : size;
  bytes[7] = size === 256 ? 0 : size;
  return bytes;
}

function svg(width = 64, height = 64) {
  return new TextEncoder().encode(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%"/></svg>`);
}

function response(bytes, { contentType = "application/octet-stream", contentLength = bytes.length, ok = true } = {}) {
  return {
    ok,
    body: null,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    headers: {
      get(name) {
        if (name.toLowerCase() === "content-length") return String(contentLength);
        if (name.toLowerCase() === "content-type") return contentType;
        return null;
      }
    }
  };
}

function toDataURL(bytes, mimeType = "image/png") {
  return `data:${mimeType};base64,${bytesToBase64(bytes)}`;
}

test("sniffImage recognises real image bytes regardless of Content-Type", () => {
  assert.deepEqual(sniffImage(png(48, 48)), { mimeType: "image/png", width: 48, height: 48 });
  assert.deepEqual(sniffImage(ico(256)), { mimeType: "image/x-icon", width: 256, height: 256 });
  assert.equal(sniffImage(svg(64, 64)).mimeType, "image/svg+xml");
  assert.deepEqual(sniffImage(svg(48, 48)), { mimeType: "image/svg+xml", width: 48, height: 48 });
});

test("sniffImage rejects HTML error pages and empty responses", () => {
  assert.equal(sniffImage(new TextEncoder().encode("<!doctype html><html><body>404</body></html>")), null);
  assert.equal(sniffImage(new TextEncoder().encode("<html><body>not an icon</body></html>")), null);
  assert.equal(sniffImage(new TextEncoder().encode("<!doctype html><html><body><svg width=\"16\" height=\"16\"></svg></body></html>")), null);
  assert.equal(sniffImage(new Uint8Array(0)), null);
  assert.equal(sniffImage(new Uint8Array([1, 2, 3])), null);
});

test("buildFaviconCandidates prefers large declared icons and deduplicates URLs", () => {
  const candidates = buildFaviconCandidates({
    tabFavIconUrl: "https://site.test/favicon.ico",
    pageUrl: "https://site.test/login",
    candidates: [
      { url: "https://cdn.test/icon-32.png", rel: "icon", sizes: "32x32" },
      { url: "https://cdn.test/apple.png", rel: "apple-touch-icon", sizes: "180x180" },
      { url: "https://cdn.test/icon-32.png", rel: "shortcut icon", sizes: "32x32" }
    ]
  });
  assert.equal(candidates[0].url, "https://cdn.test/apple.png");
  assert.equal(candidates.filter((candidate) => candidate.url === "https://cdn.test/icon-32.png").length, 1);
  assert.ok(candidates.some((candidate) => candidate.url === "https://site.test/favicon.ico"));
});

test("sanitizeCandidates drops non-image and script URLs", () => {
  const sanitized = sanitizeCandidates([
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    { url: "https://cdn.test/a.png" },
    { url: "https://cdn.test/b.svg", rel: "icon" }
  ]);
  assert.deepEqual(sanitized.map((item) => item.url), ["https://cdn.test/a.png", "https://cdn.test/b.svg"]);
});

test("fetchBestFavicon falls back to the next candidate after a 404", async () => {
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    return url.includes("missing") ? response(new Uint8Array(), { ok: false }) : response(png(32, 32), { contentType: "text/plain" });
  };
  const result = await fetchBestFavicon([
    { url: "https://site.test/missing.ico" },
    { url: "https://site.test/ok.png" }
  ], { fetchImpl });
  assert.equal(requests.length, 2);
  assert.equal(result.mimeType, "image/png");
  assert.equal(result.width, 32);
});

test("fetchBestFavicon accepts a valid image served as application/octet-stream", async () => {
  const result = await fetchBestFavicon([{ url: "https://site.test/icon" }], {
    fetchImpl: async () => response(ico(64), { contentType: "application/octet-stream" })
  });
  assert.equal(result.mimeType, "image/x-icon");
  assert.equal(result.width, 64);
});

test("fetchBestFavicon prefers the sharpest raster and falls back to SVG only when needed", async () => {
  const fetchImpl = async (url) => response(url.includes("svg") ? svg(512, 512) : png(url.includes("small") ? 16 : 128, url.includes("small") ? 16 : 128), { contentType: "image/png" });
  const raster = await fetchBestFavicon([
    { url: "https://site.test/vector.svg", rel: "icon" },
    { url: "https://site.test/small.png", rel: "icon", sizes: "16x16" },
    { url: "https://site.test/large.png", rel: "apple-touch-icon", sizes: "128x128" }
  ], { fetchImpl });
  assert.equal(raster.url, "https://site.test/large.png");
  assert.equal(raster.width, 128);

  const vectorOnly = await fetchBestFavicon([{ url: "https://site.test/vector.svg", rel: "icon" }], { fetchImpl });
  assert.equal(vectorOnly.mimeType, "image/svg+xml");
});

test("fetchBestFavicon rejects oversized icons and continues with other candidates", async () => {
  const fetchImpl = async (url) => url.includes("huge")
    ? response(new Uint8Array(MAX_FAVICON_BYTES + 1), { contentLength: MAX_FAVICON_BYTES + 1 })
    : response(png(64, 64));
  const result = await fetchBestFavicon([
    { url: "https://site.test/huge.png" },
    { url: "https://site.test/ok.png" }
  ], { fetchImpl });
  assert.equal(result.url, "https://site.test/ok.png");
});

test("fetchBestFavicon times out without throwing", async () => {
  const fetchImpl = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")));
  });
  const result = await fetchBestFavicon([{ url: "https://site.test/slow.ico" }], { fetchImpl, timeoutMs: 20 });
  assert.equal(result, null);
});

test("fetchBestFavicon decodes data URLs such as Chrome's tab favicon", async () => {
  const result = await fetchBestFavicon([{ url: toDataURL(png(16, 16)) }], {
    fetchImpl: async () => { throw new Error("data URLs must not hit the network"); }
  });
  assert.equal(result.mimeType, "image/png");
  assert.equal(result.width, 16);
});

test("buildFaviconCandidates keeps Chrome tab icons larger than 4 KB", () => {
  const largePNG = new Uint8Array(7000);
  largePNG.set(png(48, 48));
  const tabURL = toDataURL(largePNG);
  const candidates = buildFaviconCandidates({ tabFavIconUrl: tabURL, pageUrl: "https://site.test/" });
  assert.ok(candidates.some((candidate) => candidate.url === tabURL));
});
