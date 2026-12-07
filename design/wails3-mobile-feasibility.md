# Wails3 重写桌面端 + 手机端可行性评估

> 评估对象：当前 `passwordEntry`（SwiftUI macOS 端 + Chrome MV3 扩展 + Cloudflare Worker 分享服务）
> 评估时间：2026-11-15
> 结论一句话：**技术上可行，但要把“Wails3 重写”和“1Password 式共享/自动填充”拆开看。Wails3 能解决桌面与手机的业务/UI 复用；手机系统级自动填充、多设备同步、指定收件人共享，仍然要原生代码和新后端。**

---

## 1. 先说结论

### 1.1 分三件事评估

| 目标 | 可行性 | 主要依据 | 粗略工作量 |
|---|---|---|---|
| 用 Wails3 重写桌面端（macOS，顺带 Windows/Linux） | **高** | Wails v3.0.0 已是桌面稳定版；Go 适合承载现有加密/保险库/IPC 逻辑 | 3–5 周 |
| 用同一套代码出 iOS / Android 应用 | **中** | 移动端仍是 experimental；基础能力可用，但工程/签名/商店链路要自己补 | 3–6 周（MVP） |
| 手机端像 1Password 一样自动填充 | **低（必须原生）** | Wails 不提供 iOS Credential Provider / Android AutofillService / App Group | 6–10 周，另加原生工程 |
| 1Password 式“用户数据共享”（账号、多设备、指定人、权限） | **低–中（主要是后端）** | 现有链接分享已接近匿名链接分享；账号体系和同步协议不是 Wails 能解决的 | 6–12 周起 |

### 1.2 最重要的判断

- **如果目标是“桌面 + 手机都能查看、搜索、生成 TOTP、创建分享链接”**：Wails3 方案成立，性价比高，可以先做。
- **如果目标是“手机上像 1Password 一样在 Safari/Chrome 里自动填充”**：Wails3 只能做 App 本体，自动填充必须另写 iOS Swift 扩展和 Android Kotlin 服务；这是整个计划里最贵、最容易低估的部分。
- **如果目标是“1Password 式共享保险库/分享给指定人/多设备同步”**：这不是一次 UI 重写，而是产品模型升级；Wails 不是瓶颈，账号、密钥层级、服务端权限和同步冲突处理才是。
- **同一套代码 ≠ 同一份数据。** Wails 不提供跨设备同步；桌面和手机默认是两个独立保险库。要“用户数据共享”，必须另做同步层（E2E 同步或云盘文件同步），或者继续用分享链接在设备间传递。
- **不建议一次性删掉现有 SwiftUI 端再重写。** 现有桌面端已经可用，正确做法是让 Wails 版先以“同一份 vault 的第二个客户端”存在，通过兼容性测试后再切换。

### 1.3 推荐路线（一句话版）

先做 **2 周技术验证 Spike**：Wails3 macOS + iOS 模拟器 + 现有 vault 兼容 + 一个原生 iOS Credential Provider 最小 POC。Spike 通过再进入正式迁移；不通过就退回“Wails3 桌面 + 原生移动端”或“暂时只做桌面”。

---

## 2. 当前基线

### 2.1 模块与规模

| 模块 | 技术 | 规模（约） | 职责 |
|---|---|---|---|
| `Sources/PasswordEntryCore` | Swift 6 / CryptoKit / CommonCrypto / Security | 1,293 行 | 保险库、加密、TOTP、IPC、分享加密、Keychain、Touch ID |
| `Sources/PasswordEntryDesktop` | SwiftUI / AppKit | 831 行 | 解锁、列表、详情、编辑、分享、设置、菜单栏 |
| `Sources/PasswordEntryNativeHost` | Swift | 30 行 | Chrome Native Messaging 桥 |
| `src/` | Chrome Manifest V3 / JS | 1,532 行 | 表单识别、自动填充、保存提示、TOTP、弹窗 |
| `share-api/` | Cloudflare Worker + D1 + 静态页 | 238 行 Worker + 241 行分享页 | 匿名加密分享、撤销、过期、限流 |
| `Tests/` | Node test + Swift tests | 449 行 | 扩展逻辑、favicon、匹配、加密 |

