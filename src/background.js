import { buildFaviconCandidates, fetchBestFavicon, sanitizeCandidates } from "./favicon.mjs";

const NATIVE_HOST = "com.passwordentry.auth";
// A Touch ID login can take a while to reach the security-code step. Only the
// entry reference is kept; the code itself is generated when the field appears,
// so a stale code from an earlier TOTP window is never filled.
const PENDING_LOGIN_TTL_MS = 5 * 60_000;
// A successful login often navigates to a dashboard, destroying the in-page save
// prompt. Keep the submitted credentials for a short while so the next page can
// offer the same prompt again.
const PENDING_SAVE_TTL_MS = 5 * 60_000;

function sameOrigin(left, right) {
  try { return new URL(left).origin === new URL(right).origin; } catch { return false; }
}

// Login pages are often hosted in an iframe, where a fixed overlay is clipped by
// the frame. Child frames therefore describe the prompt and the background relays
// it to the top frame of the same tab, which draws it unclipped. Only the shape of
// the prompt crosses the boundary; credentials stay in the owning frame.
function sanitizePrompt(prompt) {
  if (!prompt || typeof prompt !== "object" || typeof prompt.promptId !== "string" || !prompt.promptId) return null;
  const kind = prompt.kind === "save" ? "save" : "fill";
  const actions = (Array.isArray(prompt.actions) ? prompt.actions : []).slice(0, 8).map((action, index) => ({
    actionId: String(action?.actionId ?? index).slice(0, 40),
    label: String(action?.label ?? "").slice(0, 80),
    accountName: String(action?.accountName ?? "").slice(0, 120),
    accountUsername: String(action?.accountUsername ?? "").slice(0, 200)
  }));
  if (!actions.length) return null;
  return {promptId: prompt.promptId.slice(0, 80), kind, label: String(prompt.label ?? "").slice(0, 200), actions};
}

async function relayToFrame(tabId, frameId, message) {
  try {
    await chrome.tabs.sendMessage(tabId, message, {frameId});
    return true;
  } catch {
    // The target frame navigated away or has no content script (for example a PDF
    // viewer in the tab). Callers fall back to rendering in the child frame.
    return false;
  }
}

// The MV3 service worker can be suspended at any time and every navigation gets a
// fresh content script, so pending work is mirrored into chrome.storage.session.
function createSessionStore(storageKey) {
  const memory = new Map();
  function pruneExpired() {
    const now = Date.now();
    for (const [tabId, record] of memory) if (!record?.expiresAt || record.expiresAt <= now) memory.delete(tabId);
  }
  async function load() {
    try {
      const stored = (await chrome.storage.session.get(storageKey))[storageKey];
      if (stored && typeof stored === "object") for (const [tabId, record] of Object.entries(stored)) { const id = Number(tabId); if (!memory.has(id)) memory.set(id, record); }
    } catch { /* session storage is optional; the in-memory map still works */ }
    pruneExpired();
  }
  async function save() {
    pruneExpired();
    const stored = {};
    for (const [tabId, record] of memory) stored[tabId] = record;
    try { await chrome.storage.session.set({[storageKey]: stored}); } catch { /* best effort */ }
  }
  return {
    async get(tabId) {
      if (memory.has(tabId)) return memory.get(tabId);
      await load();
      return memory.get(tabId);
    },
    async set(tabId, record) {
      memory.set(tabId, record);
      await save();
    },
    async delete(tabId) {
      // Merge anything persisted by an earlier service-worker instance before
      // saving, so forgetting one tab does not drop records for other tabs.
      await load();
      memory.delete(tabId);
      await save();
    }
  };
}

const pendingLogins = createSessionStore("passwordEntryPendingLogins");
const pendingSaves = createSessionStore("passwordEntryPendingSaves");

// A site can expose several icons (SVG, 16px ICO, 180px Apple touch icon) and only
// some of them are reachable. Fetch them in parallel and keep the best one instead
// of trusting a single <link rel=icon>. Failures only mean the entry is saved
// without an icon, never that the save itself is lost.
async function resolveTabFavicon(tab, pageUrl, candidates = []) {
  const list = buildFaviconCandidates({tabFavIconUrl: tab?.favIconUrl, pageUrl, candidates});
  if (!list.length) return null;
  return fetchBestFavicon(list, {timeoutMs: 1800});
}

