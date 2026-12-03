# WebGAL 北风猫整合版 MCP Server

**让 Agent 帮你安装：**把 [INSTALL.md](INSTALL.md) 发给 Agent，并由你本人明确指定允许访问的工程目录和整合版安装目录。不要让 Agent 自行扩大目录授权。

本项目是**第三方独立维护的 MCP 适配层，不是 WebGAL 北风猫整合版官方组件**。它通过本地 `stdio` 向 MCP Client 提供 33 个工具，覆盖工程与剧本读取、静态检查与规划、离线受控写入和恢复、预览取证、WebVideo+ 导出与成品核查。当前仅支持 Windows，要求 Node.js `>=22` 与 npm；通过 GitHub 仓库及 GitHub Release 源码包分发，不发布到 npm。

## 兼容性与边界

- 已实测：**WebGAL 北风猫整合版二改正式版 1.1**，`R2程序版本.json` 为 `release 20261127`，对应作者 [11 月 20 日发布视频](https://www.bilibili.com/video/BV1ayypz2E25/)；11 月 27 日是本地下载/打包时间。组件版本为 WebVideo+ `1.1.19`、kernel `0.6.71`、MyGO `3.2.1`、WebGAL `4.6.4`。
- 作者 [11 月 28 日发布的新版本](https://www.bilibili.com/video/BV1Ay1TzxEji/) **尚未针对 v1.0.0 测试**，接口与行为兼容性未经验证。
- 基础只读工具仅需显式配置 `projectRoots`。六个离线写入、创建与恢复工具必须同时配置 `installRoot`，以核验本机编辑器与导出服务离线。预览同步与导出相关能力也需要 `installRoot`，导出落盘还需 `exportRoots`；隔离播放器取证依赖本机浏览器和按需可读的安装资源。
- 写入只面向已保存的磁盘内容，不读取编辑器中未保存的草稿；视频任务入队不代表导出完成。**操作前备份自己的工程数据**，写入与恢复先在隔离副本工程演练。

## 工具概览

| 分组 | 工具 |
|---|---|
| 基础设施 | `ping`、`echo` |
| 工程与素材读取 | `list_projects`、`get_project_version`、`list_scenes`、`read_scene`、`read_config`、`list_assets`、`list_shared_libraries`、`resolve_shared_asset`、`inspect_model`、`read_local_presets` |
| 剧本检查 | `validate_script`、`inspect_script_state`、`check_asset_dependencies` |
| 只读规划与缓存 | `plan_scene_patch`、`plan_batch_edit`、`read_cached_timing` |
| 离线受控创建与写入 | `create_project`、`upload_asset`、`commit_scene_patch`、`create_scene`、`update_config` |
| 备份与回退 | `list_backups`、`preview_restore_diff`、`restore_backup` |
| 演出与预览 | `sync_editor_preview`、`verify_scene_playback` |
| 视频导出 | `get_export_capabilities`、`queue_export`、`get_export_job`、`control_export_job`、`verify_export_file` |

## 安装、验证与反馈

完整的 Git 克隆、Release 源码包构建、本地授权、MCP Client 接入和首次验收步骤见 [INSTALL.md](INSTALL.md)。开发者可运行：

```powershell
npm ci
npm run check:agent-docs
npm run typecheck
npm run build
npm test
```

服务端启动日志只写入 stderr；stdout 只承载 MCP JSON-RPC。安全模型和报告渠道见 [SECURITY.md](SECURITY.md)，版本变更见 [CHANGELOG.md](CHANGELOG.md)，当前实现与未验证范围见 [实现与验证记录](docs/development/实现与验证记录.md)。普通问题请提交到 [Issues](https://github.com/EthanLei-0216/webgal-beifengmao-mcp/issues)。

## License

本项目原创代码与文档采用 [MIT License](LICENSE)，`Copyright (c) 2026 EthanLei-0216 (FollowTrigger)`。仓库附带的第三方参考内容继续适用各自上游许可证：`docs/reference/mcp-official/` 为 CC-BY-4.0 / MIT，详见 [参考资料说明](docs/reference/README.md)及目录内许可证；`.agents/skills/` 为 Apache-2.0，详见 [技能来源说明](docs/reference/skills/README.md)及[上游许可证](docs/reference/skills/mcp-server-dev-LICENSE)。
