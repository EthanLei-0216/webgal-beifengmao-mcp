# 项目级 MCP 开发技能来源

本仓库的 `.agents/skills/` 包含三个项目级 Agent Skills，保留上游 `SKILL.md` 与各自的 `references/` 原文：

| 技能 | 用途 |
|---|---|
| `build-mcp-server` | MCP Server 需求梳理、部署方式及工具设计。 |
| `build-mcp-app` | 在 MCP Server 上增加聊天界面内的交互组件。 |
| `build-mcpb` | 将本地 Server 与运行时打包分发。 |

- 上游：`anthropics/claude-plugins-official` 仓库的 `plugins/mcp-server-dev/skills/`。
- 固定提交：[`0fbfda5a91f4adc311daca25acc99132f40f0b6e`](https://github.com/anthropics/claude-plugins-official/tree/0fbfda5a91f4adc311daca25acc99132f40f0b6e/plugins/mcp-server-dev/skills)。
- 安装方式：Codex `skill-installer` 的 `install-skill-from-github.py --dest <仓库>/.agents/skills`。
- 授权：上游插件的 [Apache-2.0 许可证](mcp-server-dev-LICENSE)；技能文件未做本地修改。

这些技能原本面向 Claude 开发场景，有些步骤会要求读取 Claude 文档或处理其特定部署方式。用于 WebGAL 的 Codex 项目时，应核对当前客户端的实际能力，并以本仓库的 [项目边界记录](../../architecture/0001-项目边界与MCP基础.md) 和 MCP 官方规范为准。安装技能不会自动安装或运行 MCP Server。