// Entries saved before this fix can be missing their icon. The extension retries
// once per origin every few hours when the site is visited again.
const FAVICON_BACKFILL_RETRY_MS = 6 * 60 * 60_000;
const faviconBackfillsInFlight = new Set();

async function faviconBackfillAllowed(pageUrl) {
  try {
    const origin = new URL(pageUrl).origin;
    const stored = (await chrome.storage.session.get("passwordEntryFaviconAttempts")).passwordEntryFaviconAttempts || {};
    const attemptedAt = Number(stored[origin] || 0);
    return !attemptedAt || Date.now() - attemptedAt > FAVICON_BACKFILL_RETRY_MS;
  } catch { return true; }
}

async function rememberFaviconBackfill(pageUrl) {
  try {
    const origin = new URL(pageUrl).origin;
    const stored = (await chrome.storage.session.get("passwordEntryFaviconAttempts")).passwordEntryFaviconAttempts || {};
    stored[origin] = Date.now();
    await chrome.storage.session.set({passwordEntryFaviconAttempts: stored});
  } catch { /* session storage is optional */ }
}

async function nativeRequest(request) {
  try {
    const response = await chrome.runtime.sendNativeMessage(NATIVE_HOST, request);
    if (!response?.ok) throw new Error(response?.error || "桌面端请求失败");
    return response;
  } catch (error) {
    throw new Error(error?.message || "Password Entry 桌面端未运行");
  }
}