代码量不大，这是“重写桌面端”成本可控的根本原因。

### 2.2 数据与安全模型

- 保险库文件：`~/Library/Application Support/Password Entry/vault.json`
- 外层：`{ version, salt, sealed }`，`sealed` 是 AES-256-GCM 的 `combined`（nonce‖ciphertext‖tag），Base64。
- 密钥派生：PBKDF2-SHA256，600,000 次，32 字节；v2 只用主密码 + salt，v1 还拼接了 Keychain 里的设备密钥。
- 设备密钥：macOS Keychain generic password，`com.passwordentry.desktop` / `device-secret`。
- Touch ID 解锁：Keychain 项带 `.biometryCurrentSet` 访问控制；无签名开发构建有兼容回退。
- IPC：`agent.sock` + `agent.token`，换行分隔 JSON，请求上限 512KB、响应上限 4MB，常量时间比较 token；`AgentServer` 提供 status/list/fill/TOTP/save/lock。
- 分享：客户端用随机 `viewSecret` 做 AES-256-GCM，AAD 为 `password-entry-share:v1:<shareID>`；密钥放 URL fragment，服务端只存密文、撤销 token 哈希、过期时间和查看次数。
- 扩展：Native Messaging host `com.passwordentry.auth` 启动一个短进程，通过 Unix socket 转发到桌面端。

### 2.3 已经“很像 1Password”的部分

- 分享的是**副本**，不是原条目；链接可过期、可撤销；服务端拿不到明文和密钥。
- TOTP 分享限制 1 小时，分享页在浏览器本地生成验证码。
- 这些和 1Password 的“唯一链接分享”模型基本同构，缺的是收件人限制、分享历史 UI、以及“保存到自己的保险库”。

---

## 3. Wails3 现状（2026-11）

### 3.1 版本与支持级别

- **Wails v3.0.0 于 2026-10-26 发布为桌面稳定版**，v3.1.0 于 2026-11-01 发布，之后按周发版。
- 桌面兼容承诺覆盖 **Windows / macOS / Linux**；要求 **Go 1.26+**。
- **Android / iOS 仍是 experimental，不在稳定桌面兼容承诺内。**
- 官方 iOS 状态表显示：WKWebView、in-process `wails://`、bindings、events、对话框、剪贴板、Keychain、Face ID、分享面板、通知、生命周期都可用；多窗口、菜单、托盘在移动端是 no-op；App Store 归档建议用生成的 Xcode 工程。
- Android：WebView + `WebViewAssetLoader`，Go 编译为 `libwails.so`，需要 Android SDK API 35 + NDK 26.3.x；支持 AAB/签名。
- 本机现状：Go **1.25.11**（低于 v3.0.0 要求的 1.26）、`wails3` CLI 为 **alpha.78**（旧）、没有完整 Xcode（只有 Command Line Tools）、没有 Android SDK/NDK。也就是说，移动端验证前要先补工具链。

### 3.2 Wails3 能直接给的

- 同一份 Go 后端 + 同一份前端，编译到 macOS / iOS / Android。
- 服务绑定（JS → Go）、事件、原生对话框、剪贴板、分享面板、生物识别、Keychain/Keystore 安全存储、本地通知、生命周期事件。
- 桌面端：系统托盘、应用菜单、开机自启、单实例、自定义协议、剪贴板、文件对话框、代码签名/公证流程。
- 前端可用任意框架；现有分享页是原生 HTML/CSS/JS，说明团队并不依赖 SwiftUI 的 UI 资产。

### 3.3 Wails3 不直接给的

