<p align="center">
  <img src="猫爪图标高清/猫爪_深色_1024.png" width="120" alt="Toki">
</p>

<h1 align="center">Toki</h1>

<p align="center">Google Flow / Gemini / ChatGPT 多账号批量出图的桌面工具（Windows / Mac）</p>

---

Toki 会打开你电脑上的 Chrome，用你自己登录的账号，在 Google Flow、Gemini 和 ChatGPT 上自动批量出图，并把图片按编号保存到本地。

## 功能

- **批量出图**：一次导入几十、几百条提示词，自动排队，用多个账号轮流出图。
- **三个平台**：Google Flow（优先下载 2K）、Gemini（1K）和 ChatGPT 生图。
- **Gemini 整套发词**：同一组、同一批垫图的词放进同一个对话，垫图只传一次，自动加上「一条词出一张图」，再一条接一条画完；一套太长时自动分成几个对话。
- **Flow 页面语言**：支持简体中文、繁体中文、英语、韩语和意大利语；新账号弹的新手引导会自动关掉。
- **Flow 自动补 2K**：谷歌临时不给 2K 时先存 1K，之后自动补成 2K 覆盖原文件；你移走、改名或改过的图不会动。
- **表格导入**：支持本地 Excel，也支持公开的谷歌表格链接。表格里有多列提示词时，可以选择用哪几列。
- **账号池**：每个账号使用独立的 Chrome 资料目录，登录一次以后都能用；会自动跳过不可用的账号。可以导出账号做备份，再用「批量导入」加回来。Arena 账号目前只能先存着，还不能出图。
- **批量导入账号**：两种方式。「账号导入」每行一个邮箱和密码，登录时自动填好，验证码自己完成；「Cookie 导入」直接用 Cookie，不用再登录。
- **AI 放大**：ChatGPT 出的图可以自动放大 2 倍，默认关闭。「快速」适合插画和带文字的图，「精细」更像真实照片但慢很多。在自己电脑的显卡上计算，不上传图片；原图保留在「原图」文件夹。
- **批量重命名、清空任务**：图片和文件夹可以批量改名，日期可以选今天或以前的，能撤销；批量 Flow 的任务可以一键清空已完成的或全部，不删图片。
- **断点续跑**：已完成的任务会自动跳过，「全重跑」才会重新出图。
- **静默模式**：后台运行，不抢鼠标和键盘焦点。
- **AI 软件控制（MCP）**：Claude、ChatGPT 电脑版、Antigravity、Cursor 等 AI 软件可以直接调用 Toki 出图、查进度、停止。见 [mcp/接入说明.md](mcp/接入说明.md)。
- **云端 AI 控制**：让 Meta Muse 这类在云端运行的 AI 也能下出图任务、查进度、停止。默认关闭，要另外安装 Cloudflare 的 cloudflared。

## 使用要求

- Windows 10 / 11（64 位），或 macOS（Apple 芯片 / Intel 芯片）
- 已安装 Google Chrome
- 自己的 Google Flow / Gemini / ChatGPT 账号

## 安装

到右侧 [Releases](../../releases) 下载：

| 电脑 | 下载 |
|---|---|
| Windows | `Toki-Setup-x.x.x.exe`，双击安装 |
| Mac（M 系列芯片） | `Toki-x.x.x-mac-arm64.dmg`，打开后把 Toki 拖进「应用程序」 |
| Mac（Intel 芯片） | `Toki-x.x.x-mac-x64.dmg` |

- 账号、配置保存在 `%APPDATA%\Toki\data`（Mac：`~/Library/Application Support/Toki/data`），卸载时不会删除。
- 默认输出到「图片\Toki 输出图片」，可以在设置里修改。
- 安装包暂时没有数字签名：
  - Windows 可能提示「Windows 已保护你的电脑」，点「更多信息 → 仍要运行」。
  - Mac 第一次打开如果被拦，到「系统设置 → 隐私与安全性」点「仍要打开」；如果提示「已损坏」，在终端运行 `xattr -cr /Applications/Toki.app`。
