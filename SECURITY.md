# 安全说明

本项目是以当前 Windows 用户权限运行的本地 `stdio` MCP Server，**没有操作系统级沙箱**。本地配置 `config/local.json` 或 `WEBGAL_MCP_CONFIG` 指定的文件是最大授权边界；请仅授予实际需要的工程目录。基础只读工具仅需 `projectRoots`；离线写入、创建、恢复、预览同步与导出相关能力需按用途配置 `installRoot`，导出落盘另需 `exportRoots`。`installRoot` 只允许特定白名单读取，严禁修改整合版程序本体。不要把整个磁盘或整合版程序本体授权为 `projectRoots`。

写入前请备份数据，先在隔离副本工程验证。工具读取已保存的磁盘内容，无法保护编辑器中尚未保存的缓冲区；离线写入守卫会在本机编辑器或导出服务活跃、或状态无法确认时拒绝操作。任务入队、文件写入与真实画面/音频或导出成品核验是不同结果。

提交公开 Issue 时，**不要附上** `config/local.json`、`video-export-service.json`、Bearer 令牌、私人作品内容或私密本机路径；请先脱敏日志和截图。普通问题可提交至 [Issues](https://github.com/EthanLei-0216/webgal-beifengmao-mcp/issues)。安全漏洞请优先通过 GitHub 仓库的 **Security Advisories** 私下报告，或发送邮件至 `a1299486911@gmail.com`。
