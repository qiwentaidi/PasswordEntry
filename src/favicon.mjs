// Favicon discovery and validation shared by the MV3 service worker and Node tests.
// Browsers are inconsistent about icon MIME types (many .ico files are served as
// application/octet-stream or even text/plain), so images are recognised from their
// magic bytes instead of trusting Content-Type.

export const MAX_FAVICON_BYTES = 256 * 1024;
export const MAX_FAVICON_CANDIDATES = 8;
export const DEFAULT_FETCH_TIMEOUT_MS = 1800;

const DATA_URL_ICON = /^data:image\//i;

function ascii(bytes, start, end) {
  return String.fromCharCode(...bytes.subarray(start, end));
}

function u16le(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function u32le(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function u32be(bytes, offset) {
  return ((bytes[offset] << 24) >>> 0) + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3];
}

function jpegSize(bytes) {
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) { offset += 1; continue; }
    const marker = bytes[offset + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) break;
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (length < 2) break;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: (bytes[offset + 7] << 8) | bytes[offset + 8], height: (bytes[offset + 5] << 8) | bytes[offset + 6] };
    }
    offset += 2 + length;
  }
  return { width: 0, height: 0 };
}

function webpSize(bytes) {
  if (bytes.length < 30) return { width: 0, height: 0 };
  const chunk = ascii(bytes, 12, 16);
  if (chunk === "VP8X") {
    return {
      width: 1 + bytes[24] + (bytes[25] << 8) + (bytes[26] << 16),
      height: 1 + bytes[27] + (bytes[28] << 8) + (bytes[29] << 16)
    };
  }
  if (chunk === "VP8 ") {
    for (let offset = 20; offset + 10 < bytes.length && offset < 64; offset += 1) {
      if (bytes[offset] === 0x9d && bytes[offset + 1] === 0x01 && bytes[offset + 2] === 0x2a) {
        return { width: u16le(bytes, offset + 3) & 0x3fff, height: u16le(bytes, offset + 5) & 0x3fff };
      }
    }
  }
  return { width: 0, height: 0 };
}

