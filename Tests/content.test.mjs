import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

// The page detector is DOM-heavy and only meaningful in a real browser (visibility,
// form scoping and button hit-testing). These cases therefore run content.js in
// headless Chrome and read the results back from the rendered page.
const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const chromeAvailable = existsSync(chromePath);

const contentScript = readFileSync(new URL("../src/content.js", import.meta.url), "utf8");
const settingsFixture = readFileSync(new URL("./fixtures/settings-page.html", import.meta.url), "utf8");
const settingsBody = (settingsFixture.match(/<body[^>]*>([\s\S]*)<\/body>/i) || [])[1] || "";
assert.ok(settingsBody.includes("ai-provider-key"), "settings fixture body should be available");

// `history.pushState` is used to move between page shapes, so the harness has to be
// served over HTTP instead of being opened from disk.
const server = createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(harnessPage());
});

after(() => new Promise((resolve) => server.close(resolve)));

let baseUrl = "";
if (chromeAvailable) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/`;
}

function harnessPage() {
  const cases = JSON.stringify([
    {
      name: "form login",
      path: "/",
      title: "Example",
      html: '<form><input id="u" autocomplete="username"><input id="p" type="password" autocomplete="current-password"><button type="submit">Sign in</button></form>'
    },
    {
      name: "div login card",
      path: "/",
      title: "Example",
      html: '<main><div class="card"><input id="u" type="text" placeholder="账号"><input id="p" type="password" placeholder="密码"><button type="button">登录</button></div></main>'
    },
    {
      name: "account-only step",
      path: "/",
      title: "Example",
      html: '<div class="card"><input id="u" placeholder="邮箱"><button type="button">下一步</button></div>'
    },
    {
      name: "security-code step",
      path: "/",
      title: "Example",
      html: '<div class="card"><input id="code" inputmode="numeric" maxlength="6" placeholder="6 位验证码"><button type="button">验证</button></div>'
    },
    {
      name: "generic numeric code step",
      path: "/",
      title: "Example",
      html: '<div class="card"><input id="code" name="code" type="text" inputmode="numeric" maxlength="6" placeholder="Code"><button type="button">验证</button></div>'
    },
    {
      name: "checkout postal code",
      path: "/checkout",
      title: "Example",
      html: '<form><input id="email" type="email" placeholder="Email"><input id="postal" name="postalCode" inputmode="numeric" maxlength="6" placeholder="Postal code"><button type="submit">Place order</button></form>'
    },
    {
      name: "app login shell",
      path: "/",
      title: "Hephaestus",
      html: '<form class="p-6"><input id="login-username" type="text" placeholder="请输入用户名" required><input id="login-password" type="password" placeholder="请输入密码" required><button type="button">登录</button></form>'
    },
    {
      name: "settings page with masked API key and token limits",
      path: "/settings?tabs=ai",
      title: "Hephaestus",
      html: settingsBody
    },
    {
      name: "change-password dialog",
      path: "/account/password",
      title: "账户设置",
      html: '<div role="dialog" aria-modal="true"><form><input id="old" type="password" placeholder="当前密码"><input id="new" type="password" placeholder="新密码"><input id="confirm" type="password" placeholder="确认新密码"><button type="submit">确认</button></form></div>'
    },
    {
      name: "API-key settings with masked keys",
      path: "/settings/api-keys",
      title: "Hephaestus",
      html: '<div class="card"><input id="fofaEmail" type="email" placeholder="your@email.com"><input id="fofaKey" type="password" placeholder="API Key"><input id="githubToken" type="password" placeholder="ghp_..."><button type="button">保存配置</button></div>'
    },
    {
      name: "token settings without a password field",
      path: "/settings/notification",
      title: "Hephaestus",
      html: '<div class="card"><input id="webhook" type="text" placeholder="https://example.com/hook"><input id="dingtalkToken" type="text" placeholder="Token"><button type="button">保存</button></div>'
    },
    {
      name: "sign-in path without a labelled button",
      path: "/signin",
      title: "Example",
      html: '<div class="card"><input id="u" type="text" placeholder="Email"></div>'
    },
    {
      name: "settings page with verify-connection button",
      path: "/settings/security",
      title: "Hephaestus",
      html: '<div class="card"><input id="clientId" type="text" placeholder="Client ID"><input id="clientSecret" type="password" placeholder="Client secret"><button type="button">验证连接</button></div>'
    },
    {
      name: "auth settings with masked key",
      path: "/settings/auth",
      title: "Hephaestus",
      html: '<div class="card"><input id="oidcClient" type="text" placeholder="Client ID"><input id="oidcSecret" type="password" placeholder="Client secret"><button type="button">保存</button></div>'
    },
    {
      name: "settings form with account and masked key",
      path: "/settings/security",
      title: "Hephaestus",
      html: '<form><input id="smtpUser" type="text" placeholder="SMTP username"><input id="smtpPassword" type="password" placeholder="SMTP password"><button type="submit">保存</button></form>'
    },
    {
      name: "login page below a settings path",
      path: "/settings/login",
      title: "Hephaestus",
      html: '<form><input id="u" type="text" placeholder="用户名"><input id="p" type="password" placeholder="密码"><button type="submit">登录</button></form>'
    },
    {
      name: "hidden login form",
      path: "/",
      title: "Example",
      html: '<form style="display:none"><input id="u" type="text"><input id="p" type="password"><button type="submit">登录</button></form>'
    }
  ]);

  // Bootstrap the small part of the extension API content.js touches. Prompts are
  // never rendered because PAGE_HINT reports that no entries are available.
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>detection harness</title></head>
<body>
<script>
globalThis.chrome = {
  runtime: {
    onMessage: { addListener() {} },
    sendMessage: async () => ({ available: false })
  }
};
</script>
<script>${contentScript}</script>
<script>
const cases = ${cases};
const results = cases.map((item) => {
  history.pushState({}, "", item.path);
  document.title = item.title;
  document.body.innerHTML = item.html;
  const fields = findFields();
  return {
    name: item.name,
    username: fields.username?.id || null,
    password: fields.password?.id || null,
    otp: fields.otp?.id || null,
    passwordCount: fields.passwordCount,
    loginLike: isLoginLikePage(fields)
  };
});
const output = document.createElement("pre");
output.id = "detection-results";
output.textContent = JSON.stringify(results);
document.body.appendChild(output);
</script>
</body></html>`;
}

