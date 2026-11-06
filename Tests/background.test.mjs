import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// The MV3 service worker is an ES module but is served as background.js. Node
// decides module type by extension, so run a temporary .mjs copy of the exact
// source instead of duplicating the message handlers in the test.
const directory = mkdtempSync(path.join(tmpdir(), "password-entry-background-"));
writeFileSync(path.join(directory, "background.mjs"), readFileSync(new URL("../src/background.js", import.meta.url)));
writeFileSync(path.join(directory, "favicon.mjs"), readFileSync(new URL("../src/favicon.mjs", import.meta.url)));

after(() => rmSync(directory, { recursive: true, force: true }));

const png = new Uint8Array(33);
png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 0);
new DataView(png.buffer).setUint32(16, 64);
new DataView(png.buffer).setUint32(20, 64);

let listener;
let matches = [];
let savedLogin;
let savedFavicon;
const frameMessages = [];

globalThis.chrome = {
  runtime: {
    onMessage: { addListener(handler) { listener = handler; } },
    sendNativeMessage: async (_host, request) => {
      if (request.action === "list_matches") return { ok: true, entries: matches };
      if (request.action === "fill_login") return { ok: true, username: "alice", password: "old-secret" };
      if (request.action === "save_login") { savedLogin = request; return { ok: true, saved: true }; }
      if (request.action === "save_favicon") { savedFavicon = request; return { ok: true, saved: true }; }
      return { ok: true };
    }
  },
  storage: {
    session: {
      data: {},
      async get(key) { return { [key]: this.data[key] }; },
      async set(value) { Object.assign(this.data, value); }
    }
  },
  tabs: {
    onRemoved: { addListener() {} },
    async sendMessage(tabId, message, options) {
      frameMessages.push({ tabId, message, frameId: options?.frameId });
      return { ok: true };
    }
  }
};

globalThis.fetch = async (url) => {
  if (String(url).includes("missing")) return new Response("missing", { status: 404 });
  return new Response(png, { status: 200, headers: { "content-type": "application/octet-stream" } });
};

await import(pathToFileURL(path.join(directory, "background.mjs")).href);

function send(message, { frameId = 0 } = {}) {
  const tab = { id: 7, url: "https://site.test/login", favIconUrl: "https://site.test/favicon.ico" };
  return new Promise((resolve) => listener(message, { tab, frameId }, resolve));
}

test("saving resolves the icon in the background after the content script is gone", async () => {
  let response = await send({
    type: "PENDING_SAVE",
    url: "https://site.test/login",
    name: "Site",
    username: "alice",
    password: "secret",
    candidates: [{ url: "https://cdn.test/apple-touch-icon.png", rel: "apple-touch-icon", sizes: "180x180" }]
  });
  assert.equal(response.ok, true);
  assert.equal(response.existing, false);

  response = await send({ type: "SAVE_PENDING_LOGIN" });
  assert.equal(response.ok, true);
  assert.equal(savedLogin.username, "alice");
  assert.equal(savedLogin.faviconMimeType, "image/png");
  assert.ok(savedLogin.faviconData.length > 20);
});

test("entries without an icon are backfilled on a later visit", async () => {
  matches = [{ id: "11111111-1111-1111-1111-111111111111", name: "Site", username: "alice", hasTotp: false, domains: ["site.test"], origins: ["https://site.test:443"], faviconData: null }];
  let response = await send({ type: "PAGE_HINT", url: "https://site.test/login" });
  assert.equal(response.entries[0].hasIcon, false);

  response = await send({ type: "ENSURE_FAVICON", url: "https://site.test/login", candidates: [] });
  assert.equal(response.ok, true);
  assert.equal(response.updated, 1);
  assert.equal(savedFavicon.action, "save_favicon");
  assert.equal(savedFavicon.entryId, matches[0].id);
  assert.ok(savedFavicon.faviconData.length > 20);
});

test("a prompt requested by a login iframe is rendered by the top frame", async () => {
  frameMessages.length = 0;
  const response = await send({
    type: "SHOW_FRAME_PROMPT",
    prompt: {
      promptId: "fill-1",
      kind: "fill",
      label: "匹配的登录项",
      actions: [{ actionId: "0", label: "填充登录", accountName: "Site", accountUsername: "alice" }]
    }
  }, { frameId: 12 });

  assert.equal(response.ok, true);
  assert.equal(frameMessages.length, 1);
  assert.equal(frameMessages[0].tabId, 7);
  assert.equal(frameMessages[0].frameId, 0);
  assert.equal(frameMessages[0].message.type, "RENDER_FRAME_PROMPT");
  assert.equal(frameMessages[0].message.frameId, 12);
  assert.equal(frameMessages[0].message.prompt.promptId, "fill-1");
  assert.equal(frameMessages[0].message.prompt.actions[0].accountUsername, "alice");
});

test("the top frame cannot ask itself to render a remote prompt", async () => {
  frameMessages.length = 0;
  const response = await send({
    type: "SHOW_FRAME_PROMPT",
    prompt: { promptId: "fill-2", kind: "fill", label: "", actions: [{ actionId: "0", label: "填充登录" }] }
  }, { frameId: 0 });

  assert.equal(response.ok, false);
  assert.equal(frameMessages.length, 0);
});

test("clicking a relayed prompt runs the action in the owning frame", async () => {
  frameMessages.length = 0;
  const response = await send({
    type: "RUN_FRAME_PROMPT_ACTION",
    frameId: 12,
    promptId: "fill-1",
    actionId: "0"
  }, { frameId: 0 });

  assert.equal(response.ok, true);
  assert.equal(frameMessages.length, 1);
  assert.equal(frameMessages[0].frameId, 12);
  assert.equal(frameMessages[0].message.type, "RUN_FRAME_PROMPT_ACTION");
  assert.equal(frameMessages[0].message.actionId, "0");
});

test("only the top frame may dispatch a relayed action", async () => {
  frameMessages.length = 0;
  const response = await send({
    type: "RUN_FRAME_PROMPT_ACTION",
    frameId: 12,
    promptId: "fill-1",
    actionId: "0"
  }, { frameId: 5 });

  assert.equal(response.ok, false);
  assert.equal(frameMessages.length, 0);
});

test("hiding and updating a relayed prompt reaches the top frame", async () => {
  frameMessages.length = 0;
  let response = await send({ type: "UPDATE_FRAME_PROMPT", promptId: "fill-1", label: "填充失败" }, { frameId: 12 });
  assert.equal(response.ok, true);
  response = await send({ type: "HIDE_FRAME_PROMPT", promptId: "fill-1" }, { frameId: 12 });
  assert.equal(response.ok, true);
  assert.deepEqual(frameMessages.map((entry) => entry.message.type), ["UPDATE_FRAME_PROMPT", "HIDE_FRAME_PROMPT"]);
  assert.equal(frameMessages[0].frameId, 0);
  assert.equal(frameMessages[0].message.label, "填充失败");
});