function svgSize(bytes) {
  let text;
  try { text = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, Math.min(bytes.length, 8192))); }
  catch { return null; }
  const lower = text.toLowerCase();
  const svgIndex = lower.indexOf("<svg");
  if (svgIndex < 0 || svgIndex > 4096) return null;
  if (/<html[\s>]/.test(lower.slice(0, svgIndex))) return null;
  const prefix = lower.slice(0, svgIndex).trim();
  if (prefix.includes("<!doctype html")) return null;
  if (prefix && !/^(<\?xml|<!--|<!doctype svg)/.test(prefix)) return null;
  const tag = lower.slice(svgIndex, svgIndex + 4096);
  const width = Number((/\bwidth\s*=\s*["']?\s*([\d.]+)/.exec(tag) || [])[1] || 0);
  const height = Number((/\bheight\s*=\s*["']?\s*([\d.]+)/.exec(tag) || [])[1] || 0);
  const viewBox = /\bviewbox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(tag);
  return {
    width: Math.round(width || (viewBox ? Number(viewBox[1]) : 0) || 0),
    height: Math.round(height || (viewBox ? Number(viewBox[2]) : 0) || 0)
  };
}

/**
 * Identifies an image from its bytes. Returns null for HTML error pages, empty
 * responses and anything the desktop is unlikely to render.
 */
export function sniffImage(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return null;
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    let width = 0;
    let height = 0;
    const count = bytes.length >= 6 ? u16le(bytes, 4) : 0;
    for (let index = 0; index < count; index += 1) {
      const offset = 6 + index * 16;
      if (offset + 2 > bytes.length) break;
      width = Math.max(width, bytes[offset] === 0 ? 256 : bytes[offset]);
      height = Math.max(height, bytes[offset + 1] === 0 ? 256 : bytes[offset + 1]);
    }
    return { mimeType: "image/x-icon", width, height };
  }
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes.length >= 24) {
    return { mimeType: "image/png", width: u32be(bytes, 16), height: u32be(bytes, 20) };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: "image/jpeg", ...jpegSize(bytes) };
  }
  if (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a") {
    return { mimeType: "image/gif", width: u16le(bytes, 6), height: u16le(bytes, 8) };
  }
  if (bytes.length >= 30 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") {
    return { mimeType: "image/webp", ...webpSize(bytes) };
  }
  if (bytes[0] === 0x42 && bytes[1] === 0x4d && bytes.length >= 26) {
    return { mimeType: "image/bmp", width: u32le(bytes, 18), height: Math.abs(u32le(bytes, 22) | 0) };
  }
  const size = svgSize(bytes);
  if (size) return { mimeType: "image/svg+xml", ...size };
  return null;
}

function declaredSize(sizes) {
  if (typeof sizes !== "string") return 0;
  if (/\bany\b/i.test(sizes)) return 512;
  let size = 0;
  for (const match of sizes.matchAll(/(\d+)\s*[x×]\s*(\d+)/gi)) size = Math.max(size, Number(match[1]), Number(match[2]));
  return size;
}

function relPriority(rel) {
  if (rel.includes("apple-touch-icon")) return 40;
  if (rel.includes("mask-icon")) return 5;
  if (/(^|\s)icon(\s|$)/.test(rel) || rel.includes("shortcut")) return 30;
  if (rel.includes("tab")) return 25;
  return 0;
}

function sizeBonus(sizes) {
  const size = declaredSize(sizes);
  if (size >= 128) return 20;
  if (size >= 64) return 10;
  if (size >= 32) return 5;
  return 0;
}

function normalizeCandidate(raw) {
  const value = typeof raw === "string" ? { url: raw } : raw;
  const url = typeof value?.url === "string" ? value.url.trim() : "";
  const maxLength = url.startsWith("data:") ? 350_000 : 4096;
  if (!url || url.length > maxLength) return null;
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (!["http:", "https:", "data:"].includes(parsed.protocol)) return null;
  if (parsed.protocol === "data:" && !DATA_URL_ICON.test(url)) return null;
  const rel = typeof value?.rel === "string" ? value.rel.slice(0, 80).toLowerCase() : "";
  const sizes = typeof value?.sizes === "string" ? value.sizes.slice(0, 40) : "";
  return {
    url: parsed.href,
    rel,
    sizes,
    priority: relPriority(rel) + sizeBonus(sizes) + (Number.isFinite(value?.priority) ? Number(value.priority) : 0)
  };
}

function supportedCandidateURL(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || (parsed.protocol === "data:" && DATA_URL_ICON.test(value));
  } catch { return false; }
}

/** Accepts untrusted candidate arrays from a content script. */
export function sanitizeCandidates(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 12).flatMap((item) => {
    const url = typeof item === "string" ? item : item?.url;
    const maxLength = typeof url === "string" && url.startsWith("data:") ? 350_000 : 4096;
    if (typeof url !== "string" || !url || url.length > maxLength || !supportedCandidateURL(url)) return [];
    if (typeof item === "string") return [{ url }];
    return [{ url, rel: typeof item.rel === "string" ? item.rel.slice(0, 80) : "", sizes: typeof item.sizes === "string" ? item.sizes.slice(0, 40) : "" }];
  });
}

/**
 * Combines page-declared icons, Chrome's resolved tab icon and the conventional
 * /favicon.ico into one de-duplicated, quality-ordered list.
 */
