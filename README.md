# WebGAL 北风猫整合版 MCP Server

面向 **WebGAL 北风猫整合版** 的第三方本地 `stdio` MCP 适配层（非官方组件），向 MCP Client 提供 **33 个工具**，覆盖工程与素材读取、剧本校验与修改规划、离线受控写入与备份恢复、演出预览取证，以及 WebVideo+ 视频导出与成品核查。

当前支持 **Windows**，需要 Node.js `>=22` 与 npm，通过 GitHub 仓库及 Release 源码包分发（不发布到 npm）。

> **快速接入**：可直接将 [INSTALL.md](INSTALL.md) 交给 Agent 协助安装；配置授权目录时请由你本人指定具体路径，按需开放。

## 工具概览

| 分组 | 工具 | 说明 |
|---|---|---|
| 基础设施 | `ping`、`echo` | 连通性与参数回显检查 |
| 工程与素材读取 | `list_projects`、`get_project_version`、`list_scenes`、`read_scene`、`read_config`、`list_assets`、`list_shared_libraries`、`resolve_shared_asset`、`inspect_model`、`read_local_presets` | 读取已保存的工程、场景、配置、素材、模型、预设及安装引擎/模板 |
| 剧本检查 | `validate_script`、`inspect_script_state`、`check_asset_dependencies` | 静态检查剧本语法、舞台状态与跨场景素材依赖 |
| 只读规划与缓存 | `plan_scene_patch`、`plan_batch_edit`、`read_cached_timing` | 生成只读局部/批量修改计划，读取时间缓存与静态时长估算 |
| 离线受控创建与写入 | `create_project`、`upload_asset`、`commit_scene_patch`、`create_scene`、`update_config` | 离线创建工程、导入素材、修改/新建场景与更新配置（含哈希校验与备份） |
| 备份与回退 | `list_backups`、`preview_restore_diff`、`restore_backup` | 盘点兼容备份、预览差异并离线恢复（恢复前自动保存当前快照） |
| 演出与预览 | `sync_editor_preview`、`verify_scene_playback` | 同步运行中的 Terre 预览，或在隔离无头浏览器中截图与遥测取证 |
| 视频导出 | `get_export_capabilities`、`queue_export`、`get_export_job`、`control_export_job`、`verify_export_file` | 探测导出能力、任务入队与控制，以及使用随包 `ffprobe` 核查成品 |

## 兼容性与使用说明

- **已实测版本**：**WebGAL 北风猫整合版二改正式版 1.1**（`R2程序版本.json` 为 `release 20261127`，对应作者 [11 月 20 日发布视频](https://www.bilibili.com/video/BV1ayypz2E25/)；WebVideo+ `1.1.19`、kernel `0.6.71`、MyGO `3.2.1`、WebGAL `4.6.4`）。作者 [11 月 28 日发布的新版本](https://www.bilibili.com/video/BV1Ay1TzxEji/) 暂未针对 v1.0.0 测试。
- **目录授权按用途划分**：基础只读工具仅需 `projectRoots`；六个离线写入、创建与恢复工具及预览同步/导出能力需配置 `installRoot`（用于核验本机服务离线或读取随包资源）；视频导出落盘另需 `exportRoots`。
- **使用边界**：离线写入仅面向已保存的磁盘文件，不读取编辑器中未保存的草稿；视频任务入队不代表导出完成。建议操作前备份工程，并先在副本工程试用。

## 安装、开发与反馈

完整的克隆/源码包构建、本地配置与 MCP Client 接入步骤见 [INSTALL.md](INSTALL.md)。本地开发与验证命令：

```powershell
npm ci
npm run check:agent-docs
npm run typecheck
npm run build
npm test
```

服务端启动日志仅写入 `stderr`，`stdout` 仅承载 MCP JSON-RPC 协议消息。

- 安全说明与漏洞报告：[SECURITY.md](SECURITY.md)
- 版本变更：[CHANGELOG.md](CHANGELOG.md)
- 实现状态与实测记录：[实现与验证记录](docs/development/实现与验证记录.md)
- 问题反馈：[Issues](https://github.com/EthanLei-0216/webgal-beifengmao-mcp/issues)

## License

本项目原创代码与文档采用 [MIT License](LICENSE)，`Copyright (c) 2026 EthanLei-0216 (FollowTrigger)`。仓库附带的第三方参考内容继续适用各自上游许可证：`docs/reference/mcp-official/` 为 CC-BY-4.0 / MIT，详见 [参考资料说明](docs/reference/README.md)及目录内许可证；`.agents/skills/` 为 Apache-2.0，详见 [技能来源说明](docs/reference/skills/README.md)及[上游许可证](docs/reference/skills/mcp-server-dev-LICENSE)。
