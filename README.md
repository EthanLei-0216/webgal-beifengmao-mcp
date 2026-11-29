# WebGAL 北风猫整合版 MCP Server

这是独立于 WebGAL 安装目录的本地 MCP Server。目前只提供 `ping` 和 `echo` 两个基础设施测试工具，不读取或修改 WebGAL 文件，也不调用其 API。

## 环境与安装

需要 Node.js 20 或更新版本、npm。仓库使用 TypeScript、官方 MCP TypeScript SDK v2、Zod 和 stdio 传输。

```sh
npm ci
npm run check:agent-docs
npm run typecheck
npm test
```

`npm test` 依次检查 `AGENTS.md` / `GEMINI.md` 同步、编译 TypeScript，并自动运行 `tests/` 下的 `*.test.mjs` 测试套件。当前基础设施集成测试通过真实 stdio 子进程验证 `ping` 与 `echo` 发现和调用、非法参数拒绝、stdout 协议纯净性以及 stdin 关闭后的正常退出。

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

| 工具 | 参数 | 返回 |
|---|---|---|
| `ping` | 无 | `pong` |
| `echo` | 必填字符串 `text` | 原样返回 `text` |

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