export function buildFaviconCandidates({ tabFavIconUrl, pageUrl, candidates = [] } = {}) {
  const items = [];
  if (tabFavIconUrl) items.push({ url: tabFavIconUrl, rel: "tab" });
  for (const candidate of sanitizeCandidates(candidates)) items.push(candidate);
  try {
    const origin = new URL(pageUrl).origin;
    items.push({ url: `${origin}/favicon.ico`, rel: "fallback" });
    // Browsers probe these even when a site declares no <link rel=icon>; many
    // older sites only ship the Apple touch image.
    items.push({ url: `${origin}/apple-touch-icon.png`, rel: "apple-touch-icon", sizes: "180x180" });
    items.push({ url: `${origin}/apple-touch-icon-precomposed.png`, rel: "apple-touch-icon", sizes: "180x180" });
  } catch { /* page URL is not usable */ }

  const byURL = new Map();
  for (const item of items) {
    const candidate = normalizeCandidate(item);
    if (!candidate) continue;
    const previous = byURL.get(candidate.url);
    if (!previous) byURL.set(candidate.url, candidate);
    else {
      previous.priority = Math.max(previous.priority, candidate.priority);
      previous.sizes = previous.sizes || candidate.sizes;
    }
  }
  return [...byURL.values()]
    .sort((left, right) => right.priority - left.priority || declaredSize(right.sizes) - declaredSize(left.sizes))
    .slice(0, MAX_FAVICON_CANDIDATES);
}

function decodeBase64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function bytesToBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}

function decodeDataURL(url, maxBytes) {
  const comma = url.indexOf(",");
  if (comma < 0) return null;
  const meta = url.slice(5, comma);
  const payload = url.slice(comma + 1);
  let bytes;
  if (/;base64/i.test(meta)) {
    try { bytes = decodeBase64(payload); } catch { return null; }
  } else {
    try { bytes = new TextEncoder().encode(decodeURIComponent(payload)); } catch { return null; }
  }
  return bytes.length && bytes.length <= maxBytes ? bytes : null;
}

async function readCapped(response, maxBytes) {
  if (!response.body?.getReader) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    return buffer.length && buffer.length <= maxBytes ? buffer : null;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  if (!total) return null;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

async function fetchCandidate(candidate, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS, maxBytes = MAX_FAVICON_BYTES } = {}) {
  let bytes;
  if (candidate.url.startsWith("data:")) {
    bytes = decodeDataURL(candidate.url, maxBytes);
  } else {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(candidate.url, {
        signal: controller.signal,
        credentials: "omit",
        redirect: "follow",
        cache: "default",
        referrerPolicy: "no-referrer"
      });
      if (!response?.ok) return null;
      const declared = Number(response.headers?.get("content-length") || 0);
      if (declared > maxBytes) return null;
      bytes = await readCapped(response, maxBytes);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  if (!bytes) return null;
  const image = sniffImage(bytes);
  if (!image) return null;
  return { ...image, bytes, url: candidate.url, priority: candidate.priority };
}

/**
 * Fetches every candidate in parallel and returns the best usable image. Never
 * throws: a failed favicon must not block saving credentials.
 */
export async function fetchBestFavicon(candidates, options = {}) {
  const list = (Array.isArray(candidates) ? candidates : [])
    .map((candidate) => normalizeCandidate(candidate))
    .filter(Boolean)
    .slice(0, MAX_FAVICON_CANDIDATES);
  if (!list.length) return null;
  const results = (await Promise.all(list.map((candidate) => fetchCandidate(candidate, options)))).filter(Boolean);
  if (!results.length) return null;
  // Prefer raster images so the result also renders on older macOS versions where
  // NSImage cannot decode SVG; SVG is still used when it is all a site provides.
  const raster = results.filter((result) => result.mimeType !== "image/svg+xml");
  const pool = raster.length ? raster : results;
  pool.sort((left, right) => (right.width * right.height) - (left.width * left.height) || right.priority - left.priority || right.bytes.length - left.bytes.length);
  const best = pool[0];
  return {
    data: bytesToBase64(best.bytes),
    mimeType: best.mimeType,
    width: best.width,
    height: best.height,
    url: best.url,
    byteLength: best.bytes.length
  };
}