| 能力 | 现状 | 影响 |
|---|---|---|
| iOS App Extension / Credential Provider | 不在 Wails 能力清单内 | 自动填充、保存密码到系统、Passkey 都要自己加 Xcode target |
| App Group / Keychain Sharing | 不提供封装 | 主 App 与自动填充扩展共享保险库要自己写 entitlement + 共享容器 |
| Android AutofillService | 不提供 | 要自己写 Kotlin Service、`autofill.xml`、Keystore 绑定 |
| 跨设备同步 | 不提供 | 要设计 E2E 同步协议/账号体系 |
| 指定收件人共享/权限 | 不提供 | 要后端账号、邮箱验证、权限模型 |
| 通用链接/Universal Links | 不提供现成封装 | 分享链接唤起 App、导入条目要自己做 |
| 后台同步/常驻 | 移动端系统限制 | 不能像桌面那样常驻 agent |

### 3.4 已知安全注意点

- v3.0.0 的 changelog 明确写了 **Android 的 `window.wails` bridge 对 WebView 内每个 frame 可见**，iframe 可调用绑定方法，修复计划在 3.0.1；所有平台上 child frame 的绑定调用都走 HTTP runtime transport。对密码管理器来说，**绝不能嵌入不可信 iframe/第三方内容**，并且要关注升级到修复版本。
- WebView 方案意味着前端内存里会出现明文密码/验证码；必须做到“Go 侧持有密钥，前端按需取单条字段”，不要让密钥进 JS，不要写 localStorage，生产构建禁用 devtools，严格 CSP。
- macOS 上 Touch ID 的“密钥绑定生物识别”不是 Wails 现成 API；`go-keyring` 只能存普通 Keychain 项，`.biometryCurrentSet` 仍要 cgo/ObjC 调 Security + LocalAuthentication。
- iOS 扩展进程有严格的内存/时间限制（社区实测约 80MB/30s，非 Apple 官方指标）；在扩展里重新跑 PBKDF2 600k 可能超时，需要共享派生密钥/缓存策略。

---

## 4. 迁移映射

| 现有 | Wails3 方案 | 难度 | 备注 |
|---|---|---|---|
| `VaultStore` | Go package：`x/crypto/pbkdf2` + `cipher.NewGCM` + JSON | 中 | 必须兼容 Swift 的日期/Data/UUID 编码 |
| `Models.swift` | Go struct + 自定义 JSON | 中 | 见 5.1 的兼容坑 |
| `Keychain.swift` | macOS：cgo Security；移动：`IOS.SecureSet/Get` / Android Keystore | 中 | 生物识别访问控制要 cgo/原生 |
| `LocalAuth.swift` | macOS cgo LocalAuthentication；iOS `BiometricAuthenticate`；Android 原生 BiometricPrompt | 中 | 桌面端没有现成 Wails API |
| `IPC.swift` + `AgentServer` | Go `net.Listen("unix")` + JSON line protocol | 低 | 协议可原样保留 |
| `PasswordEntryNativeHost` | Go 小程序，stdin/stdout 4 字节长度前缀 | 低 | Chrome 只认可执行文件，不需要 Wails |
| SwiftUI 界面 | Svelte / React / Solid + TS + Vite | 中 | 约 1.5–2.5k 行；复用分享页设计语言 |
| 菜单栏/设置/开机自启 | Wails systray/menu/autostart | 低 | 桌面端成熟 |
| 剪贴板 30 秒清除 | Go 定时器 + Wails clipboard | 低 | 注意移动端前后台切换 |
| 分享 API 客户端 | Go `net/http` | 低 | Worker 和分享页可不动 |
| 分享页 | 保持 | 低 | 移动端可直接打开 |
| Chrome 扩展 | 保持 | 低 | 只改 host 路径/安装脚本 |
| iOS/Android App 壳 | Wails mobile + 响应式前端 | 中 | 需 Xcode/NDK、签名、商店配置 |
| iOS 自动填充 | 原生 Swift `ASCredentialProviderViewController` + App Group | 高 | 关键路径，必须 POC |
| Android 自动填充 | 原生 Kotlin `AutofillService` + Keystore | 高 | 机型/ROM 差异要测 |
| 多设备同步 | 新后端 + 客户端同步引擎 | 高 | 与 Wails 无关 |

---

## 5. 关键兼容性坑（必须先写测试）

### 5.1 Swift JSON 与 Go JSON 的差异

