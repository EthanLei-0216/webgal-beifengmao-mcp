# WebGAL 北风猫整合版 MCP Server

面向本机 `D:\software\WebGAL-beifengmao` 的独立 MCP Server 项目。当前仓库已建立目录、Git 与参考文档；服务端代码尚未实现。

## 目录

| 路径 | 用途 |
|---|---|
| `.agents/skills/` | 项目级 MCP 开发 Agent Skills；以本仓库为工作目录时供 Codex 发现。 |
| `src/` | MCP Server 与 WebGAL 适配层源码。 |
| `tests/` | 协议和工程操作测试。 |
| `config/` | 示例配置；实际路径、令牌与密钥不要提交。 |
| `examples/` | 脱敏的示例工程和调用样例。 |
| `docs/architecture/` | 设计决策与实现记录。 |
| `docs/reference/webgal/` | 已完成的整合版功能与接口映射。 |
| `docs/reference/mcp-official/` | 按上游提交固定的 MCP 官方文档快照。 |

## 实施边界

- 开发初期按本地 `stdio` Server 设计；分发时再评估 MCPB。
- 先对照 `docs/reference/webgal/` 选择可调用能力，再把手册中的创作步骤作为 Agent 工作流设计。
- 内部 HTTP 路由与前端对象均为版本绑定入口；写入操作需要项目路径约束、预览差异与备份。
- 原整合版安装目录只作为被适配对象；不要将其生成文件、素材、令牌或第三方工具并入本仓库。

## 文档

参见 [参考资料索引](docs/reference/README.md)。

已安装技能的来源及适用边界参见 [技能来源记录](docs/reference/skills/README.md)。
