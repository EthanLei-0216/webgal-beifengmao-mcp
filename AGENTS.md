# Agent 开发行为约束

> **双文件同步约束**：本项目同级目录下的 `AGENTS.md` 与 `GEMINI.md` 为一式两份，正文内容必须严格保持同步。每次修改其中任意一份时，必须同时更新另一份，并通过 `npm run check:agent-docs` 校验；仅允许在明确区分的各工具专属元数据或专属段落中存在差异。

本文件定义在本仓库中开展开发、测试与文档维护时的**顶层行为红线与导航入口**；具体代码组织、路径校验算法、本机 HTTP 安全、结构化输出与测试分层细则以 [开发规范](docs/development/开发规范.md) 为唯一事实源。

---

## 项目定位与按问题类型的权威依据

本项目是 **WebGAL 北风猫整合版**的本地 `stdio` MCP Server 适配层，仓库独立于整合版安装目录维护（架构选型见 [0001：项目边界与 MCP 基础](docs/architecture/0001-项目边界与MCP基础.md)）。

不同信息源出现冲突时，**按问题类型确定权威依据**（而非单一固定排序）：

| 问题类型 | 权威依据 | 补充说明 |
|---|---|---|
| **MCP 协议合法性** | [MCP 官方规范](docs/reference/mcp-official/modelcontextprotocol/docs/specification/2026-07-28/index.mdx) 及对应协议版本 | 含消息格式、能力协商、弃用项（如 `2026-07-28` 已弃用 `roots`/`sampling`/`logging`） |
| **SDK API 与类型用法** | `package-lock.json` 实际锁定的 SDK 版本实现/类型及对应官方文档 | 文档快照若与锁定版本存在差异，以锁定版本实际行为为准 |
| **WebGAL 整合版软件行为** | 本机实际运行与隔离工程实测结果（优先于静态调查基线） | 新增或修正实测事实须回填至接口映射与实测台账 |
| **项目架构与安全边界** | [0001：项目边界与 MCP 基础](docs/architecture/0001-项目边界与MCP基础.md) 与 [开发规范](docs/development/开发规范.md) | 路径、目录授权、本机 HTTP、读写分离与隔离测试红线 |
| **阶段目标与范围** | [总体开发计划](docs/development/总体开发计划.md) | 阶段拆分、子里程碑与验收门槛 |
| **当前实现与验证状态** | 仓库源码、自动化测试结果与 [实现与验证记录](docs/development/实现与验证记录.md) | 未实测能力不得记为通过 |

- **防越界裁决原则**：**本机实测发现的软件行为或内部入口能力，绝不能用于放宽 MCP 协议合法性或本项目安全红线。**
- `.agents/skills/` 来源于上游 Claude / SDK v1 模板，仅作设计原则参考，不作为 API 或安全细则的权威依据。

### 核心文档导航

- 开发路线、阶段目标与验收标准：[总体开发计划](docs/development/总体开发计划.md)
- 代码、接口、安全与测试细则：[开发规范](docs/development/开发规范.md)
- 工具实现状态与本机接口实测台账：[实现与验证记录](docs/development/实现与验证记录.md)
- 长期架构边界与技术选型：[0001：项目边界与 MCP 基础](docs/architecture/0001-项目边界与MCP基础.md)
- 整合版功能、源码位置与接口调查基线：[WebGAL 整合版功能与 MCP 接口映射](docs/reference/webgal/WebGAL整合版功能与MCP接口映射.md)

---

## 已有功能复用约束

本项目是 WebGAL 北风猫整合版的 MCP 适配层，不是对整合版功能的重新实现。

- 开发每项 MCP Tool 前，必须优先查阅 [WebGAL 整合版功能与 MCP 接口映射](docs/reference/webgal/WebGAL整合版功能与MCP接口映射.md)，确定对应的功能编号、已有数据入口、源码位置和实现边界。
- 优先复用文档中已定位的软件接口、源码模块、工程文件格式及编辑器能力，并进行必要的本机兼容性验证。
- 不得在未评估已有实现可复用性的情况下，重新编写对应业务逻辑。确需独立实现时，应说明已有入口不可用或不适用的具体原因。
- 对于简单文件读取等标准操作，允许直接使用成熟标准库，避免不必要的依赖和过度封装。
- 无需重复进行文档中已经完成的全量功能与接口调查；仅针对当前开发任务补充缺失信息，并将新增实测结果回填至相关文档。

---

## 技术栈与协议红线

- **SDK 版本红线**：必须使用锁定版本的 `@modelcontextprotocol/server`（SDK v2）与 `zod/v4`，禁止引入 v1 `@modelcontextprotocol/sdk`。
- **stdio 纯净性红线**：`stdout` 仅承载 MCP JSON-RPC 协议消息，严禁使用 `console.log` 或其他方式向 `stdout` 输出日志；所有启动与诊断日志必须写入 `stderr`。
- **可测试分层**：保持 `src/server.ts` 导出无副作用的 `createServer()`、`src/index.ts` 仅负责入口与传输启动。
- **范围边界**：未经明确决策，不得擅自引入远程 HTTP Server、数据库、MCP Apps 或 MCPB 打包流程。

---

## 本地安全、隔离与实测诚实原则