现有 `vault.json` 里的 `LoginEntry.createdAt/updatedAt` 是 Swift `JSONEncoder` 默认日期策略编码的：**自 2001-01-01 UTC 起的秒数（Double）**，不是 ISO8601，也不是 Unix 时间。Go 如果直接 `time.Time` 解析会失败或写坏数据。

必须处理：

- `Date`：`float64` 秒 + 978307200 偏移；读写都保持同一表示。
- `Data`：Swift 默认 Base64 字符串；Go `[]byte` 默认也是 Base64，但要确认无 padding 差异。
- `UUID`：Swift 编码为大写字符串；Go 用字符串或 `uuid.UUID` 时注意大小写。
- `TotpConfig`、`ShareRecord` 的字段名/可选字段：按现有 `CodingKeys` 对齐。
- 未知字段：Go 解码时不要因为新字段失败；使用宽松解码。

建议做**双向 golden fixture**：用 Swift 生成一份带 v1/v2 保险库的测试文件，Go 能解密并逐字段比对；Go 写回后 Swift 也能读。这个测试通过之前，不要切换默认客户端。

### 5.2 AES-GCM 布局

- 保险库：Swift `AES.GCM.SealedBox(combined:)` = `nonce(12) ‖ ciphertext ‖ tag(16)`；Go `gcm.Seal` 返回 `ciphertext ‖ tag`，需要自己前置 nonce。
- 分享：`iv` 单独 Base64URL，`ciphertext = ciphertext + tag`；AAD 固定为 `password-entry-share:v1:<shareID>`；Go 直接 `gcm.Seal(nil, iv, plaintext, aad)` 即可。
- Base64URL：无 padding，`-`/`_`。

### 5.3 Keychain 迁移

- v1 保险库依赖 Keychain 的 `device-secret`；v2 不再依赖。Wails 版首次解锁旧库时要能读到该设备密钥，解密后按现有逻辑迁移到 v2。
- 生物识别 Keychain 项（`.biometryCurrentSet`）需要 cgo 调 `SecAccessControlCreateWithFlags`；`go-keyring` 不覆盖这个能力。
- 移动端第一次创建保险库时，可以考虑“设备密钥 + 主密码”双因子（类似现有 v1/v2 混合思路），但必须重新设计格式版本，不能复用桌面 v1 语义。

### 5.4 其它

- TOTP：Go 标准库 HMAC + Base32 即可，注意 6/8 位、SHA1/256/512、period。
- favicon 嗅探：现有 `FaviconFormat` 对 SVG/HTML 的判断要原样移植，`http.DetectContentType` 不够。
- 来源匹配：`normalizeOrigin` 的“scheme + host + port”规则要保留，否则扩展匹配行为会变。
- 剪贴板：Go 侧定时清除，但要处理“用户复制了别的内容就不覆盖”的 changeCount 语义；Wails 剪贴板 API 未必暴露 changeCount，移动端也没有等价物。
- 文件锁：迁移期两个客户端可能同时写 vault，必须加文件锁/单写者，或先让 Wails 版只读。

---

## 6. “1Password 式共享”到底差什么

### 6.1 把共享拆成三层

| 层级 | 形态 | 现状 | 需要做什么 | Wails 的作用 |
|---|---|---|---|---|
| L1 匿名链接分享 | 复制链接，收件人浏览器打开 | **已有** | 分享面板、二维码、移动端入口 | 分享面板/二维码有现成能力 |
| L2 指定收件人 | 只允许某些邮箱查看，需验证 | 无 | 服务端邮箱验证、一次性 token、审计 | 基本无 |
| L3 账号/共享保险库 | 家庭成员/团队、权限、共享 vault | 无 | 账号体系、密钥层级、邀请、角色、撤销、同步 | 基本无 |
| 独立轴：本人多设备 | 桌面和手机同一份数据 | 无（只有导出/分享） | E2E 同步协议或云盘文件同步 | 无 |

### 6.2 1Password 的链接分享机制（对照）