async function loginCheck(url, username, password) {
  if (!url || !username || typeof password !== "string") return {existing: false, changed: false};
  let state;
  try { state = await nativeRequest({action: "list_matches", url}); }
  catch { return {existing: false, changed: false}; }
  const match = (state.entries || []).find((entry) => entry.username === username);
  if (!match) return {existing: false, changed: false};
  try {
    const stored = await nativeRequest({action: "fill_login", url, entryId: match.id});
    return {existing: true, changed: stored.password !== password};
  } catch {
    return {existing: true, changed: true};
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  pendingLogins.delete(tabId).catch(() => {});
  pendingSaves.delete(tabId).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    switch (message.type) {
      case "GET_STATE": {
        try { const state = await nativeRequest({action: "status"}); sendResponse({ok: true, ...state, running: true}); }
        catch { sendResponse({ok: true, running: false, unlocked: false, initialized: false}); }
        break;
      }
      case "PAGE_HINT": {
        try {
          const state = await nativeRequest({action: "list_matches", url: message.url});
          const entries = (state.entries || []).map(({id, name, username, hasTotp, domains, origins, faviconData}) => ({id, name, username, hasTotp, domains, origins, hasIcon: Boolean(faviconData)}));
          sendResponse({ok: true, available: Boolean(entries.length), entries});
        }
        catch { sendResponse({ok: true, available: false, entries: []}); }
        break;
      }
      case "LIST_MATCHES": sendResponse({ok: true, ...(await nativeRequest({action: "list_matches", url: message.url}))}); break;
      case "CHECK_LOGIN": sendResponse({ok: true, ...(await loginCheck(message.url, message.username, message.password))}); break;
      case "FILL_LOGIN": sendResponse({ok: true, ...(await nativeRequest({action: "fill_login", url: message.url, entryId: message.entryId}))}); break;
      case "FILL_LOGIN_WITH_TOTP": {
        const tabId = sender.tab?.id;
        if (tabId == null) throw new Error("无法识别当前浏览器标签页");
        const login = await nativeRequest({action: "fill_login", url: message.url, entryId: message.entryId});
        // Authenticate with Touch ID up front and validate the entry's TOTP config.
        const totp = await nativeRequest({action: "generate_totp", url: message.url, entryId: message.entryId});
        if (!totp.code) throw new Error("桌面端没有返回验证码");
        await pendingLogins.set(tabId, {entryId: message.entryId, url: message.url, expiresAt: Date.now() + PENDING_LOGIN_TTL_MS});
        sendResponse({ok: true, username: login.username, password: login.password});
        break;
      }
      case "FILL_TOTP": sendResponse({ok: true, ...(await nativeRequest({action: "generate_totp", url: message.url, entryId: message.entryId}))}); break;
      case "GET_PENDING_TOTP": {
        const tabId = sender.tab?.id;
        const pending = tabId == null ? undefined : await pendingLogins.get(tabId);
        if (!pending || pending.expiresAt <= Date.now() || !sameOrigin(pending.url, message.url)) {
          if (tabId != null && pending && pending.expiresAt <= Date.now()) await pendingLogins.delete(tabId);
          sendResponse({ok: true});
          break;
        }
        try {
          const totp = await nativeRequest({action: "generate_totp", url: pending.url, entryId: pending.entryId});
          sendResponse({ok: true, code: totp.code, entryId: pending.entryId});
        } catch (error) {
          // Do not keep retrying (and re-prompting Touch ID) on every page mutation.
          await pendingLogins.delete(tabId);
          sendResponse({ok: false, error: error.message});
        }
        break;
      }
      case "CLEAR_PENDING_TOTP": {
        if (sender.tab?.id != null) await pendingLogins.delete(sender.tab.id);
        sendResponse({ok: true});
        break;
      }
      case "FETCH_FAVICON": {
        const pageUrl = message.url || sender.tab?.url || "";
        const candidates = Array.isArray(message.candidates) && message.candidates.length
          ? message.candidates
          : (message.iconUrl ? [{url: message.iconUrl}] : []);
        const icon = await resolveTabFavicon(sender.tab, pageUrl, candidates);
        if (!icon) throw new Error("网站图标加载失败");
        sendResponse({ok: true, data: icon.data, mimeType: icon.mimeType});
        break;
      }
      case "ENSURE_FAVICON": {
        // Older entries may have been saved when the one-shot favicon fetch failed.
        // Retry here, but only once per origin every few hours and only for entries
        // that still have no icon.
        const pageUrl = message.url || sender.tab?.url || "";
        const tab = sender.tab || (typeof message.tabFavIconUrl === "string" && message.tabFavIconUrl ? {favIconUrl: message.tabFavIconUrl} : undefined);
        let origin;
        try { origin = new URL(pageUrl).origin; } catch { sendResponse({ok: true, updated: 0}); break; }
        if (faviconBackfillsInFlight.has(origin)) { sendResponse({ok: true, updated: 0}); break; }
        let missing = [];
        try {
          const state = await nativeRequest({action: "list_matches", url: pageUrl});
          missing = (state.entries || []).filter((entry) => !entry.faviconData);
        } catch { sendResponse({ok: true, updated: 0}); break; }
        if (!missing.length) { sendResponse({ok: true, updated: 0}); break; }
        if (!(await faviconBackfillAllowed(pageUrl))) { sendResponse({ok: true, updated: 0, skipped: true}); break; }
        faviconBackfillsInFlight.add(origin);
        try {
          const icon = await resolveTabFavicon(tab, pageUrl, message.candidates || []);
          if (!icon) { await rememberFaviconBackfill(pageUrl); sendResponse({ok: true, updated: 0}); break; }
          let updated = 0;
          for (const entry of missing) {
            try {
              const result = await nativeRequest({action: "save_favicon", entryId: entry.id, faviconData: icon.data, faviconMimeType: icon.mimeType});
              if (result?.saved) updated += 1;
            } catch { /* try the remaining entries */ }
          }
          if (!updated) await rememberFaviconBackfill(pageUrl);
          sendResponse({ok: true, updated});
        } finally { faviconBackfillsInFlight.delete(origin); }
        break;
      }
      case "PENDING_SAVE": {
        const tabId = sender.tab?.id;
        if (tabId == null) throw new Error("无法识别当前浏览器标签页");
        if (!message.url || !message.username || typeof message.password !== "string") { sendResponse({ok: false, error: "登录信息无效"}); break; }
        const check = await loginCheck(message.url, message.username, message.password);
        if (check.existing && !check.changed) {
          // Already stored with the same password: nothing to prompt about.
          await pendingSaves.delete(tabId);
        } else {
          // Keep the icon candidates captured on the login page: a full-page
          // navigation destroys that DOM before the user clicks "保存登录".
          await pendingSaves.set(tabId, {url: message.url, name: message.name || "", username: message.username, password: message.password, iconCandidates: sanitizeCandidates(message.candidates), existing: check.existing, changed: check.changed, expiresAt: Date.now() + PENDING_SAVE_TTL_MS});
        }
        sendResponse({ok: true, ...check});
        break;
      }
      case "GET_PENDING_SAVE": {
        const tabId = sender.tab?.id;
        const pending = tabId == null ? undefined : await pendingSaves.get(tabId);
        if (!pending || pending.expiresAt <= Date.now() || !sameOrigin(pending.url, message.url)) {
          if (tabId != null && pending && pending.expiresAt <= Date.now()) await pendingSaves.delete(tabId);
          sendResponse({ok: true, pending: false});
          break;
        }
        sendResponse({ok: true, pending: true, existing: Boolean(pending.existing), changed: Boolean(pending.changed), name: pending.name || ""});
        break;
      }
      case "SAVE_PENDING_LOGIN": {
        const tabId = sender.tab?.id;
        const pending = tabId == null ? undefined : await pendingSaves.get(tabId);
        if (!pending || pending.expiresAt <= Date.now()) {
          if (tabId != null) await pendingSaves.delete(tabId);
          sendResponse({ok: false, error: "登录信息已过期，请重新登录后再保存"});
          break;
        }
        // Save under the URL that produced the credentials, not the post-login page.
        const name = pending.name || (() => { try { return new URL(pending.url).hostname; } catch { return "登录项"; } })();
        // Resolve the icon in the background: content scripts are destroyed by the
        // post-login navigation, so fetching there could lose the icon entirely.
        // A failed icon never blocks the credential save.
        const icon = await resolveTabFavicon(sender.tab, pending.url, sanitizeCandidates([...(pending.iconCandidates || []), ...(message.candidates || [])]));
        const response = await nativeRequest({action: "save_login", url: pending.url, name, username: pending.username, password: pending.password, faviconData: icon?.data ?? message.faviconData, faviconMimeType: icon?.mimeType ?? message.faviconMimeType});
        await pendingSaves.delete(tabId);
        sendResponse({ok: true, ...response});
        break;
      }
      case "CLEAR_PENDING_SAVE": {
        if (sender.tab?.id != null) await pendingSaves.delete(sender.tab.id);
        sendResponse({ok: true});
        break;
      }
      case "SAVE_LOGIN": sendResponse({ok: true, ...(await nativeRequest({action: "save_login", url: message.url, name: message.name, username: message.username, password: message.password, faviconData: message.faviconData, faviconMimeType: message.faviconMimeType}))}); break;
      case "SHOW_FRAME_PROMPT": {
        const tabId = sender.tab?.id;
        const frameId = sender.frameId ?? 0;
        const prompt = sanitizePrompt(message.prompt);
        // Only a sub-frame has a reason to ask the top frame for UI; a request from
        // the top frame itself would be a duplicate.
        if (tabId == null || frameId === 0 || !prompt) { sendResponse({ok: false, error: "无法显示提示"}); break; }
        sendResponse(await relayToFrame(tabId, 0, {type: "RENDER_FRAME_PROMPT", frameId, prompt}) ? {ok: true} : {ok: false, error: "顶层页面不可用"});
        break;
      }
      case "UPDATE_FRAME_PROMPT": {
        const tabId = sender.tab?.id;
        const frameId = sender.frameId ?? 0;
        if (tabId != null && frameId !== 0 && message.promptId) {
          await relayToFrame(tabId, 0, {type: "UPDATE_FRAME_PROMPT", promptId: String(message.promptId), label: String(message.label ?? "").slice(0, 300)});
        }
        sendResponse({ok: true});
        break;
      }
      case "HIDE_FRAME_PROMPT": {
        const tabId = sender.tab?.id;
        const frameId = sender.frameId ?? 0;
        if (tabId != null && frameId !== 0 && message.promptId) {
          await relayToFrame(tabId, 0, {type: "HIDE_FRAME_PROMPT", promptId: String(message.promptId)});
        }
        sendResponse({ok: true});
        break;
      }
      case "RUN_FRAME_PROMPT_ACTION": {
        const tabId = sender.tab?.id;
        const frameId = Number(message.frameId);
        // The click happens in the top frame, which relays the owning frame id back.
        if (tabId == null || (sender.frameId ?? 0) !== 0 || !Number.isInteger(frameId) || frameId <= 0 || !message.promptId) {
          sendResponse({ok: false, error: "无法定位提示所属页面"});
          break;
        }
        try {
          const response = await chrome.tabs.sendMessage(tabId, {type: "RUN_FRAME_PROMPT_ACTION", promptId: String(message.promptId), actionId: String(message.actionId ?? "")}, {frameId});
          sendResponse(response && typeof response === "object" ? response : {ok: true});
        } catch {
          sendResponse({ok: false, error: "页面已失效"});
        }
        break;
      }
      default: throw new Error("未知请求");
    }
  })().catch((error) => sendResponse({ok: false, error: error.message}));
  return true;
});
