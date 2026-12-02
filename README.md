# WebGAL 北风猫整合版 MCP Server

这是独立于 WebGAL 安装目录的本地 `stdio` MCP Server。目前提供 **33 个工具**（覆盖基础设施、只读盘点与剧本解析规划、离线受控工程创建/写入/素材导入/备份回退、演出预览同步与隔离播放器取证、以及 WebVideo+ 视频导出闭环与随包 `ffprobe` 成品核查），全部在本地显式授权目录边界（`config/local.json`，示例见 [local.example.json](config/local.example.json)）内运行。工程写入、创建与恢复仅支持离线模式（检测到本机服务运行或活动导出任务时默认拒绝覆写）；视频导出与预览同步仅连接已运行的本机回环服务并核验物理目录绑定。

## 环境与安装

需要 Node.js 20 或更新版本、npm。仓库使用 TypeScript、官方 MCP TypeScript SDK v2、Zod 和 stdio 传输。

```sh
npm ci
npm run check:agent-docs
npm run typecheck
npm test
```

`npm test` 依次检查 `AGENTS.md` / `GEMINI.md` 同步、编译 TypeScript，并自动运行 `tests/` 下的 `*.test.mjs` 测试套件。测试覆盖真实 stdio 工具发现与调用、非法参数拒绝、路径与本机 HTTP 安全、业务工具结果，以及 stdout 协议纯净性和 stdin 关闭后的正常退出。

## 启动

开发时运行：

```sh
npm run dev
```

编译后运行：

```sh
npm run build
npm start
```

服务端会等待 MCP Client 从 stdin 发来协议消息，因此直接在终端运行时没有交互提示。启动日志写入 stderr；stdout 仅承载 MCP JSON-RPC 消息。

| 类别 | 工具 | 当前能力 |
|---|---|---|
| 基础设施 | `ping`、`echo` | 连通性与原样回显验证 |
| 工程与素材读取 | `list_projects`、`get_project_version`、`list_scenes`、`read_scene`、`read_config`、`list_assets`、`list_shared_libraries`、`resolve_shared_asset`、`inspect_model`、`read_local_presets` | 读取已保存的工程、场景、配置、素材、模型、静态预设与安装引擎/模板 |
| 剧本检查 | `validate_script`、`inspect_script_state`、`check_asset_dependencies` | 静态校验剧本（含常见误写命令提示）、舞台状态和跨场景素材引用 |
| 只读规划与缓存 | `plan_scene_patch`、`plan_batch_edit`、`read_cached_timing` | 生成内存中的局部/批量修改计划，读取已保存的时间缓存与静态估算 |
| 离线受控创建与写入 | `create_project`、`upload_asset`、`commit_scene_patch`、`create_scene`、`update_config` | 离线创建工程、导入单文件素材、修改/新建场景与更新配置（含基线哈希校验、自动备份与读回复验） |
| 备份与回退 | `list_backups`、`preview_restore_diff`、`restore_backup` | 盘点兼容备份、预览恢复差异及离线受控回退（先存当前快照） |
| 演出与预览验证 | `sync_editor_preview`、`verify_scene_playback` | 同步运行中 Terre 嵌入预览，或在隔离无头 Edge 中实机取证（截图、手点/AUTO/音频遥测+随包 `ffprobe`、关键帧归因） |
| 视频导出闭环 | `get_export_capabilities`、`queue_export`、`get_export_job`、`control_export_job`、`verify_export_file` | 探测导出能力、幂等入队、状态/质量门禁查询、取消/重试/缺素材确认继续及离线/联动成品媒体核查（落盘限于 `exportRoots`） |

## 用 MCP Inspector 调试

先运行 `npm ci`，然后在仓库根目录执行：

```sh
npx @modelcontextprotocol/inspector node dist/index.js
```

若尚未编译，先运行 `npm run build`。在 Inspector 页面连接后，于 Tools 中检查 `ping`、`echo` 并调用。也可用 `npx @modelcontextprotocol/inspector npx tsx src/index.ts` 调试开发入口。

## 接入 Codex 或其他 MCP Client

先运行 `npm run build`，再将 `dist/index.js` 的**绝对路径**交给客户端，以 `node` 启动。PowerShell 中可在仓库根目录执行：

```powershell
$serverEntry = (Resolve-Path .\dist\index.js).Path
codex mcp add webgal-beifengmao -- node $serverEntry
codex mcp list
```

也可复制 [Codex TOML 示例](config/codex-mcp.example.toml)中的配置到 Codex 的 `config.toml`，替换 `PATH_TO_REPO` 为本机仓库绝对路径。通用 MCP Client 的 JSON 示例见 [mcp-client.example.json](config/mcp-client.example.json)。不要把实际本机路径或密钥写回示例文件；本地配置文件默认由 `.gitignore` 忽略。Codex 配置方法参考[官方 MCP 指南](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)。

## 项目文档

- Agent 开发行为约束：[AGENTS.md](AGENTS.md) / [GEMINI.md](GEMINI.md)
- 开发计划与执行管理：
  - [总体开发计划](docs/development/总体开发计划.md)（阶段路线、里程碑与验收）
  - [开发规范](docs/development/开发规范.md)（代码、接口、安全与测试细则）
  - [实现与验证记录](docs/development/实现与验证记录.md)（工具状态总表与实测台账）
- 架构设计决策：[0001：项目边界与 MCP 基础](docs/architecture/0001-项目边界与MCP基础.md)
- 技术参考资料：
  - [参考资料索引](docs/reference/README.md)
  - [WebGAL 整合版功能与 MCP 接口映射](docs/reference/webgal/WebGAL整合版功能与MCP接口映射.md)
  - [项目级技能来源](docs/reference/skills/README.md)

当前已实现工具、阶段状态及未覆盖范围见 [总体开发计划](docs/development/总体开发计划.md) 与 [实现与验证记录](docs/development/实现与验证记录.md)。
