# 安装与首次验收（Windows）

本项目是第三方独立维护的本地 `stdio` MCP 适配层，并非 WebGAL 北风猫整合版官方组件。v1.0.0 仅支持 Windows；已在 **WebGAL 北风猫整合版二改正式版 1.1** 上实测：对应 [11 月 20 日发布视频](https://www.bilibili.com/video/BV1ayypz2E25/)，本地 11 月 27 日下载/打包，`R2程序版本.json` 为 `release 20261127`，WebVideo+ `1.1.19` / kernel `0.6.71` / MyGO `3.2.1` / WebGAL `4.6.4`。[11 月 28 日发布的新版本](https://www.bilibili.com/video/BV1Ay1TzxEji/) 尚未针对本版本测试，接口及行为兼容性未经验证。

## 1. 准备环境并获取源码

安装 Node.js `>=22` 与 npm。`verify_scene_playback` 使用 `playwright-core` 自动探测本机 Edge/Chrome；若自动探测失败，可在配置中指定 `previewBrowserPath`。**无需执行 `npx playwright install`**。

任选一种获取方式：

```powershell
git clone https://github.com/EthanLei-0216/webgal-beifengmao-mcp.git
cd webgal-beifengmao-mcp
npm ci
npm run build
```

或者从 [GitHub Releases](https://github.com/EthanLei-0216/webgal-beifengmao-mcp/releases) 下载对应版本的 **Source code (zip)**、解压并在解压目录打开 PowerShell。**源码压缩包不含已安装依赖和编译产物，解压后仍须执行 `npm ci` 与 `npm run build`**。本项目不通过 npm 包发布。

## 2. 配置本地显式授权

在仓库内创建 `config/local.json`。可参考 [local.example.json](config/local.example.json)，但其中的 `<PROJECT_ROOT>`、`<SINGLE_PROJECT_ROOT>`、`<WEBGAL_INSTALL_ROOT>`、`<SHARED_ASSET_ROOT>` 和 `<EXPORT_ROOT>` 都是占位符。`loadLocalConfig` 会对**每一项**已配置路径执行存在性与 `realpath` 校验；直接复制示例且未删掉无效占位路径会导致配置报错。以下最小模板只保留当前要用的字段；把占位符改成你本人选择的、已存在的绝对目录。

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

`kind: "collection"` 表示目录里包含多个工程；如果路径本身就是单个工程，改为 `"kind": "project"`。基础工程只读工具仅需 `projectRoots`。`commit_scene_patch`、`create_scene`、`update_config`、`restore_backup`、`upload_asset` 与 `create_project` 均需要 `installRoot`，以检查本机编辑器与导出服务是否离线；缺少时统一拒绝写入。预览同步与导出能力也需要安装目录授权。按需增加：`exportRoots`（仅受控导出与成品核查）、`sharedAssetRoots`（共享素材只读）、`previewBrowserPath`（Edge/Chrome 可执行文件绝对路径）。使用视频导出时须配置 `exportRoots`。

Windows 路径写入 JSON 时，反斜杠必须写成 `\\`，也可直接使用 `/`，例如 `"C:/example/projects"`（仅示意，必须换成实际目录）。**授权目录必须由你本人明确指定**；不要将整个磁盘或整合版程序本体配置为 `projectRoots`，也不要把私人路径写回公开示例文件。可将 `WEBGAL_MCP_CONFIG` 环境变量设为另一份本地 JSON 的绝对路径；未设置时默认使用仓库内被 Git 忽略的 `config/local.json`。

## 3. 接入 MCP Client

以下示例均以已构建的 `dist/index.js` 为入口。把 `PATH_TO_REPO` 换成解压或克隆目录的绝对路径；Windows JSON 内可用 `/`。如果客户端不继承 `WEBGAL_MCP_CONFIG`，直接采用默认的 `config/local.json` 即可。

**Codex：**在仓库目录的 PowerShell 中运行：

```powershell
$serverEntry = (Resolve-Path .\dist\index.js).Path
codex mcp add webgal-beifengmao -- node $serverEntry
codex mcp list
```

也可使用 [Codex TOML 示例](config/codex-mcp.example.toml)。

**Claude Desktop / Claude Code / Cursor / 通用 JSON 客户端：**在客户端的本地 MCP 服务器设置中新增 `stdio` 服务，命令为 `node`，参数为编译入口的绝对路径。支持 `mcpServers` 结构的客户端可参考 [通用 JSON 示例](config/mcp-client.example.json)：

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

Claude Desktop、Claude Code 与 Cursor 各自的设置入口和文件位置可能不同；按客户端当前的本地 MCP 配置界面填写同一命令与参数。客户端应以 `stdio` 启动服务端，不要把它当 HTTP 地址连接。

## 4. 验证安装

在仓库目录执行：

```powershell
npm run check:agent-docs
npm run typecheck
npm run build
npm test
node dist/index.js
```

最后一条命令会等待 MCP Client 通过 stdin 发送协议消息，终端没有交互提示属于正常现象；按 `Ctrl+C` 退出。启动诊断写入 stderr，stdout 仅承载协议消息。也可在客户端工具列表检查 `ping`、`list_projects`、`get_project_version`。进行写入、恢复、预览或导出前，先备份自己的工程，并在**隔离副本工程**演练，切勿直接用正式创作工程或修改整合版程序本体。

可复制给 Agent 的首次验收提示词：

> 请阅读本仓库 INSTALL.md 和 SECURITY.md。仅使用我本人已在 config/local.json 明确授权的目录。依次调用 `ping` → `list_projects` → `get_project_version`，报告连通性、工程清单和版本信息，不打印本机绝对路径或令牌。之后只在我指定的隔离副本工程中演练读取；若需要写入、恢复、预览或短段导出，先核对对应授权、备份及当前离线/服务状态，并如实区分文件保存、任务入队与实际播放/导出完成。
