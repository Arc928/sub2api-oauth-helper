# Sub2API OpenAI OAuth Helper

面向官方 `Wei-Shaw/sub2api`（兼容 `v0.2.26`+）的本地桌面端辅助工具（Electron + TypeScript + React + `playwright-core`）：在本地维护或批量导入账号信息（邮箱、密码、2FA TOTP 密钥、可选代理与目标账号配置），手动触发单个或批量半自动 OAuth 登录，并自动将获取到的 OAuth 凭据回写到你的 Sub2API 中转站。

## 特性与安全边界

- **纯本地桌面应用、零端口暴露**：前后端通过 Electron 隔离 IPC 通信（`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，主进程校验调用来源主框架），不再监听本地 HTTP 端口，也不占用 `localhost:1455` 端口。
- **凭据不出本机**：配置、账号队列与中断批次状态以原子写方式保存在系统用户数据目录的 `state.json`（附带 `.bak` 备份）。`0600` 文件权限与 `0700` 目录权限仅适用于 macOS / Linux；Windows 不会自动设置等效的 NTFS ACL，多用户机器请自行限制数据目录的访问权限。可通过环境变量 `SUB2API_HELPER_DATA_PATH` 覆盖路径，或在应用左下角点击「打开数据目录」快速定位：
  - macOS：`~/Library/Application Support/sub2api-oauth-helper/state.json`
  - Windows：`%APPDATA%\sub2api-oauth-helper\state.json`
- **工作台自动同步**：保存 Sub2API 地址和管理员密钥 / Token 后，进入工作台即同步远端 OpenAI OAuth 账号，此后每 5 秒刷新一次，可暂停或立即同步。离开工作台停止轮询；上次请求未完成时跳过本轮，失败时保留最近一次成功的数据。同步只读取中转站的账号和分组，不触发登录、额度探测或调度变更。
- **独立隔离、默认后台隐藏的真实 Chrome**：通过 `playwright-core` 启动本机真实 Chrome（`channel: "chrome"`，未安装时回退 Chromium），不随包内置 ~300 MB 浏览器。每个账号使用独立临时 `BrowserContext`（支持独立 HTTP/SOCKS 代理与鉴权）。默认开启「后台静默登录（`headless_login`）」：
  - **macOS**：通过 CDP 获取 Chrome 主进程 PID，使用 AppKit（JXA）隐藏并恢复原前台应用焦点（Dock 栏仍会显示图标）。
  - **Windows / 降级路径**：通过 CDP `Browser.setWindowBounds` 最小化与恢复窗口。
  - 可在「连接与策略」关闭静默登录，或在任务运行中随时点击「显示 Chrome 窗口」拉至前台。
- **合规人机边界与同页热切**：遇到 Cloudflare / Turnstile 人机验证、邮箱验证码、未配置 2FA 密钥、需手动确认的工作区/授权页、跳转至非 OpenAI 第一方域名的登录页（如第三方 SSO），或表单提交/未知页面停留超时时，会自动暂停并**保留当前页面直接切到前台**（不重开浏览器、不重填表单、不重发验证码）；人机验证日志附带脱敏命中维度（`url`/`iframe`/`text`/`title`）。已封禁账号在隐藏模式下直接中止并关闭浏览器，不打扰前台。
- **写前落盘（WAL）与核对恢复**：`exchange-code`、`apply-oauth-credentials`、`create-openai-account` 与 `DELETE` 写请求**绝不自动重试**；响应丢失或 HTTP `5xx`/`408` 转入 `reconcile_required`，支持基于 `oauth_helper_operation_id` 自动核对或人工确认。应用退出时优雅终止任务、关闭外部 Chrome 并将未完成项记为 `pending`，下次启动可一键「续跑未执行项」。
- **桌面工作台 UI**：深/浅双主题（默认深色 Obsidian 风格），左侧导航栏区分四个视图：**工作台**（5 格 KPI + 账号队列 + 中转站状态筛选/一键勾选未入库与异常账号 + 侧边实时登入控制台）、**录入账号**（单个添加 / 批量粘贴预览）、**连接与策略**（分组 Chips + 2×2 行为开关 + 按资源单独重试）、**配置与备份**（原生文件对话框导出/导入 + 拖拽 JSON）。
  - 账号队列和「仅中转站」列表均显示分组、账号状态、并发容量（当前占用 / 上限）、5 小时和 7 天用量窗口以及调度开关与优先级。可按分组名或 ID 搜索。用量为中转站最近一次观测值，悬停查看重置和采样时间；无观测数据不代表用量为零。

## 环境要求

- **Node.js** `>= 22`（推荐 Node 24）
- **Google Chrome**（本机已安装；若未安装，可执行 `npx playwright-core install chromium`）

## 开发与构建

```bash
# 安装依赖（playwright-core 默认不下载浏览器，环境变量作双保险）
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci

# 启动开发模式（Electron + Vite HMR）
npm run dev

# 类型检查
npm run typecheck

# 运行全量单元测试（main + renderer）
npm test
# 也可单独运行：
npm run test:main
npm run test:renderer

# 构建生产包（输出至 out/）
npm run build
```

## 打包安装包

产物输出至 `release/`（`playwright-core` 自动通过 `asarUnpack` 解包以支持拉起外部驱动）：

```bash
# macOS（.dmg + .zip；electron-builder.yml 已配置 ad-hoc 签名 identity: "-"，避免 Apple Silicon 报「已损坏」）
npm run package:mac

