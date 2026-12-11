# 文档索引

本目录只保留**与当前实现一致**的文档。历史协作流程、迁移期临时记录不再随仓库维护；需要追溯请查阅 git 历史。

| 文档 | 内容 | 维护时机 |
| --- | --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 进程模型、主进程 JS 引擎、preload 桥、IPC 与安全、工具平台、存储、更新、网页版 / Android、测试与 CI、已知限制 | 进程结构、IPC / 事件契约、存储 schema、工具加载方式、更新链路变化时 |
| [PROJECT-GUIDE.md](PROJECT-GUIDE.md) | 环境与命令、目录约定、调试、工具开发流程、打包发布、常见坑、提交前检查清单 | 构建脚本、npm scripts、开发流程、发布流程变化时 |
| [web-design.md](web-design.md) | 网页版（轻客户端）设计：同源登录、降级清单、首屏与增量策略 | 网页版行为变化时 |
| [android-design.md](android-design.md) | Android 壳设计：Capacitor 容器、渲染层复用、更新检查 | Android 壳/构建变化时 |
| [tools/工具开发协议.md](tools/工具开发协议.md) | 工具扩展开放协议：包格式、`manifest.json` Schema、权限模型、RPC 与事件、上架检查表 | 协议语义变化时（需升版本号并说明兼容性） |

根目录另见 [README.md](../README.md)（项目概览与快速开始）、[CHANGELOG](../CHANGELOG)（版本日志）、[deploy/README.md](../deploy/README.md)（服务器部署）。

## 迁移参考（历史）

以下文档记录 5.0.0（Tauri 分支）到 Electron 的迁移盘点与计划，**仅作历史参考**，不代表当前实现：

- [MIGRATION-INVENTORY-5.0.0.md](MIGRATION-INVENTORY-5.0.0.md)
- [MIGRATION-PLAN-visible-features.md](MIGRATION-PLAN-visible-features.md)

## 撰写约定

1. **只写现行实现**：不保留已于当前版本移除的壳/技术栈描述；历史背景最多一句话。
2. **路径可验证**：文档中的文件路径、命令、事件名、RPC 方法名必须能在仓库与 `package.json` 中找到。
3. **契约同步**：事件名、RPC 方法、错误码、存储键发生变化时，同步更新 `ARCHITECTURE.md`；只在协议语义变化时才改工具协议文档。
4. **不写入敏感信息**：文档中不出现真实账号、密码、Token、内网密钥；示例使用占位值。
