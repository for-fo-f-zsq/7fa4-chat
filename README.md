# 7fa4-chat-server

轻量自建聊天后端（Node 22 + 内置 `node:sqlite`，零外部依赖），对齐 `oj_web/modules/chat.js` 协议子集并扩展能力协商（`caps`）、10MB 文件上传下载与全量用户目录。

## 能力与环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `HOST` | `127.0.0.1` | 监听地址 |
| `PORT` | `8090` | 监听端口 |
| `SERVER_ID` | `forfof-chat` | `/chat/info` 自报 `server.id` |
| `SERVER_NAME` | `Forfof Chat` | `/chat/info` 自报 `server.name` |
| `TOKEN_COUNT` | `100` | 滑动窗口内最大发言次数 |
| `TIME_LIMIT` | `60` | 滑动窗口秒数（60s 内最多 100 token） |
| `LENGTH_LIMIT` | `102400` | 单条文本/base64 消息字节上限 |
| `FILE_LIMIT` | `10485760` | 文件上传字节上限（10MB） |
| `SECURE_COOKIE` | `0` | HTTPS 部署时设为 `1` |

## 常用命令

```bash
# 运行冒烟测试
npm test

# 启动服务
npm start

# 添加或重置用户（自动加入默认全体群）
node scripts/manage-users.mjs add <username> <password> [nickname] [isAdmin:0|1]
node scripts/manage-users.mjs list
```

## 管理后台

浏览器打开 `https://<域名>/admin`，用 `is_admin=1` 的账号登录（登录态与聊天客户端共用 `sessions` 表）。

- 覆盖：账号（改字段、重置密码、禁言、设/撤管理员、新建、删除）、关注关系（增删、补齐全员互关）、群与成员、消息检索与删除、文件删除、公告、审计日志。
- 所有写操作写入 `admin_logs`；非管理员访问 `/api/admin/*` 一律 401/403。
- 关注关系表 `watches(watcher_id, watchee_id)` 即客户端 `watchee`/`watcher` 的来源：`watchee` = 我关注了对方，`watcher` = 对方关注了我。**默认「关注自己」是隐式规则（查看自己恒为 true/true），不写库**；用户之间默认零关注，私聊需要对方先关注你（`watcher=true`）。管理员可在后台「关注」页显式加边，或点「补齐全员互关」一次性建全互关。

## 备份与恢复

停止服务后备份整个 `data/` 目录（含 `chat.db` 与 `uploads/`），恢复时原样放回并启动 `7fa4-chat-server.service`。