# macOS 仅生成未打包的 .app 目录（快速冒烟）
npm run package:mac:dir

# Windows（NSIS 安装包 + Portable 便携版，x64）
CSC_IDENTITY_AUTO_DISCOVERY=false npm run package:win
```

> 仓库已内置 GitHub Actions 工作流（`.github/workflows/ci-release.yml`）：`main` 分支 push / PR 自动在 `macos-latest` 与 `windows-latest` 执行 `typecheck`、`test` 与 `build`；推送 `v*` 标签或手动触发 `workflow_dispatch` 将自动产出双端安装包，并对 macOS `.app` / `.dmg` / `.zip` 执行 `codesign --verify --deep --strict` 签名校验。

### macOS 安装与首次打开说明

#### 方式 1：通过 Homebrew Tap 安装（Apple Silicon，推荐，安装后零弹窗）

Cask 会在 `postflight_steps` 中自动清除 `com.apple.quarantine`，安装后可直接双击启动且支持 `brew upgrade` 升级：

```bash
# 安装（独立 Tap：Arc928/homebrew-tap）
brew install --cask Arc928/tap/sub2api-oauth-helper

# 升级 / 卸载
brew upgrade --cask sub2api-oauth-helper
brew uninstall --cask sub2api-oauth-helper
```

> 也可直接从本仓库内置的 `Casks/sub2api-oauth-helper.rb` 安装：
> ```bash
> brew tap Arc928/sub2api-oauth-helper https://github.com/Arc928/sub2api-oauth-helper.git
> brew install --cask Arc928/sub2api-oauth-helper/sub2api-oauth-helper
> ```
>
> **维护者自动同步**：已通过 `Arc928/homebrew-tap` 单仓库可写 Deploy Key（私钥存于主仓库 Actions Secret `HOMEBREW_TAP_DEPLOY_KEY`，亦兼容 `HOMEBREW_TAP_TOKEN`）完成自动同步配置。每次推送 `v*` 标签发版时，CI 会自动调用 `scripts/render-homebrew-cask.mjs` 更新 `Arc928/homebrew-tap` 中的 Cask 版本号与 `sha256`。

#### 方式 2：直接下载 GitHub Release `.dmg`

GitHub Release 的 macOS 安装包使用本地 **ad-hoc 签名**（未购买 Apple 开发者证书及公证），因此通过浏览器下载后首次打开会触发 macOS Gatekeeper 提示「无法验证开发者」（不会再报「已损坏」）。将 `Sub2API OAuth Helper.app` 拖入「应用程序（`/Applications`）」后，任选其一放行即可：

1. **系统设置放行（推荐）**：双击打开并点「完成」关闭提示 → 打开 **系统设置 → 隐私与安全性** → 点击底部关于 `Sub2API OAuth Helper` 的 **「仍要打开」**。
2. **终端移除隔离属性**：
   ```bash
   xattr -dr com.apple.quarantine "/Applications/Sub2API OAuth Helper.app"
   ```

## 本地配置、备份与旧版迁移

`state.json` 与备份 JSON 与旧版 Python Web 工具保持 **100% 字段兼容**。如果你此前使用过旧版 Python 版本，可在应用的「**配置与备份**」视图直接选择或拖入旧版导出的 JSON 或旧目录 `data/state.json` 预览并导入。

- **两种导出范围**（调用系统原生保存对话框，原子写入）：
  - **仅连接与默认配置**（默认脱敏）：将 `api_key` 置空（`secrets_redacted: true`）；如需迁移密钥，可手动勾选「包含管理员密钥 / Token（明文）」。
  - **完整备份（配置 + 账号）**：包含连接配置、明文管理员密钥以及全部账号密码与 2FA 密钥，不支持脱敏导出，请妥善保管，勿上传至公开仓库或聊天群。
  - 配置表单存在未保存修改时，界面会提示导出将使用最近一次已保存的配置。
- **支持的导入格式**：完整备份 JSON、纯配置包装 JSON、裸 `Sub2APIConfig` 对象、以及不含 `version` 字段的旧版 `data/state.json`。
- **预览与保护机制**：导入前需先「预览导入」；管理员密钥在差异预览中全程脱敏；默认勾选「导入文件密钥为空时保留本地现有密钥」；重复邮箱支持 `skip` / `overwrite`（自动跳过待补存与待核对账号）/ `keep_both`；任务运行中或本地状态损坏时禁止导入；连接参数变更后自动清空分组/代理缓存并提示重测连接。

## 项目结构

```text
src/
├── shared/      # main / preload / renderer 共享类型、IPC 通道常量与备份预检
├── main/        # Electron 主进程：StateStore、Sub2APIClient、TOTP、windowControl、BrowserLogin、OAuthJobManager、IPC
├── preload/     # contextBridge 强类型 window.oauthHelper 桥接
└── renderer/    # React + TypeScript + Vite 桌面工作台 UI
test/
├── main/        # 主进程 Vitest 单元测试
└── renderer/    # 渲染进程 Vitest + React Testing Library 测试
build/           # 应用图标（icon.svg / icon.png / icon.icns / icon.ico）
```
