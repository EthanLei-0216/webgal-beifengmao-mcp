# 参考资料索引

## 本机 WebGAL 调查

- [整合版功能与 MCP 接口映射](webgal/WebGAL整合版功能与MCP接口映射.md)：包括功能树、接口层级、手册匹配与“可调用能力 / Agent 工作流”边界。此处是此前交付文档的副本。

## MCP 官方文档快照

目录 `mcp-official/` 按原仓库路径存放，**未修改原文**。`SOURCES.json` 记录上游 Git 提交、逐文件链接与 SHA-256，便于核对或更新。快照是离线参考；实现时仍应检查线上规范和 SDK 的最新版本。

建议阅读顺序：

1. [Build an MCP server](mcp-official/modelcontextprotocol/docs/docs/2026-07-28/develop/build-server.mdx)：Tools、Resources、Prompts 与入门示例。
2. [2026-07-28 规范总览](mcp-official/modelcontextprotocol/docs/specification/2026-07-28/index.mdx)，随后阅读 `basic/`、`server/` 中与实现相关的章节。
3. [TypeScript SDK：Build your first server](mcp-official/typescript-sdk/docs/get-started/first-server.md)、[stdio](mcp-official/typescript-sdk/docs/serving/stdio.md)、[testing](mcp-official/typescript-sdk/docs/testing.md)。
4. [Build with Agent Skills](mcp-official/modelcontextprotocol/docs/docs/2026-07-28/develop/build-with-agent-skills.mdx)：官方推荐的开发辅助技能与本地分发路径。该指南所介绍的三个技能已安装到本仓库 `.agents/skills/`（见下文）；它们仅作为开发辅助技能，不是 MCP Server 的运行时代码，具体加载时机见根目录 [AGENTS.md](../../AGENTS.md) / [GEMINI.md](../../GEMINI.md)。

MCP 官方文档仓库的非规范文档依其 `LICENSE` 声明按 CC-BY-4.0 授权；规范内容及代码的授权以该仓库 `LICENSE` 为准。TypeScript SDK 文档的授权以其仓库 `LICENSE` 为准。本地快照保留各仓库的完整 `LICENSE` 文件。

## 项目级 Agent Skills

`.agents/skills/` 中安装了 `build-mcp-server`、`build-mcp-app` 和 `build-mcpb`。详见 [来源与适用说明](skills/README.md)。