1Password 的做法是：分享时创建一份**副本**，客户端生成分享密钥并用它加密副本，服务端只保存密文和生命周期信息；链接里带检索 token，密钥不出客户端；可设置过期时间、限定邮箱、随时删除链接。收到链接的人在浏览器里解密查看，也可以“保存到 1Password”。

当前项目的 L1 已经覆盖了“副本 + 客户端加密 + 链接密钥 + 过期 + 撤销 + 查看计数”，差距主要是：

- 没有**指定邮箱**和邮箱验证；
- 没有“**保存到我的保险库**”（需要 App 深链/导入协议）；
- 没有移动端**分享面板/二维码**；
- 没有分享历史/审计 UI（数据层已有 `shares` 记录）；
- 没有多条目/附件分享。

### 6.3 所以“手机端”带来的真实增量

- 分享面板（iOS `UIActivityViewController` / Android `ACTION_SEND`）直接发链接；
- 二维码面对面分享；
- 手机上查看/复制/TOTP；
- 生物识别解锁；
- 收到分享链接后可导入自己的保险库（需要自定义协议/Universal Link）。

这些 Wails 都能帮上忙。但**手机自动填充**不在此列：Chrome 扩展在移动端不可用，iOS 必须走 Credential Provider 扩展，Android 必须走 AutofillService。没有它们，手机 App 只是一个“保险库查看器 + 分享工具”，不是 1Password 的替代品。

---

## 7. 安全评估（密码管理器不能只看功能）

### 7.1 WebView 的取舍

- 优点：一套 UI 跨三端，开发快；Go 侧持有密钥，前端只按需拿字段。
- 风险：XSS/依赖投毒/恶意 iframe 可以调用绑定的 Go 方法；WebView 进程内存里可能出现明文；桌面端 devtools 若未关闭，等于给本机攻击者开窗。
- 必须做：
  - 严格 CSP，禁止远程脚本/内联脚本（Vite 构建产物要检查）；
  - 不嵌入任何第三方页面/iframe；
  - 生产构建关闭 devtools/inspectable；
  - 绑定方法最小化，参数严格校验，敏感方法加“最近一次生物识别”时间窗；
  - 密钥/主密码不落 JS 存储，不写日志；
  - 移动端切后台立即锁定，开启截屏/录屏防护（iOS `SetScreenProtect`，Android `FLAG_SECURE`）。
- 结论：**原型/个人使用可以接受；要对外宣称“1Password 级安全”，WebView 方案需要额外审计，且很难达到原生密码管理器的攻击面水平。**

### 7.2 生物识别与密钥绑定

- iOS 的 `BiometricAuthenticate` 只是 UI 门禁；真正安全的做法是把 Keychain 项设为 `.biometryCurrentSet` / `.userPresence`，让系统在读取密钥时强制生物识别。Wails 的 `SecureSet/Get` 是否支持访问控制需要看实现；大概率要自己写原生桥。
- Android 要用 Keystore 的 `setUserAuthenticationRequired(true)` + `BiometricPrompt`，而不是只在 JS 层弹一次指纹。
- 自动填充扩展必须能在**独立进程**里拿到密钥；App Group + 共享 Keychain 是常见做法，但扩展的资源限制要求密钥派生/缓存策略特别设计。

### 7.3 供应链与分发

- Go modules、npm 依赖要锁版本、做审计；Wails 本身是 MIT。
- macOS 分发要 Developer ID 签名 + 公证；当前项目是 ad-hoc/pkg，没有 notarization。
- iOS 需要 Apple Developer Program（$99/年）、Credential Provider entitlement、App Group、隐私清单、加密出口合规。
- Android 需要 Play 签名/AAB；AutofillService 要在 Manifest 声明并在设置里引导用户启用。
- Chrome 扩展上架/企业策略是另一条线；Native Messaging host 路径变化会影响已安装用户，需要迁移脚本。

---

## 8. 三条路线对比