function readResults(dom) {
  const match = dom.match(/<pre id="detection-results">([\s\S]*?)<\/pre>/i);
  assert.ok(match, "the harness should render its result block");
  const text = match[1].replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">");
  return JSON.parse(text);
}

function dumpDom() {
  const profile = mkdtempSync(path.join(tmpdir(), "password-entry-detection-"));
  return new Promise((resolve, reject) => {
    execFile(chromePath, [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--disable-crash-reporter",
      `--crash-dumps-dir=${profile}`,
      `--user-data-dir=${profile}`,
      "--virtual-time-budget=2500",
      "--dump-dom",
      baseUrl
    ], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      rmSync(profile, { recursive: true, force: true });
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

test("content detection distinguishes login pages from configuration pages", { skip: chromeAvailable ? false : `Chrome not found at ${chromePath}` }, async () => {
  const results = readResults(await dumpDom());
  const byName = Object.fromEntries(results.map((result) => [result.name, result]));

  for (const name of [
    "form login",
    "div login card",
    "account-only step",
    "security-code step",
    "generic numeric code step",
    "app login shell",
    "sign-in path without a labelled button",
    "login page below a settings path"
  ]) {
    assert.equal(byName[name]?.loginLike, true, `${name} should be treated as a login page`);
  }

  for (const name of [
    "settings page with masked API key and token limits",
    "change-password dialog",
    "API-key settings with masked keys",
    "token settings without a password field",
    "settings page with verify-connection button",
    "auth settings with masked key",
    "settings form with account and masked key",
    "checkout postal code",
    "hidden login form"
  ]) {
    assert.equal(byName[name]?.loginLike, false, `${name} should not be treated as a login page`);
  }

  // The settings screen used to be detected as a security-code step because its
  // numeric "Max context tokens" fields contain the word "token".
  const settings = byName["settings page with masked API key and token limits"];
  assert.equal(settings.password, "ai-provider-key");
  assert.equal(settings.otp, null);
  assert.equal(settings.passwordCount, 1);

  const changePassword = byName["change-password dialog"];
  assert.equal(changePassword.passwordCount, 3);

  assert.equal(byName["generic numeric code step"].otp, "code");
  assert.equal(byName["checkout postal code"].otp, null);
});
