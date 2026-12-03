# Changelog

## 1.0.0 — 2026-12-03

- 提供 33 个本地 `stdio` MCP 工具，覆盖基础连通、工程与素材读取、剧本校验与修改规划、离线受控工程创建与写入、备份恢复、预览同步与隔离播放器取证、WebVideo+ 视频导出任务与成品核查。
- 六个离线写入、创建与恢复工具统一要求配置 `installRoot`，缺失时拒绝写入并返回 `INSTALL_ROOT_UNCONFIGURED`；基础只读工具仅需 `projectRoots`。保留本地显式目录授权、在线编辑器与活跃导出任务拦截、备份及 SHA-256 核验。
- 服务端握手版本自动从 `package.json` 读取；支持 Windows 与 Node.js `>=22`，通过 GitHub 仓库及 Release 源码包分发。
- 已在 Windows + Codex 环境下基于 WebGAL 北风猫整合版二改正式版 1.1（`release 20261127`，WebVideo+ `1.1.19` / kernel `0.6.71` / MyGO `3.2.1` / WebGAL `4.6.4`）完成实测；11 月 28 日新版本暂未测试。
- 当前限制：部分高级扩展工具尚未纳入首版；导出的视频与音频成品通过技术核查后仍需自行播放确认；已在本地开发机 Windows + Codex 环境下完成实测，其他机器或客户端的使用反馈欢迎提交 Issue，详见 [实现与验证记录](docs/development/实现与验证记录.md)。
