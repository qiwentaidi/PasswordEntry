# Password Entry

Password Entry 是一个只支持 macOS 的本地密码管理器原型，由 SwiftUI 桌面端和 Chrome Manifest V3 扩展组成。桌面端持有保险库、解锁状态和 TOTP 生成；扩展只负责识别网页表单、显示保存/填充提示，并通过 Native Messaging 调用桌面端。

## 构建桌面端

```bash
./scripts/build-macos.sh
open "dist/Password Entry.app"
```

构建脚本会同时生成：

- `dist/Password Entry.app`：macOS 桌面端
- `dist/password-entry-extension.zip`：Chrome Manifest V3 扩展源码包
- `native-host/build/password-entry-native-host`：Native Messaging Host

也可以使用一键安装脚本将桌面端复制到 `~/Applications`：

```bash
./scripts/install-macos.sh EXTENSION_ID
./scripts/verify-macos.sh
```

Chrome 扩展仍需要在 `chrome://extensions` 中开启开发者模式并加载解压后的扩展目录；Chrome 不允许普通本地脚本静默安装未上架扩展。加载完成后，将扩展 ID 传给 `install-macos.sh`，脚本会安装并校验 Native Messaging manifest。

桌面端首次打开时设置至少 12 个字符的主密码。保险库保存在 `~/Library/Application Support/Password Entry/vault.json`，使用随机设备密钥、PBKDF2-SHA256 和 AES-256-GCM 加密。设备密钥保存在 macOS Keychain。

## 安装 Chrome 扩展

1. 打开 `chrome://extensions` 并开启开发者模式。
2. 选择“加载未打包的扩展程序”，选择本项目目录。
3. 记录扩展 ID。
4. 安装 Native Messaging Host：

```bash
./native-host/install.sh YOUR_EXTENSION_ID
```

5. 打开 `dist/Password Entry.app` 并解锁桌面端。

## 支持的流程

- 登录页匹配到已有条目时显示“填充登录”提示；设置、API Key、Token 上限等配置页面不会弹出该提示（只有路径、表单或按钮明确表明是登录流程时才提示，凭据仍按完整 origin 精确匹配）。
- 登录表单位于 iframe 内时（例如阿里邮箱的登录卡片），提示由顶层页面渲染在浏览器右下角，不再被 iframe 裁剪；点击后仍由表单所在的 frame 执行填充或保存。
- 关闭“填充登录”提示后，该表单在本次页面会话中不再自动弹出；只有表单重新挂载或整页刷新后才会再次提示，单页应用内的路由切换不会让它重新弹出。隐藏的登录框（例如仅以透明度隐藏）不会被识别。
- 登录表单提交后，未保存的网站显示“是否保存此登录信息”，已有账号显示“是否更新此登录信息”。只有点击保存或更新后才把登录信息发送到本机桌面端。
- 登录成功后网站如果整页跳转（例如跳转到 `/dashboard`），保存提示会在新页面恢复，并按提交登录时的页面地址保存。待保存凭据只在扩展的 session storage 中短暂保留（5 分钟，退出浏览器即清除）；点击保存/更新后立即写入桌面端，忽略提示则丢弃。
- 保存登录时会在后台并行尝试页面声明的多个图标、Chrome 已解析的站点图标以及标准探测路径（`/favicon.ico`、`/apple-touch-icon.png`），按实际图片字节而不是 `Content-Type` 选择最合适的一张；单张图标失败不会影响登录信息保存。
- 已保存但缺少图标的条目，在再次访问该网站或打开扩展弹窗时会自动补写（同一 origin 每 6 小时最多重试一次）。
- 桌面端列表、详情页和扩展弹窗都会显示完整网站 origin（协议、主机名和端口）。
- TOTP 密钥只由桌面端保存和生成；带 TOTP 的登录项在登录页显示“Touch ID 登录”，验证后会替换网页已预填的账号内容（例如阿里云 RAM 登录页默认带出的企业别名后缀），自动填写密码并依次点击“下一步”“登录”；进入安全码页面后再按需生成并填入当前验证码，然后提交验证。没有 TOTP 的登录项仍使用普通“填充登录”。
- 一次 Touch ID 验证通过后 90 秒内，同一登录项的验证码可以直接生成，用于完成“账号 → 密码 → 安全码”的多步登录；锁定保险库会立即清除这段授权。登录流程标记保存在扩展的 session storage 中，扩展的后台 Service Worker 被系统挂起后仍能继续填充。
- 插件不会在本地保存保险库，也不会把密码发送到网络。
- 桌面端常驻 macOS 菜单栏；关闭主窗口不会停止 Native Messaging。主窗口工具栏和菜单栏中的“设置”可以管理分享服务地址与登录时自动启动。
- 插件只读同步桌面端的解锁状态，不提供锁定或解锁入口；锁定操作统一在桌面端完成。
- 优先按完整网站 origin（协议、主机名和端口）精确匹配；没有精确 origin 的旧条目会按同一 host 兼容匹配，填充需要用户点击。
- 同一 origin（协议、主机名和端口）+ 同一用户名再次通过保存提示保存时会更新已有密码，不会无限创建重复登录项；同一主机的不同端口（例如 `192.168.2.101:3000` 和 `192.168.2.101:15001`）是各自独立的登录项，不会互相覆盖密码。旧版本已合并的多地址记录会在下次解锁时按 origin 拆分为独立登录项（凭据会复制到每一项，需按实际端口修正密码）。

