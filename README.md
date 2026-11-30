# WebGAL 北风猫整合版 MCP Server

这是独立于 WebGAL 安装目录的本地 MCP Server。目前提供 24 个工具：2 个基础设施工具、18 个只读业务工具（含备份盘点与恢复差异预览）和 4 个单文件离线受控写入/恢复工具，可在本地显式授权范围内读取或受控修改已保存的 WebGAL 工程文件。写入与恢复工具仅支持离线模式（检测到本机服务运行时默认拒绝覆写），不触发运行中服务的写入或后台任务。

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
| 工程与素材读取 | `list_projects`、`get_project_version`、`list_scenes`、`read_scene`、`read_config`、`list_assets`、`list_shared_libraries`、`resolve_shared_asset`、`inspect_model`、`read_local_presets` | 读取已保存的工程、场景、配置、素材、模型和静态预设 |
| 剧本检查 | `validate_script`、`inspect_script_state`、`check_asset_dependencies` | 静态校验剧本、舞台状态和素材引用 |
| 只读规划与缓存 | `plan_scene_patch`、`plan_batch_edit`、`read_cached_timing` | 生成内存中的修改计划，读取已保存的时间缓存 |
| 单文件离线受控写入 | `commit_scene_patch`、`create_scene`、`update_config` | 离线单文件剧本修改、新建场景与配置更新（含基线哈希校验、自动备份与读回复验） |
| 备份与回退 | `list_backups`、`preview_restore_diff`、`restore_backup` | 盘点兼容备份、预览恢复差异及离线受控回退（先存当前快照） |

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