| 维度 | A. Wails3 全栈（桌面 + iOS + Android 共用前端） | B. Wails3 桌面 + 原生移动端（SwiftUI/Kotlin）+ 共享 Go core | C. 只重写桌面，移动端后置 |
|---|---|---|---|
| UI 复用 | 最高 | 低（2–3 套 UI） | 桌面高 |
| 移动端 UX/安全 | 中（WebView） | 高（原生） | — |
| 自动填充 | 仍要原生扩展 | 原生工程内做，最顺 | — |
| 开发成本 | 中 | 高 | 低 |
| 移动端风险 | Wails mobile experimental + 扩展 DIY | 原生成熟，但工作量大 | 最低 |
| 适合 | 快速出“桌面+手机”MVP，接受 WebView | 把手机端当核心产品、要上商店/审计 | 先验证桌面迁移，移动端另立项 |

**建议：**

- 若手机端主要是**查看/搜索/TOTP/分享链接**：选 **A**，先做桌面 + 移动 MVP，自动填充后置。
- 若手机端**必须自动填充**且准备长期做：选 **A + 原生扩展**，但先 POC；如果 iOS 扩展集成成本失控，转 **B**。
- 若只是想验证 Wails3 是否适合这个项目：选 **C**，2–4 周出桌面版，再决定移动端。

---

## 9. 计划与估算

> 估算前提：1 名熟悉 Go + TypeScript + Swift 的工程师；不含设计/法务/上架等待时间。不熟悉这些栈请上浮 50%。

### Phase 0：技术验证 Spike（1–2 周）

目标：用最小代码回答“能不能”。

- [ ] 升级 Go 1.26+、Wails v3.0.0+；跑通 macOS + iOS 模拟器 hello world。
- [ ] Go 读取现有 vault fixture，解锁、列表、TOTP、匹配；双向 golden test。
- [ ] Wails macOS app 跑通托盘/菜单/设置/开机自启。
- [ ] Go native host + 现有 Chrome 扩展跑通 fill/save。
- [ ] iOS 模拟器：Face ID、Keychain、分享面板、App Group 共享容器。
- [ ] **iOS Credential Provider 最小 POC**：扩展出现在“设置 → 密码”，从共享容器读一条凭据并在 Safari 填充。
- [ ] 测扩展解锁耗时（PBKDF2 600k）；超过 2 秒就要设计密钥缓存。
- [ ] （若 Android 在范围内）Android 模拟器 AutofillService POC。

**Go/No-Go 标准**：iOS 自动填充 POC 能稳定工作；否则不要承诺“手机端 1Password 体验”。

### Phase 1：桌面端替换（3–5 周）

- Go core + 兼容层 + golden tests；
- Wails 前端（解锁/列表/详情/编辑/生成器/分享/设置）；
- native host + 扩展回归；
- 与 SwiftUI 版并行读同一 vault（文件锁/只读）；
- 签名/公证/安装包。

### Phase 2：移动端 MVP（3–4 周）

- 同一前端响应式布局；
- iOS/Android 壳、安全存储、生物识别、分享面板、二维码；
- 分享链接创建/撤销/查看；
- 切后台锁定、截屏防护、剪贴板清除；
- TestFlight/内测 APK。

### Phase 3：自动填充（6–10 周）

- iOS Credential Provider（列表、搜索、Face ID、填充、保存）；
- Android AutofillService（解析、匹配、填充、保存）；
- App Group/Keystore 共享、扩展资源限制优化；
- 真机矩阵测试（iOS Safari/Chrome；Android 主流 ROM）。

### Phase 4：共享/同步升级（6–12 周，可选）

- L2 指定邮箱：服务端验证码、一次性 token、审计；
- 本人多设备：E2E 同步或云盘文件同步；
- L3 账号/共享保险库：账号、密钥层级、邀请、权限、撤销；
- 安全评审/渗透测试。

### 总计

- **桌面 + 手机查看/分享 MVP：约 7–10 周。**
- **加上手机自动填充：约 4–6 个月。**
- **加上账号式共享/多设备同步：6 个月以上。**

---

## 10. 风险登记