## 测试

```bash
node --test Tests/*.test.mjs
swift run PasswordEntrySmoke
```

网页表单识别用例（`Tests/content.test.mjs`）会在本机 Chrome 的无头模式下运行；未安装 Chrome 时会自动跳过，也可以用 `CHROME_PATH` 指定可执行文件。

`swift test` 中的 XCTest 用例需要完整 Xcode；仅安装 Command Line Tools 时没有 XCTest 模块。

## 分享链接

新安装版本默认使用 `https://share.password-entry-share.workers.dev`；本地开发时可在设置中改为 `http://127.0.0.1:8787`。

### 无需服务器域名配置部署（需要科学访问）

自行部署 Cloudflare Worker 后，在桌面端“设置 → 分享服务”中填入你自己的 Worker URL。部署说明见 [share-api/README.md](share-api/README.md)：

自行部署时，在 `share-api/` 目录运行 `npm install && npx wrangler login && npm run deploy:self`；脚本会自动创建或复用 D1、执行迁移并发布 Worker。

```bash
python3 share-api/server.py
```

桌面端会在客户端生成 AES-GCM 加密副本、查看密钥和撤销密钥；云端 D1 只保存加密副本和分享生命周期信息。部署到 HTTPS 地址后，在桌面端“设置 → 分享服务”中填写 API 地址，例如 `https://share.example.com`；远程地址必须使用 HTTPS，本地开发才允许 `http://127.0.0.1:8787`。

分享页会显示登录项的完整 origin（协议、主机名和端口，例如 `http://192.168.2.101:3000`），多个 origin 用 `·` 分隔；修复前创建的分享链接载荷里只有主机名，需要撤销后重新分享才能在页面上看到端口。

链接中的查看密钥位于 URL fragment（`#` 后），服务端不会收到它。包含 TOTP 时，分享页会在浏览器本地按配置周期生成实时验证码并显示剩余有效秒数；这类分享会提示接收方可持续生成验证码，并限制为最多 1 小时。当前 MVP 支持登录项、默认 7 天过期、复制链接和手动撤销，邮箱限制、附件和单次查看尚未加入。

### AI 一键部署与验收

仓库内置部署 Skill：[skills/password-entry-share-deploy](skills/password-entry-share-deploy)。在支持仓库 Skill 的 AI 环境中，可以直接提出：

```text
使用 password-entry-share-deploy 部署我的分享服务
```

AI 会检查 Wrangler 登录状态；如果尚未登录，会打开 Cloudflare 授权流程并等待你完成登录，然后执行 `npm run deploy:self`，自动创建或复用 D1、执行迁移、检查 Worker 并发布。部署完成后，把 AI 输出的 Worker URL 填入桌面端“设置 → 分享服务”。

建议按以下步骤验收：

1. 创建并复制一个分享链接，在浏览器中打开并确认登录信息可以解密显示。
2. 移除链接末尾的 `#` 密钥，确认页面显示“分享链接已失效或者过期”。
3. 在桌面端撤销分享，再次打开链接，确认页面显示相同的失效提示。
4. 确认 D1 中只保存加密密文和生命周期字段，不包含用户名或密码明文。