- Mac 版用 MCP 让 AI 软件控制 Toki 需要先装 [Node.js](https://nodejs.org/)。Mac 版还没有在真机上完整测试过，遇到问题欢迎提 Issue。

## 从源码运行

需要 [Node.js](https://nodejs.org/) 20 或更高版本。

```powershell
git clone https://github.com/toki454233-netizen/Toki.git
cd Toki
npm ci
npm start
```

开发版的数据保存在项目里的 `data/` 文件夹（已在 `.gitignore` 中排除，不会上传）。

### 打包安装程序

```powershell
npm run build
```

生成的安装包在 `dist/Toki-Setup-x.x.x.exe`。也可以直接双击 `打包安装程序.bat`。Mac 版需要在 Mac 上运行 `npm run build:mac`。

推送 `v` 开头的标签（例如 `v1.0.1`）时，GitHub Actions 会自动打包 Windows 和 Mac 版并发布到 Releases。

## 项目结构

```
src/
  main.js              主进程：窗口、配置、文件读写、表格读取、MCP 控制接口
  preload.js           界面能调用的方法清单
  renderer/            界面（HTML / CSS / JS）
  services/
    flowRunner.js      Google Flow 自动化
    geminiRunner.js    Gemini 自动化
    gptRunner.js       ChatGPT 自动化
    excelReader.js     Excel 读取
    sheetsService.js   谷歌表格读取
    configStore.js     配置读写和自动备份
    accountExport.js   导出账号
    accountImport.js   看懂批量导入的账号和 Cookie
    loginFill.js       登录窗口里自动填邮箱和密码
    upscaler.js        AI 放大：排队、读写文件
    limitText.js       识别额度用完和恢复时间
    mcpTools.js        提供给 AI 软件的工具清单
    cloudBridge.js     云端 AI 控制（Cloudflare 临时通道）
  upscale/             AI 放大的计算代码，在不能联网的隐藏窗口里运行
mcp/                   MCP 传话脚本和接入说明
assets/  build/        图标、AI 放大用的数字文件（assets/upscale）
```

## 安全与隐私

- 账号的登录状态只保存在你自己电脑上，不会上传到任何地方。
- 「导出账号」生成的文件没有加密，里面有登录资料，拿到它的人就能用你的账号，请自己保管好，用完最好删掉。
- 「账号导入」的密码加密后存在你自己电脑上，只在打开登录窗口时填进谷歌或 OpenAI 的官方登录页，不会写进日志和「导出账号」的文件，也不会给 AI 软件。
- 软件默认不依赖任何第三方服务器，只访问 Google、OpenAI 和你提供的表格链接。
- MCP 控制默认关闭；打开后只接受本机、带随机口令的请求。
- 云端 AI 控制默认关闭。打开期间，Toki 的控制接口能从外网访问（经过 Cloudflare），靠随机口令保护；口令泄露的话，别人能用你的账号出图。关掉开关或退出 Toki 就断开，每次打开都换新网址和新口令。
- 完整的安全审核和修复记录见 [安全报告.md](安全报告.md)。

## 注意

- 本工具使用你自己的账号操作，出图会消耗账号额度。请遵守 Google 和 OpenAI 的服务条款，自动化使用可能导致账号受限，风险由使用者自行承担。
- 本项目与 Google、OpenAI 没有任何关联。

## 第三方组件

- [Electron](https://www.electronjs.org/)（MIT）
- [Playwright](https://playwright.dev/)（Apache-2.0）
- AI 放大用的两个数字文件来自 [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN)（BSD-3-Clause，作者来自腾讯 ARC 实验室），授权见 `assets/upscale/LICENSE-Real-ESRGAN.txt`。只用了训练好的数字，没有用它的程序，计算代码是 Toki 自己写的。