| 风险 | 概率 | 影响 | 缓解 |
|---|---|---|---|
| Wails 移动端 experimental，API/行为变化 | 高 | 中 | 锁版本；Spike 验证；预留升级预算；不要依赖未文档化行为 |
| 生成的 Xcode/Gradle 工程被重新生成，覆盖自定义扩展代码 | 中 | 高 | 自定义模板/独立原生模块；CI 校验；升级时回归 |
| iOS Credential Provider 集成成本超预期 | 高 | 高 | 第一周就做 POC；必要时转原生移动端路线 |
| 扩展进程内存/时间限制导致解锁失败 | 中 | 高 | 共享派生密钥/缓存；减少扩展内计算；测真机 |
| Android ROM 自动填充差异 | 高 | 中 | 多机型测试；提供手动复制兜底 |
| WebView XSS/iframe 导致凭据泄露 | 中 | 高 | CSP、无第三方内容、关闭 devtools、最小绑定、审计 |
| vault 格式迁移写坏数据 | 中 | 高 | golden fixture、备份、只读并行期、文件锁 |
| App Store 审核/entitlement 问题 | 中 | 高 | 提前读审核指南；用原生扩展；准备隐私清单/加密合规 |
| 工具链缺失（Xcode/NDK/Go 1.26） | 高 | 中 | 先补工具链；CI 用 macOS runner |
| 签名/公证/证书管理 | 中 | 中 | 先做 Developer ID + notarization；iOS 用 Xcode 自动签名 |
| Mac App Store 沙箱限制 UNIX socket / Native Messaging | 中 | 中 | 默认走 Developer ID 直接分发；如要上 MAS 单独评估 |
| 范围蔓延到“完整 1Password” | 高 | 高 | 冻结 MVP；L2/L3 单独立项 |
| 双客户端并发写 vault | 中 | 高 | 单写者/文件锁/只读迁移期 |

---

## 11. 建议的下一步

1. **先确认产品范围**（这三个问题会显著改变结论）：
   - “共享”是自己多设备同步，还是分享给别人？是匿名链接、指定邮箱，还是共享保险库？
   - 手机端是 iOS 优先，还是 iOS + Android 都要？自动填充是必须，还是“查看 + 分享”就够？
   - 发布渠道是自用/TestFlight，还是 App Store/Play 商店？
2. **做 Phase 0 Spike**，用上面 Go/No-Go 标准决策。
3. **保留 `share-api` 和 Chrome 扩展**，它们已经是可复用的资产；不要为了“统一技术栈”重写。
4. **先写 ADR**：记录“为什么 Wails3、为什么 WebView、自动填充边界、vault 格式兼容策略”。
5. **不要删除 SwiftUI 端**，直到 Wails 版通过兼容性测试和一轮真实使用。

---

## 12. 参考

- Wails v3 文档：<https://v3.wails.io/>
- Wails v3 移动端概览（experimental）：<https://v3.wails.io/guides/mobile/>
- Wails v3 iOS 指南与状态表：<https://v3.wails.io/guides/mobile/ios/>
- Wails v3 Android 指南：<https://v3.wails.io/guides/mobile/android/>
- Wails v3 路线图/支持级别：<https://v3.wails.io/status/>
- Wails v3 Changelog（v3.0.0 / v3.1.0 / Android bridge 已知限制）：<https://v3.wails.io/changelog/>
- Wails 安装与 Go 1.26 要求：<https://v3.wails.io/quick-start/installation/>
- 1Password：分享条目（唯一链接、过期、指定邮箱、撤销）：<https://support.1password.com/share-items/>
- 1Password：链接分享的安全模型：<https://support.1password.com/share-items-security/>
- 1Password 白皮书（客户端生成密钥、分享副本）：<https://1passwordstatic.com/files/security/1password-white-paper.pdf>
- Ravenpass（Wails v3 + Go + React，macOS + Android，原生 Android 自动填充，无 iOS 版）：<https://forum.golangbridge.org/t/ravenpass-an-open-source-password-manager-in-go-built-with-wails-v3/42631>
- iOS Credential Provider 扩展的工程约束（社区实践，含扩展资源限制观察）：<https://zenn.dev/kakuremi/articles/kakuremi-ios-autofill-deep-dive>
