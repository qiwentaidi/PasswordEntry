function visibleInputs(root = document) {
  return [...root.querySelectorAll("input")].filter((input) => {
    const style = getComputedStyle(input);
    if (style.display === "none" || style.visibility === "hidden" || input.getClientRects().length === 0 || input.disabled) return false;
    // Single-page apps often keep a closed login dialog mounted and only fade it out
    // with opacity, which the checks above miss. Skip inputs the browser considers
    // effectively invisible so a logged-in shell does not advertise a login prompt.
    if (typeof input.checkVisibility === "function" && !input.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})) return false;
    return true;
  });
}
function inputHint(input) {
  return `${input.name} ${input.id} ${input.autocomplete} ${input.placeholder}`;
}
function isOtpInput(input) {
  return input.type !== "password" && (input.autocomplete === "one-time-code" || /otp|totp|2fa|mfa|auth|verification|security|code|token|安全码|验证码|动态密码|一次性/i.test(inputHint(input)));
}
function isUsernameInput(input) {
  return input.type !== "password" && !isOtpInput(input) && (input.type === "email" || input.autocomplete === "username" || input.autocomplete === "email" || input.autocomplete === "tel" || /user|email|login|account|phone|mobile|tel|手机号|手机|账号|账户|用户名|邮箱/i.test(inputHint(input)));
}
function findFields(root = document) {
  const inputs = visibleInputs(root);
  const passwordInputs = inputs.filter((input) => input.type === "password");
  const password = passwordInputs[0];
  const passwordScope = password?.closest("form,[role=dialog],[aria-modal=true]");
  const scopedInputs = passwordScope ? visibleInputs(passwordScope) : inputs;
  // A security-code field is often the only text input on the MFA step; never treat it as a username.
  const textCandidates = (list) => list.filter((input) => !isOtpInput(input) && (input.type === "email" || input.type === "text"));
  const username = scopedInputs.find(isUsernameInput) || textCandidates(scopedInputs)[0] || inputs.find(isUsernameInput) || textCandidates(inputs)[0];
  const otp = inputs.find(isOtpInput);
  return {username, password, passwordCount: passwordInputs.length, otp};
}
function isLoginLikePage(fields) {
  if (fields.otp) return true;
  if (!fields.username && (!fields.password || fields.passwordCount !== 1)) return false;
  const elements = [...document.querySelectorAll("form, input, button")].slice(0, 80);
  const structuralHints = `${document.title} ${location.pathname} ${location.hash} ${elements.map((element) => `${element.getAttribute("name") || ""} ${element.getAttribute("id") || ""} ${element.getAttribute("placeholder") || ""} ${element.getAttribute("autocomplete") || ""} ${element.getAttribute("type") || ""}`).join(" ")}`;
  const buttonText = elements.filter((element) => element.matches("button, input[type=submit], [role=button]")).map((element) => element.textContent || element.value || "").join(" ");
  const loginMarker = /login|signin|sign-in|auth|用户名|登录|登陆/i.test(`${structuralHints} ${buttonText}`);
  const blockedMarker = /settings|setting|profile|change-password|password-reset|账户设置|安全设置|修改密码|重置密码/i.test(structuralHints);
  if (blockedMarker && !loginMarker) return false;
  return loginMarker || /密码|password/i.test(structuralHints);
}
function setValue(input, value) {
  if (!input || typeof value !== "string") return false;
  input.focus({preventScroll: true});
  // Sites such as Alibaba Cloud prefill part of the username (the enterprise alias
  // suffix), so an explicit fill must replace the current value instead of only
  // filling empty inputs. Use the native setter so React/Vue state stays in sync.
  if (input.value !== value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", {bubbles: true, composed: true}));
    input.dispatchEvent(new Event("change", {bubbles: true, composed: true}));
    if (input.value !== value) {
      // Frameworks that ignore synthetic events still accept real text insertion.
      try {
        input.select();
        document.execCommand?.("insertText", false, value);
      } catch { /* fall through to the native setter */ }
      if (input.value !== value) setter?.call(input, value);
      input.dispatchEvent(new Event("input", {bubbles: true, composed: true}));
      input.dispatchEvent(new Event("change", {bubbles: true, composed: true}));
    }
  }
  return input.value === value;
}
async function fillLogin(entryId) { const response = await chrome.runtime.sendMessage({type: "FILL_LOGIN", url: location.href, entryId}); if (!response?.ok) throw new Error(response?.error || "填充失败"); const fields = findFields(); const usernameFilled = setValue(fields.username, response.username); const passwordFilled = setValue(fields.password, response.password); if (!(usernameFilled || passwordFilled)) throw new Error("没有找到可填充的登录字段"); }
const ADVANCE_LABEL = /^(下一步|继续|登录|登陆|提交|提交验证|验证|确认|确定|next|continue|log ?in|sign ?in|submit|verify|confirm)$/i;
function findAdvanceButton(field) {
  // Stay inside the form/dialog that owns the field so unrelated "login" links elsewhere are ignored.
  const scope = field?.closest("form,[role=dialog],[aria-modal=true]") || document;
  return [...scope.querySelectorAll("button, input[type=submit], [role=button]")].find((element) => {
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && element.getClientRects().length > 0 && !element.disabled && ADVANCE_LABEL.test((element.innerText || element.value || element.textContent || "").trim());
  });
}
let lastAdvancedButton = null;
let lastAdvancedAt = 0;
function advanceAfterFill(role, value) {
  const startedAt = Date.now();
  const attempt = () => {
    const field = findFields()[role];
    // If the step already changed, the field is gone or rewritten; do not click a
    // button that belongs to the next page.
    if (!field || field.value !== value) {
      if (Date.now() - startedAt < 2000) setTimeout(attempt, 200);
      return;
    }
    const button = findAdvanceButton(field);
    if (button) {
      if (button === lastAdvancedButton && Date.now() - lastAdvancedAt < 1200) return;
      lastAdvancedButton = button;
      lastAdvancedAt = Date.now();
      button.click();
      return;
    }
    // The site may enable its submit button a moment after the input event.
    if (Date.now() - startedAt < 2000) setTimeout(attempt, 200);
  };
  setTimeout(attempt, 80);
}
let pendingSecureFill = null;
let pendingSecureFillObserver = null;
let pendingSecureFillTimer = null;
let pendingSecureFillExpiry = null;
function stopPendingSecureFill() {
  pendingSecureFillObserver?.disconnect();
  pendingSecureFillObserver = null;
  clearTimeout(pendingSecureFillTimer);
  pendingSecureFillTimer = null;
  clearTimeout(pendingSecureFillExpiry);
  pendingSecureFillExpiry = null;
  pendingSecureFill = null;
  lastAdvancedButton = null;
}
function fillPendingField(key, initialKey, input) {
  const desired = pendingSecureFill[key];
  if (!desired || !input) return null;
  if (input.value === desired) { pendingSecureFill[key] = null; return null; }
  // Only replace an empty field or the value the page had when the fill started (for
  // example Alibaba Cloud's prefilled alias suffix). Do not overwrite what the user typed.
  const initial = pendingSecureFill[initialKey];
  if (input.value && initial !== null && input.value !== initial) { pendingSecureFill[key] = null; return null; }
  if (!setValue(input, desired)) return null;
  pendingSecureFill[key] = null;
  return desired;
}
function flushPendingSecureFill() {
  if (!pendingSecureFill) return;
  if (Date.now() > pendingSecureFill.expiresAt) { stopPendingSecureFill(); return; }
  const fields = findFields();
  let filledRole = null;
  let filledValue = null;
  const username = fillPendingField("username", "initialUsername", fields.username);
  if (username) { filledRole = "username"; filledValue = username; }
  const password = fillPendingField("password", "initialPassword", fields.password);
  if (password && !filledRole) { filledRole = "password"; filledValue = password; }
  if (filledRole) advanceAfterFill(filledRole, filledValue);
  if (!pendingSecureFill.username && !pendingSecureFill.password) stopPendingSecureFill();
}
function startPendingSecureFill(response) {
  stopPendingSecureFill();
  const fields = findFields();
  pendingSecureFill = {
    username: response.username || null,
    password: response.password || null,
    initialUsername: fields.username?.value ?? null,
    initialPassword: fields.password?.value ?? null,
    expiresAt: Date.now() + 90_000
  };
  // Keep the fill prompt out of the way while the multi-step form advances.
  suppressFillPromptUntil = Date.now() + 3000;
  flushPendingSecureFill();
  if (!pendingSecureFill) return;
  pendingSecureFillObserver = new MutationObserver(() => {
    clearTimeout(pendingSecureFillTimer);
    pendingSecureFillTimer = setTimeout(flushPendingSecureFill, 40);
  });
  pendingSecureFillObserver.observe(document.documentElement, {childList: true, subtree: true, attributes: true});
  pendingSecureFillExpiry = setTimeout(() => stopPendingSecureFill(), 90_000);
}
async function fillLoginWithTotp(entryId) {
  const fields = findFields();
  if (!fields.username && !fields.password) throw new Error("没有找到可填充的登录字段");
  const response = await chrome.runtime.sendMessage({type: "FILL_LOGIN_WITH_TOTP", url: location.href, entryId});
  if (!response?.ok) throw new Error(response?.error || "Touch ID 登录失败");
  startPendingSecureFill(response);
}
let lastOtpFill = {value: "", at: 0};
function rememberOtpFill(value) { lastOtpFill = {value, at: Date.now()}; }
async function fillTotp(entryId) { const response = await chrome.runtime.sendMessage({type: "FILL_TOTP", url: location.href, entryId}); if (!response?.ok) throw new Error(response?.error || "验证码填充失败"); if (!setValue(findFields().otp, response.code)) throw new Error("没有找到验证码字段"); rememberOtpFill(response.code); }
function styleButton(button) { button.style.cssText = "border:0;border-radius:7px;padding:6px 9px;cursor:pointer;background:#fff;color:#16202a;font:12px -apple-system,BlinkMacSystemFont,sans-serif"; }
let suppressFillPromptUntil = 0;
let saveRequestInFlight = false;
let restoreSaveInFlight = false;

