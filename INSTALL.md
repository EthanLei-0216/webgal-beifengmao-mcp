# 安装与首次验收（Windows）

本项目是第三方独立维护的本地 `stdio` MCP Server（非 WebGAL 北风猫整合版官方组件），v1.0.0 仅支持 Windows。已基于 **WebGAL 北风猫整合版二改正式版 1.1** 实测（`R2程序版本.json` 为 `release 20261127`，对应 [11 月 20 日发布视频](https://www.bilibili.com/video/BV1ayypz2E25/)；WebVideo+ `1.1.19` / kernel `0.6.71` / MyGO `3.2.1` / WebGAL `4.6.4`）；[11 月 28 日发布的新版本](https://www.bilibili.com/video/BV1Ay1TzxEji/) 暂未针对本版本测试。

## 1. 准备环境并获取源码

安装 Node.js `>=22` 与 npm。`verify_scene_playback` 通过 `playwright-core` 自动探测本机 Edge/Chrome；若自动探测失败，可在配置中指定 `previewBrowserPath`，**无需执行 `npx playwright install`**。

任选一种获取方式：

```powershell
git clone https://github.com/EthanLei-0216/webgal-beifengmao-mcp.git
cd webgal-beifengmao-mcp
npm ci
npm run build
```

或者从 [GitHub Releases](https://github.com/EthanLei-0216/webgal-beifengmao-mcp/releases) 下载对应版本的 **Source code (zip)**，解压后在目录中打开 PowerShell 并执行 `npm ci` 与 `npm run build`（源码压缩包不含已安装依赖和编译产物）。本项目不通过 npm 包发布。

## 2. 配置本地显式授权

在仓库内创建 `config/local.json`。可参考 [local.example.json](config/local.example.json)，但其中的 `<PROJECT_ROOT>`、`<SINGLE_PROJECT_ROOT>`、`<WEBGAL_INSTALL_ROOT>`、`<SHARED_ASSET_ROOT>` 和 `<EXPORT_ROOT>` 都是占位符。`loadLocalConfig` 会校验**每一项**已配置路径是否存在，直接复制示例而不删除无效占位项会报错。

以下最小模板只保留常用字段，请将占位符替换为本机已存在的绝对目录：

最小只读 `config/local.json`：

```json
{
  "projectRoots": [
    { "id": "stories", "kind": "collection", "path": "<PROJECT_ROOT>" }
  ]
}
```

最小读写 `config/local.json`：

```json
{
  "projectRoots": [
    { "id": "stories", "kind": "collection", "path": "<PROJECT_ROOT>" }
  ],
  "installRoot": "<WEBGAL_INSTALL_ROOT>"
}
```

- `kind: "collection"` 表示目录下包含多个工程；如果路径本身是单个工程，改为 `"kind": "project"`。
- 基础只读工具仅需 `projectRoots`；`commit_scene_patch`、`create_scene`、`update_config`、`restore_backup`、`upload_asset`、`create_project` 及预览同步/导出能力均需配置 `installRoot`（用于核验编辑器与导出服务离线或读取随包资源）。
- 按需补充：`exportRoots`（视频导出落盘与成品核查必填）、`sharedAssetRoots`（共享素材只读）、`previewBrowserPath`（本机 Edge/Chrome 可执行文件绝对路径）。
- Windows 路径写入 JSON 时，反斜杠须转义为 `\\`，或直接使用 `/`，例如 `"C:/example/projects"`。请只授权实际需要访问的目录，避免把整个磁盘或整合版安装目录配置为 `projectRoots`，也不要把本机路径写回示例文件。
- 如需将配置文件放在仓库外，可设置环境变量 `WEBGAL_MCP_CONFIG` 指向该 JSON 文件的绝对路径；未设置时默认读取被 Git 忽略的 `config/local.json`。

## 3. 接入 MCP Client

以下配置均使用已构建的 `dist/index.js`，请将 `PATH_TO_REPO` 替换为本机仓库绝对路径（JSON 中可用 `/`）。如果客户端不继承 `WEBGAL_MCP_CONFIG`，直接使用默认的 `config/local.json` 即可。

**Codex**：在仓库目录的 PowerShell 中运行：

```powershell
$serverEntry = (Resolve-Path .\dist\index.js).Path
codex mcp add webgal-beifengmao -- node $serverEntry
codex mcp list
```

也可参考 [Codex TOML 示例](config/codex-mcp.example.toml)。

**Claude Desktop / Claude Code / Cursor / 通用 JSON 客户端**：在客户端的本地 MCP 设置中新增 `stdio` 服务，命令为 `node`，参数为 `dist/index.js` 的绝对路径。支持 `mcpServers` 结构的客户端可参考 [通用 JSON 示例](config/mcp-client.example.json)：

```json
{
  "mcpServers": {
    "webgal-beifengmao": {
      "command": "node",
      "args": ["PATH_TO_REPO/dist/index.js"]
    }
  }
}
```

不同客户端的配置文件路径与界面入口略有差异，按对应客户端的 `stdio` MCP 方式填写同一命令和参数即可（不要将其作为 HTTP URL 连接）。

## 4. 验证安装

在仓库目录执行：

```powershell
npm run check:agent-docs
npm run typecheck
npm run build
npm test
node dist/index.js
```

最后一条命令会等待 MCP Client 通过 `stdin` 发送协议消息，终端无交互提示属于正常现象，按 `Ctrl+C` 退出（启动日志写入 `stderr`，`stdout` 仅承载协议消息）。随后可在客户端中检查 `ping`、`list_projects`、`get_project_version`。测试写入、恢复、预览或导出前，建议先备份工程并在副本工程上试跑。

可复制给 Agent 的首次验收提示词：

> 请先阅读本仓库的 INSTALL.md，仅使用我已在 config/local.json 中授权的目录。先依次调用 `ping`、`list_projects` 和 `get_project_version` 检查连通性、工程列表与版本信息（先保持只读，不修改任何文件）。确认正常后，如果我要测试写入、恢复、预览或导出，请等我指定测试用的副本工程再继续。
