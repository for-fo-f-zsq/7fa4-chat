# 7FA4-Chat 工具插件开发指南

欢迎为 **7FA4-Chat** 编写你自己的工具插件！  
在这里，每个工具都是一个**纯静态前端小项目**（就像浏览器扩展一样，只需 `manifest.json` + `index.html`），无需后端、无需复杂配置，打包成 `.zip` 即可在 **开发者模式** 下本地导入调试，并提交到 **官方工具商店** 分享给全校同学！

---

## 20 行做出你的第一个工具："Hello Tool"

新建一个文件夹 `hello-tool/`，放入下面两个文件：

### 1. `manifest.json`

```json
{
  "id": "hello-tool",
  "name": "Hello Tool",
  "summary": "我的第一个 7FA4-Chat 小工具",
  "version": "1.0.0",
  "author": 1234,
  "authorName": "你的名字",
  "category": "utility",
  "entry": "index.html",
  "permissions": [],
  "window": { "width": 480, "height": 360, "minWidth": 320, "minHeight": 240 }
}
```

### 2. `index.html`

```html
<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <style>
    body { font-family: system-ui, sans-serif; padding: 24px; margin: 0;
           background: var(--bg-app, #f6f8fb); color: var(--text-main, #1f2328); }
    button { padding: 8px 16px; border-radius: 8px; border: 0; cursor: pointer;
             background: var(--accent-primary, #4b7ae8); color: #fff; }
  </style>
</head>
<body>
  <h2 id="title">Hello, 7FA4-Chat!</h2>
  <p>点击次数：<strong id="count">0</strong></p>
  <button id="btn">点我 +1</button>
  <script>
    const el = document.getElementById('count')
    tool7fa4.theme.onChange(() => {}) // 自动同步宿主主题 CSS 变量
    tool7fa4.storage.get('clicks').then((n) => { el.textContent = n || 0 })
    document.getElementById('btn').onclick = async () => {
      const next = Number(el.textContent) + 1
      el.textContent = next
      await tool7fa4.storage.set('clicks', next)
    }
  </script>
</body>
</html>
```

把这两个文件打成 `hello-tool.zip`，在 **设置 → 工具** 中打开「开发者模式」→ 点击「导入本地工具包 (.zip)」即可立刻运行！

---

## `window.tool7fa4` SDK 速查

宿主会在工具加载时自动注入 `window.tool7fa4`（全部为 Promise 风格，类似 `chrome.*` API）：

| 能力 | API | 说明 |
| --- | --- | --- |
| 初始化信息 | `await tool7fa4.getInit()` | 获取 `appVersion`、`platform`、`theme`、`hostSettings`、`permissions`、`action` |
| 主题同步 | `await tool7fa4.theme.get()` / `tool7fa4.theme.onChange(cb)` | 自动把宿主 CSS 变量注入 `:root`，实时跟随主题切换 |
| 隔离存储 | `tool7fa4.storage.get(k)` / `set(k, v)` / `remove(k)` / `clear()` | 按工具 `id` 隔离持久化，跨版本保留 |
| 文件读写 | `await tool7fa4.files.open(opts)` / `save({ name, text, base64, mime })` | 需权限 `files.read` / `files.write`，由用户主动选择文件 |
| 剪贴板 | `await tool7fa4.clipboard.readText()` / `writeText(text)` | 需权限 `clipboard.read` / `clipboard.write` |
| 通知与外链 | `tool7fa4.notify(title, body)` / `tool7fa4.openExternal(url)` | 需权限 `notifications` / `links.open` |
| 窗口控制 | `tool7fa4.window.setTitle(t)` / `setDirty(bool)` / `onCloseRequested(cb)` / `confirmClose()` | 控制标题、未保存提示与关闭拦截 |
| 用户名单 | `await tool7fa4.users.list()` | 需权限 `users.read`，返回只读用户快照 |
| 分享到聊天 | `await tool7fa4.chat.shareImage(dataUrl)` | 需权限 `chat.share`，弹窗选择会话发送图片 |
| 响应调用 | `tool7fa4.onAction(cb)` | 接收外部传入的 `action` 意图与参数 |

---

## `manifest.json` 字段说明

- **`id`**：全局唯一标识（小写字母、数字、`-`、`_`），发布到商店后不可更改。
- **`author`**：你的 OJ 数字 UID（例如 `1234`），官方工具为 `991`。
- **`permissions`**：按需声明权限（如 `["files.read", "files.write", "clipboard.write"]`），无权限需求填 `[]`。
- **`network`**：默认完全断网运行！如需联网请声明 `{"enabled": true, "domains": ["example.com"]}`。
- **`csp`**：默认禁止外链脚本与远程字体；如使用特殊能力可声明 `{"allowIframe": false, "allowInlineScript": false, "allowDataFont": false}`。
- **离线可用**：工具包内不要引用外部 CDN 脚本或字体，确保断网状态下也能正常启动。
