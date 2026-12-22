## 这一版更新了什么

- **新增 Gemini 出图**：账号池里多了 Gemini；在「批量 Flow」页顶部可以选「用 Flow」或「用 Gemini」。Gemini 网页只给 1K 图（16:9 是 1376×768），要 2K 请用 Flow。
- **Gemini 账号怎么加**：Cookie 留空，添加后点「登录」，用谷歌账号登录一次就行。
- **AI 软件控制（MCP）**：在「批量 Flow」页出图时，跟着页面顶部选的 Flow 或 Gemini 走。
- **下拉列表跟着主题配色**，不再是白底蓝条。

**已经装过旧版的**：先关掉 Toki，再直接运行新安装包装上就行。账号、登录和设置都会保留，不用重新导入。

## 下载哪个

| 电脑 | 下载 |
|---|---|
| Windows 10 / 11 | `Toki-Setup-x.x.x.exe` |
| Mac（M1 / M2 / M3 / M4 芯片） | `Toki-x.x.x-mac-arm64.dmg` |
| Mac（Intel 芯片） | `Toki-x.x.x-mac-x64.dmg` |

不知道自己的 Mac 是哪种芯片：点屏幕左上角苹果图标 →「关于本机」，看「芯片」或「处理器」那一行。

使用前需要先安装 Google Chrome。

如果下面的文件列表里没有 Mac 安装包，说明 Mac 版还没打包好，请过些时候再来看。

## 第一次打开

安装包暂时没有官方数字签名，系统会拦一下：

- **Windows**：如果提示「Windows 已保护你的电脑」，点「更多信息」→「仍要运行」。
- **Mac**：把 Toki 拖进「应用程序」后，第一次打开如果提示「无法验证开发者」，到「系统设置 → 隐私与安全性」，在下方找到 Toki，点「仍要打开」。如果提示「已损坏」，打开「终端」运行下面这行后再打开：
  ```
  xattr -cr /Applications/Toki.app
  ```

## Mac 版说明

- Mac 版暂不支持 AI 放大，其他功能和 Windows 版相同。
- 让 AI 软件控制 Toki（MCP）在 Mac 上需要先安装 [Node.js](https://nodejs.org/)。
- Mac 版由 GitHub 在苹果电脑上自动打包，作者还没有在真机上完整测试过，遇到问题欢迎提 Issue。

## 校验

`SHA256SUMS-windows.txt` 和 `SHA256SUMS-mac.txt` 里是每个安装包的 SHA-256，可以用来确认文件没有被篡改。