// Closing (or using) the fill prompt must keep it closed for that form. A short
// animation guard was not enough: the prompt is refreshed every 1.5s, so it came
// straight back on single-page apps that keep a login form or a password field on
// screen after the user is already signed in.
const FILL_PROMPT_DISMISS_TTL_MS = 30 * 60_000;
let dismissedFillPrompt = null;
function fillPromptKey(fields) {
  const describe = (input) => input ? `${input.id}|${input.name}|${input.type}` : "";
  // The security-code step is a different form even when the login card stays on
  // screen, so it must be allowed to offer "fill code" again. The URL is deliberately
  // not part of the key: single-page apps keep the same form across routes, and a
  // dismissal should survive those route changes. A remounted form resets it.
  return `${describe(fields.username)}|${describe(fields.password)}|${describe(fields.otp)}`;
}
function rememberFillPromptDismissed(fields) {
  const element = fields.password || fields.username;
  if (!element) return;
  dismissedFillPrompt = {element, key: fillPromptKey(fields), at: Date.now()};
}
function fillPromptWasDismissed(fields) {
  const record = dismissedFillPrompt;
  if (!record) return false;
  // A remounted form (logout, route change, dialog reopened) is a new page state and
  // may offer the prompt again; the same node that was dismissed stays dismissed.
  if (!record.element.isConnected || Date.now() - record.at > FILL_PROMPT_DISMISS_TTL_MS) { dismissedFillPrompt = null; return false; }
  return record.element === (fields.password || fields.username) && record.key === fillPromptKey(fields);
}