- **安装目录与密钥隔离**：严禁修改 WebGAL 整合版程序本体；本机路径、动态端口与 Bearer 令牌（如 `video-export-service.json`）一律运行时按需读取，严禁硬编码、提交到 Git，或在日志、异常、返回值、文档中暴露敏感信息。
- **按目录用途的本地显式授权**：所有本地访问均以本地显式配置为最大授权边界，按目录用途区分工程目录（`projectRoots`）、整合版安装目录（`installRoot`，仅限特定工具白名单只读）、共享素材库（`sharedAssetRoots`，默认只读）与导出目录（`exportRoots`，仅限导出工具受控写入）；无有效本地配置时一律拒绝访问，不得把客户端目录上下文或已弃用的 `roots/list` 当作授权来源。具体路径校验与本机 HTTP 安全细则严格遵循 [开发规范 第 3 节](docs/development/开发规范.md#3-本地安全与受控写入规范)。
- **隔离测试工程红线**：凡涉及创建、写入、删除、备份恢复或导出的本机实测，必须使用专门的隔离测试工程或隔离目录，不得在用户真实创作工程或整合版程序本体上直接试验。
- **如实区分三种“成功”**：不得将“文件已保存 / HTTP 返回 200 / 任务已入队”伪报为“画面渲染正确或视频导出完成”；无法实测视觉、音频或播放器交互的能力，必须在返回值与文档中如实标注 `未验证` 及原因，且不得计入已完成验收。

---

## 项目级 Skills 按需加载策略

`.agents/skills/` 下的三个技能来源于上游 `anthropics/claude-plugins-official`，面向 Claude 与 SDK v1。在本项目中必须**按阶段、按需加载**，不得机械照搬：

| Skill | 何时加载 | 使用边界与注意事项 |
|---|---|---|
| `build-mcp-server` | 设计 WebGAL 工具分组/Schema/描述，或引入 Resources、Prompts、Elicitation、长任务进度等协议能力时 | 跳过 Phase 1–2（本项目已定本地 `stdio` + SDK v2）；重点参考 `tool-design.md`、`resources-and-prompts.md`、`elicitation.md`、`server-capabilities.md`；API 写法以锁定 SDK v2 为准，且不得使用 MCP `2026-07-28` 已弃用的 `roots`/`sampling`/`logging` |
| `build-mcpb` | **两阶段**：① 编写本地文件/服务工具前，可参考 `references/local-security.md` 的威胁清单；② 仅当未来面向无 Node.js 环境用户打包分发 `.mcpb` 时，再完整加载该 Skill | **注意**：`local-security.md` 中“优先 `roots/list`”及“`path.resolve` 处理 symlink”的表述已过时/不完整，路径防穿越、目录授权与 HTTP 凭据规则一律以 [开发规范 第 3 节](docs/development/开发规范.md#3-本地安全与受控写入规范) 为准；当前不进行 `.mcpb` 打包 |
| `build-mcp-app` | **当前不加载**；仅当底层业务工具稳定、目标客户端明确支持 MCP Apps iframe 渲染，且存在强视觉交互需求（如立绘/特效选择器、Diff 审阅、导出进度面板）时加载 | 保持纯文本/JSON 降级可用，不阻塞纯 CLI 客户端 |

---

## 开发、验证与文档回填闭环

- **构建与测试**：涉及代码或约束文档修改时，交付前必须运行并确认 `npm run check:agent-docs`、`npm run typecheck` 与 `npm test` 通过（需要验证编译产物时运行 `npm run build`）。
- **细则遵循**：代码组织、Tool Schema、结构化输出（`outputSchema`/`structuredContent`）、Annotations、受控写入事务顺序、安全与测试分层均遵循 [开发规范](docs/development/开发规范.md)。
- **实测与状态回填**：每完成一项工具实现、重构或本机接口实测，必须同步更新 [实现与验证记录](docs/development/实现与验证记录.md)；如修正或补充了对整合版接口的认知，同步回填 [WebGAL 整合版功能与 MCP 接口映射](docs/reference/webgal/WebGAL整合版功能与MCP接口映射.md)。
- **约束文件同步**：任何对本文件的修改，必须同步更新同级目录下的 `AGENTS.md` 与 `GEMINI.md`。

---

## Git 提交与分支行为约束

- **权限边界**：只读命令（`git status`、`git diff`、`git log`）随时可用；未经用户明确指令，不得自主执行 `git commit` 或 `git push`。
- **禁止高风险操作**：除非用户明确授权，严禁执行 `git push --force`、`git reset --hard`、`git clean -fd`、`--no-verify`（跳过钩子）或改写已推送历史。
- **分支纪律**：`main` 始终保持可编译且测试通过；涉及代码功能、多文件重构或阶段 3 接口试验时，优先从 `main` 切出短期分支（`feat/*`、`fix/*`、`docs/*`、`refactor/*`、`spike/*`）验证通过后再合入并清理分支。
- **提交前核对**：仅暂存本次任务相关文件（避免无差别 `git add -A`）；提交前确认 `git status`、`git diff --check` 无异常，无本机真实路径/密钥/令牌泄露，且通过 `npm run check:agent-docs` 确认 `AGENTS.md` 与 `GEMINI.md` 同步；涉及代码改动时须先通过 `npm run typecheck` 与 `npm test`。
- **提交粒度与格式**：保持原子提交（一次提交聚焦单一逻辑目的），推荐使用 Conventional Commits 格式（如 `feat:`、`fix:`、`docs:`、`refactor:`、`test:`、`chore:`）。