// Login forms are frequently hosted in a small iframe (Alibaba Mail, several SSO
// and OAuth panels). A fixed overlay created inside that frame is clipped by the
// frame, which confined the prompt to the login card. Prompts are therefore always
// rendered by the top frame: a sub-frame asks the background to show it, and the
// clicked action travels back to the frame that owns the form. If the top frame
// cannot render (for example a PDF viewer), the sub-frame falls back to a local
// prompt so the feature keeps working.
const PROMPT_FILL = "fill";
const PROMPT_SAVE = "save";
const PROMPT_LAYER_ID = "password-entry-prompt-layer";
const isTopFrame = (() => { try { return window.top === window; } catch { return true; } })();
const renderedPrompts = new Map();
const framePrompts = new Map();
const activePrompts = new Map();
let promptSeed = 0;
function newPromptId(kind) { promptSeed += 1; return `${kind}-${Date.now().toString(36)}-${promptSeed}`; }
function promptLayer() {
  let layer = document.getElementById(PROMPT_LAYER_ID);
  if (!layer) {
    layer = document.createElement("div");
    layer.id = PROMPT_LAYER_ID;
    layer.style.cssText = "position:fixed;right:0;bottom:0;z-index:2147483647;display:flex;flex-direction:column;align-items:flex-end;gap:10px;padding:0 20px 20px 0;pointer-events:none";
    document.documentElement.appendChild(layer);
  }
  return layer;
}
function removeRenderedPrompt(promptId) {
  const entry = renderedPrompts.get(promptId);
  if (entry) { renderedPrompts.delete(promptId); entry.host.remove(); }
  const layer = document.getElementById(PROMPT_LAYER_ID);
  if (layer && !layer.childElementCount) layer.remove();
}
function renderPrompt({promptId, kind, labelText, actions, frameId = null, onDismiss = null}) {
  // One prompt per kind is enough: after a full-page login navigation both the top
  // page and the login iframe can notice the same pending save, and two stacked
  // cards would be confusing.
  const stale = [...renderedPrompts].filter(([id, entry]) => entry.kind === kind && id !== promptId).map(([id]) => id);
  for (const id of stale) removeRenderedPrompt(id);
  const host = document.createElement("div");
  host.id = `password-entry-prompt-${promptId}`;
  host.dataset.promptKind = kind;
  host.dataset.promptId = promptId;
  host.style.cssText = "pointer-events:auto";
  const shadow = host.attachShadow({mode: "closed"});
  const box = document.createElement("div");
  box.style.cssText = "width:360px;max-width:calc(100vw - 40px);font:13px -apple-system,BlinkMacSystemFont,sans-serif;background:#fff;color:#182230;border:1px solid #dfe6f0;border-radius:14px;padding:14px;box-shadow:0 14px 38px rgba(18,38,63,.18),0 2px 8px rgba(18,38,63,.08);display:flex;flex-direction:column;gap:11px";
  const header = document.createElement("div"); header.style.cssText = "display:flex;align-items:flex-start;gap:9px";
  const mark = document.createElement("span"); mark.textContent = "✦"; mark.style.cssText = "width:25px;height:25px;flex:0 0 25px;border-radius:8px;display:grid;place-items:center;background:#e9f1ff;color:#2166d1;font-size:14px;font-weight:700";
  const heading = document.createElement("div"); heading.style.cssText = "min-width:0;flex:1;display:flex;flex-direction:column;gap:2px";
  const brand = document.createElement("strong"); brand.textContent = "Password Entry"; brand.style.cssText = "font-size:13px;line-height:18px;letter-spacing:-.1px";
  const label = document.createElement("span"); label.textContent = labelText; label.style.cssText = "color:#64748b;font-size:11px;line-height:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
  heading.append(brand, label);
  const close = document.createElement("button"); close.textContent = "×"; close.setAttribute("aria-label", "关闭"); close.style.cssText = "width:24px;height:24px;border:0;border-radius:7px;background:transparent;color:#718096;font-size:18px;line-height:20px;padding:0;cursor:pointer";
  close.addEventListener("mouseenter", () => { close.style.background = "#f1f5f9"; }); close.addEventListener("mouseleave", () => { close.style.background = "transparent"; });
  close.addEventListener("click", () => {
    removeRenderedPrompt(promptId);
    // A remote prompt must also clear the owning frame's state, otherwise that
    // frame keeps believing the prompt is still on screen.
    if (frameId != null) { chrome.runtime.sendMessage({type: "RUN_FRAME_PROMPT_ACTION", frameId, promptId, actionId: "__dismiss"}).catch(() => {}); return; }
    onDismiss?.();
  });
  header.append(mark, heading, close); box.append(header);
  const actionList = document.createElement("div"); actionList.style.cssText = "display:flex;flex-direction:column;gap:7px";
  const runAction = async (action) => {
    if (typeof action.run === "function") {
      try { await action.run(); removeRenderedPrompt(promptId); }
      catch (error) { label.textContent = error?.message || "操作失败"; }
      return;
    }
    try {
      const response = await chrome.runtime.sendMessage({type: "RUN_FRAME_PROMPT_ACTION", frameId, promptId, actionId: action.actionId});
      // A successful action, or a frame that navigated away mid-action, leaves the
      // prompt meaningful no longer; remove it here instead of waiting for a hide
      // message that a destroyed content script can no longer send.
      if (response?.ok || response?.error === "页面已失效" || response?.error === "提示已失效") { removeRenderedPrompt(promptId); return; }
      label.textContent = response?.error || "操作失败";
    } catch { label.textContent = "操作失败"; }
  };
  for (const action of actions) {
    const row = document.createElement("div");
    if (action.accountName || action.accountUsername) {
      row.style.cssText = "display:flex;align-items:center;gap:9px;padding:9px;border:1px solid #e6ebf2;border-radius:10px;background:#fbfcfe";
      const avatar = document.createElement("span"); avatar.textContent = [...(action.accountName || action.accountUsername || "?")].find((character) => /[\p{L}\p{N}]/u.test(character)) || "?"; avatar.style.cssText = "width:28px;height:28px;flex:0 0 28px;border-radius:50%;display:grid;place-items:center;background:#e8f1ff;color:#2166d1;font-size:12px;font-weight:700";
      const account = document.createElement("div"); account.style.cssText = "min-width:0;flex:1;display:flex;flex-direction:column;gap:2px";
      const name = document.createElement("strong"); name.textContent = action.accountName || "登录项"; name.style.cssText = "font-size:11px;line-height:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";
      const username = document.createElement("span"); username.textContent = action.accountUsername || ""; username.style.cssText = "color:#718096;font-size:10px;line-height:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";
      account.append(name, username);
      const button = document.createElement("button"); button.textContent = action.label; button.style.cssText = "border:0;border-radius:8px;padding:7px 10px;background:#2166d1;color:#fff;cursor:pointer;font:600 11px -apple-system,BlinkMacSystemFont,sans-serif;white-space:nowrap";
      button.addEventListener("mouseenter", () => { button.style.background = "#1854b4"; }); button.addEventListener("mouseleave", () => { button.style.background = "#2166d1"; });
      button.addEventListener("click", () => runAction(action));
      row.append(avatar, account, button);
    } else {
      row.style.cssText = "display:flex;justify-content:flex-end";
      const button = document.createElement("button"); button.textContent = action.label; styleButton(button); button.style.cssText += ";background:#2166d1;color:#fff;font-weight:600";
      button.addEventListener("click", () => runAction(action)); row.append(button);
    }
    actionList.append(row);
  }
  box.append(actionList); shadow.append(box);
  renderedPrompts.set(promptId, {host, kind, setLabel: (text) => { label.textContent = text; }});
  promptLayer().append(host);
}
function showPromptLocally(kind, labelText, actions, options = {}) {
  const promptId = newPromptId(kind);
  const prepared = actions.map((action) => ({
    ...action,
    run: async () => {
      await action.run();
      suppressFillPromptUntil = Math.max(suppressFillPromptUntil, Date.now() + 1500);
      options.onComplete?.();
    }
  }));
  renderPrompt({promptId, kind, labelText, actions: prepared, onDismiss: () => {
    suppressFillPromptUntil = Date.now() + 1500;
    options.onDismiss?.();
  }});
}
function runFrameAction(promptId, actionId) {
  const record = framePrompts.get(promptId);
  if (!record) return Promise.resolve({ok: false, error: "提示已失效"});
  if (actionId === "__dismiss") {
    suppressFillPromptUntil = Date.now() + 1500;
    try { record.onDismiss?.(); } finally { hideFramePrompt(promptId); }
    return Promise.resolve({ok: true});
  }
  const run = record.runners.get(actionId);
  if (!run) return Promise.resolve({ok: false, error: "操作不存在"});
  return Promise.resolve().then(run).then(() => {
    suppressFillPromptUntil = Math.max(suppressFillPromptUntil, Date.now() + 1500);
    record.onComplete?.();
    hideFramePrompt(promptId);
    return {ok: true};
  }).catch((error) => {
    const message = error?.message || "操作失败";
    // Show the failure where the button was clicked: in this frame for a local
    // fallback prompt, in the top frame for a relayed one.
    const rendered = renderedPrompts.get(promptId);
    if (rendered) rendered.setLabel(message);
    else chrome.runtime.sendMessage({type: "UPDATE_FRAME_PROMPT", promptId, label: message}).catch(() => {});
    return {ok: false, error: message};
  });
}
function hideFramePrompt(promptId) {
  const record = framePrompts.get(promptId);
  if (!record) { removeRenderedPrompt(promptId); return; }
  framePrompts.delete(promptId);
  if (activePrompts.get(record.kind) === promptId) activePrompts.delete(record.kind);
  if (renderedPrompts.has(promptId) || isTopFrame) removeRenderedPrompt(promptId);
  else chrome.runtime.sendMessage({type: "HIDE_FRAME_PROMPT", promptId}).catch(() => {});
}
function requestPrompt(kind, labelText, actions, options = {}) {
  const promptId = newPromptId(kind);
  const definitions = actions.map((action, index) => ({
    actionId: String(index),
    label: action.label,
    accountName: action.accountName,
    accountUsername: action.accountUsername
  }));
  const runners = new Map(actions.map((action, index) => [String(index), action.run]));
  framePrompts.set(promptId, {runners, onDismiss: options.onDismiss || null, onComplete: options.onComplete || null, kind});
  activePrompts.set(kind, promptId);
  const renderHere = () => {
    if (!framePrompts.has(promptId)) return; // already hidden while the request was in flight
    renderPrompt({
      promptId,
      kind,
      labelText,
      actions: definitions.map((definition) => ({...definition, run: () => runFrameAction(promptId, definition.actionId)})),
      onDismiss: () => { runFrameAction(promptId, "__dismiss"); }
    });
  };
  chrome.runtime.sendMessage({type: "SHOW_FRAME_PROMPT", prompt: {promptId, kind, label: labelText, actions: definitions}})
    .then((response) => { if (!response?.ok) renderHere(); })
    .catch(renderHere);
}
function showPrompt(kind, labelText, actions, options = {}) {
  if (isTopFrame) showPromptLocally(kind, labelText, actions, options);
  else requestPrompt(kind, labelText, actions, options);
}
function hasPrompt(kind) {
  if (isTopFrame) return Boolean(document.querySelector(`[data-prompt-kind="${kind}"]`));
  return activePrompts.has(kind);
}
function hidePrompt(kind) {
  if (isTopFrame) {
    for (const node of document.querySelectorAll(`[data-prompt-kind="${kind}"]`)) removeRenderedPrompt(node.dataset.promptId);
    return;
  }
  const promptId = activePrompts.get(kind);
  if (promptId) hideFramePrompt(promptId);
}
async function showFillPrompt() {
  if (hasPrompt(PROMPT_SAVE)) return;
  const fields = findFields(); if (!isLoginLikePage(fields)) return;
  if (fillPromptWasDismissed(fields)) return;
  // Keep the prompt hidden only for the code this session just filled; an existing
  // (possibly rejected) code must not permanently suppress the retry actions.
  if (fields.otp && lastOtpFill.value && fields.otp.value === lastOtpFill.value && Date.now() - lastOtpFill.at < 30_000) return;
  const response = await chrome.runtime.sendMessage({type: "PAGE_HINT", url: location.href}); if (!response?.available) return;
  const entries = response.entries || [];
  requestMissingFavicons(entries);
  const actions = entries.flatMap((entry) => {
    const account = entry.username || entry.name || "登录项";
    const entryActions = [];
    if (fields.username || fields.password) entryActions.push({label: entry.hasTotp ? "Touch ID 登录" : "填充登录", accountName: entry.name, accountUsername: account, run: entry.hasTotp ? () => fillLoginWithTotp(entry.id) : () => fillLogin(entry.id)});
    if (fields.otp && entry.hasTotp) entryActions.push({label: "填充验证码", accountName: entry.name, accountUsername: account, run: () => fillTotp(entry.id)});
    return entryActions;
  });
  if (actions.length) showPrompt(PROMPT_FILL, entries.length > 1 ? `匹配的登录项 · ${entries.length} 个账号` : (entries[0]?.name || "匹配的登录项"), actions, {
    onDismiss: () => rememberFillPromptDismissed(fields),
    onComplete: () => rememberFillPromptDismissed(fields)
  });
}
// Several icon declarations are common (SVG, ICO and Apple touch icons); collect
// all of them and let the background pick whichever one actually loads.
function pageFaviconCandidates() {
  const candidates = [];
  const add = (href, rel, sizes) => {
    if (!href) return;
    try {
      const url = new URL(href, location.href);
      if (!/^https?:$/.test(url.protocol)) return;
      candidates.push({url: url.href, rel: rel || "", sizes: sizes || ""});
    } catch { /* ignore malformed links */ }
  };
  for (const link of document.querySelectorAll("link[rel]")) {
    const rel = (link.getAttribute("rel") || "").toLowerCase();
    if (!/(icon|apple-touch|mask-icon)/.test(rel)) continue;
    add(link.getAttribute("href"), rel, link.getAttribute("sizes"));
  }
  for (const meta of document.querySelectorAll('meta[name="msapplication-TileImage"]')) add(meta.getAttribute("content"), "icon", "");
  add("/favicon.ico", "fallback", "");
  return candidates.slice(0, 12);
}
let faviconBackfillOrigin = "";
function requestMissingFavicons(entries) {
  if (!entries.some((entry) => entry.hasIcon === false)) return;
  // One attempt per visited origin; the background throttles actual retries.
  if (faviconBackfillOrigin === location.origin) return;
  faviconBackfillOrigin = location.origin;
  chrome.runtime.sendMessage({type: "ENSURE_FAVICON", url: location.href, candidates: pageFaviconCandidates()}).catch(() => {});
}
let lastPendingSaveCheck = 0;
let savePromptDismissed = false;
function dismissPendingSave() {
  savePromptDismissed = true;
  chrome.runtime.sendMessage({type: "CLEAR_PENDING_SAVE"}).catch(() => {});
}
function showPendingSavePrompt(existing) {
  if (hasPrompt(PROMPT_SAVE)) return;
  hidePrompt(PROMPT_FILL);
  showPrompt(PROMPT_SAVE, existing ? "检测到密码已变化，是否更新此登录信息？" : "是否保存此登录信息？", [{label: existing ? "更新登录" : "保存登录", run: async () => {
    // The background keeps the submitted credentials, the login-page URL and the
    // icon candidates, so it can still resolve the icon after a full-page
    // navigation to the dashboard. A missing icon never blocks the save.
    const response = await chrome.runtime.sendMessage({type: "SAVE_PENDING_LOGIN", candidates: pageFaviconCandidates()});
    if (!response?.ok) throw new Error(response?.error || "保存失败");
  }}], {onDismiss: dismissPendingSave});
}
async function restorePendingSave() {
  if (saveRequestInFlight || restoreSaveInFlight || savePromptDismissed || hasPrompt(PROMPT_SAVE)) return;
  const now = Date.now();
  if (now - lastPendingSaveCheck < 2000) return;
  lastPendingSaveCheck = now;
  restoreSaveInFlight = true;
  try {
    const response = await chrome.runtime.sendMessage({type: "GET_PENDING_SAVE", url: location.href});
    if (!response?.pending || savePromptDismissed || hasPrompt(PROMPT_SAVE)) return;
    if (response.existing && !response.changed) {
      chrome.runtime.sendMessage({type: "CLEAR_PENDING_SAVE"}).catch(() => {});
      return;
    }
    showPendingSavePrompt(Boolean(response.existing));
  } catch { /* a navigation or an unavailable native host can interrupt the check */ }
  finally { restoreSaveInFlight = false; }
}
function isVisibleElement(element) {
  const style = getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden" && !element.disabled;
}
function submitButtonText(element) {
  return (element.innerText || element.value || element.textContent || "").trim();
}
function isSubmitControl(element) {
  if (!isVisibleElement(element)) return false;
  if (element.matches("input[type=submit],button[type=submit]")) return true;
  return /login|log in|sign in|submit|continue|next|登录|登陆|提交|继续|下一步/i.test(submitButtonText(element));
}
function nearestLoginScope(password) {
  const explicitScope = password.closest("form,[role=dialog],[aria-modal=true]");
  if (explicitScope) return explicitScope;
  let scope = password.parentElement;
  for (let depth = 0; scope && depth < 8; depth += 1, scope = scope.parentElement) {
    const inputs = visibleInputs(scope);
    if (inputs.some((input) => input !== password && isUsernameInput(input)) && [...scope.querySelectorAll("button,input[type=submit],[role=button]")].some(isSubmitControl)) return scope;
  }
  return password.parentElement || document;
}
function loginCandidates(root = document) {
  return visibleInputs(root).filter((input) => input.type === "password").map((password) => {
    const scope = nearestLoginScope(password);
    const fields = findFields(scope);
    const scoped = visibleInputs(scope);
    const username = scoped.find((input) => input !== password && isUsernameInput(input)) || fields.username;
    const controls = [...scope.querySelectorAll("button,input[type=submit],[role=button]")].filter(isSubmitControl);
    return {scope, username, password, controls};
  });
}
function captureLoginCandidate(candidate) {
  const username = candidate.username?.value || "";
  const password = candidate.password?.value || "";
  if (!username || !password || !isLoginLikePage({username, password, passwordCount: 1, otp: undefined})) return;
  // Read values before the site's click handler can rerender or navigate away, and
  // hand them to the background before the page starts its post-login navigation.
  submitPendingSave(username, password).catch(() => {});
}
async function submitPendingSave(username, password) {
  if (saveRequestInFlight) return;
  saveRequestInFlight = true;
  savePromptDismissed = false;
  try {
    const response = await chrome.runtime.sendMessage({type: "PENDING_SAVE", url: location.href, name: document.title || location.hostname, username, password, candidates: pageFaviconCandidates()});
    if (!response?.ok) return;
    if (response.existing && !response.changed) {
      hidePrompt(PROMPT_SAVE);
      return;
    }
    if (hasPrompt(PROMPT_SAVE)) return;
    showPendingSavePrompt(Boolean(response.existing));
  } catch { /* the next page can still restore the pending save */ }
  finally { saveRequestInFlight = false; }
}
const registeredSubmitControls = new WeakSet();
function registerLoginCandidates() {
  for (const candidate of loginCandidates()) {
    for (const control of candidate.controls) {
      if (registeredSubmitControls.has(control)) continue;
      registeredSubmitControls.add(control);
      const handler = (event) => {
        if (event.type !== "submit" && event.isTrusted === false) return;
        captureLoginCandidate(candidate);
      };
      control.addEventListener("click", handler, true);
      control.addEventListener("keyup", (event) => { if (["Enter", "Space"].includes(event.code)) handler(event); }, true);
    }
  }
}
document.addEventListener("submit", (event) => {
  const form = event.target instanceof HTMLFormElement ? event.target : null;
  const candidate = form && loginCandidates(form)[0];
  if (candidate) captureLoginCandidate(candidate);
}, true);
let pendingFillInProgress = false;
async function fillPendingTotp() {
  const input = findFields().otp;
  if (!input || /^\d{6,8}$/.test(input.value || "") || pendingFillInProgress) return false;
  pendingFillInProgress = true;
  try {
    const pending = await chrome.runtime.sendMessage({type: "GET_PENDING_TOTP", url: location.href});
    if (!pending?.code) return false;
    if (!setValue(input, pending.code)) return false;
    rememberOtpFill(pending.code);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const filled = findFields().otp;
    if (!filled || filled.value !== pending.code) return false;
    // The code is generated on demand, so continue the login with the fresh value.
    hidePrompt(PROMPT_FILL);
    advanceAfterFill("otp", pending.code);
    await chrome.runtime.sendMessage({type: "CLEAR_PENDING_TOTP"});
    return true;
  } finally {
    pendingFillInProgress = false;
  }
}
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === "RENDER_FRAME_PROMPT") {
    // Sent by the background on behalf of a child frame; only the top frame draws UI.
    if (!isTopFrame || !message.prompt?.promptId || !Array.isArray(message.prompt.actions)) { sendResponse({ok: false, error: "无法渲染提示"}); return true; }
    removeRenderedPrompt(message.prompt.promptId);
    renderPrompt({promptId: message.prompt.promptId, kind: message.prompt.kind, labelText: message.prompt.label, actions: message.prompt.actions, frameId: message.frameId});
    sendResponse({ok: true});
  } else if (message.type === "UPDATE_FRAME_PROMPT") {
    renderedPrompts.get(message.promptId)?.setLabel(String(message.label || ""));
    sendResponse({ok: true});
  } else if (message.type === "HIDE_FRAME_PROMPT") {
    removeRenderedPrompt(message.promptId);
    sendResponse({ok: true});
  } else if (message.type === "RUN_FRAME_PROMPT_ACTION") {
    runFrameAction(message.promptId, message.actionId).then(sendResponse, (error) => sendResponse({ok: false, error: error.message}));
  } else if (message.type === "FILL_LOGIN") {
    const fields = findFields();
    if (!fields.username && !fields.password) return true;
    const usernameFilled = setValue(fields.username, message.username);
    const passwordFilled = setValue(fields.password, message.password);
    sendResponse({ok: usernameFilled || passwordFilled, error: usernameFilled || passwordFilled ? undefined : "没有找到可填充的登录字段"});
  } else if (message.type === "FILL_TOTP") {
    const input = findFields().otp;
    if (!input) return true;
    const filled = setValue(input, message.code);
    if (filled) rememberOtpFill(message.code);
    sendResponse({ok: filled, error: filled ? undefined : "没有找到可填充的验证码字段"});
  } else if (message.type === "FILL_LOGIN_WITH_TOTP") {
    const fields = findFields();
    if (!fields.username && !fields.password) return true;
    fillLoginWithTotp(message.entryId).then(() => sendResponse({ok: true})).catch((error) => sendResponse({ok: false, error: error.message}));
  } else if (message.type === "GET_PAGE_FIELDS") {
    const fields = findFields();
    if (!fields.username && !fields.password && !fields.otp) return true;
    sendResponse({ok: true, hasLogin: Boolean(fields.username || fields.password), hasOtp: Boolean(fields.otp)});
  }
  return true;
});
let lastLocation = location.href;
let refreshInFlight = false;
const refreshPrompt = async () => {
  if (refreshInFlight) return;
  refreshInFlight = true;
  try {
    if (location.href !== lastLocation) lastLocation = location.href;
    // A pending Touch ID login owns the security-code step even when the fill
    // prompt is on screen, so try the code before considering the prompt.
    if (await fillPendingTotp()) return;
    await restorePendingSave();
    if (Date.now() < suppressFillPromptUntil) return;
    if (!hasPrompt(PROMPT_FILL)) await showFillPrompt();
  } catch { /* page navigation or an unavailable native host can interrupt a refresh */ }
  finally { refreshInFlight = false; }
};
let registryRefreshTimer;
function scheduleLoginRegistryRefresh() {
  clearTimeout(registryRefreshTimer);
  registryRefreshTimer = setTimeout(registerLoginCandidates, 80);
}
setTimeout(() => { registerLoginCandidates(); refreshPrompt(); }, 700);
setInterval(refreshPrompt, 1500);
window.addEventListener("focus", () => refreshPrompt());
new MutationObserver(() => {
  scheduleLoginRegistryRefresh();
  refreshPrompt();
}).observe(document.documentElement, {subtree: true, childList: true});
