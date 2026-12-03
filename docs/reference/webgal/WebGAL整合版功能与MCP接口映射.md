# WebGAL 北风猫整合版功能与 MCP 接口映射

本文面向准备为本机 WebGAL 整合版开发 MCP Server 的实现者。功能清单以本机整合版安装目录 `<WEBGAL_INSTALL_ROOT>`（即 `WebGAL-Integrated`，实际路径运行时通过本地配置提供）为准；同时把《WebGAL同人文二创制作手册-Agent专用版（人工勿用！）》逐类配对。关键结论是：**剧本和工程文件是可公开理解的创作格式；Terre 与 WebVideo+ 的 HTTP/JS 入口是版本绑定的内部接口；手册中的创作判断与验收要求是 Agent 工作流，不能直接等同于软件 API。**

## 1. 版本、范围与证据等级

| 项目 | 本机证据 | 对 MCP 的含义 |
|---|---|---|
| 整合版 | `R2程序版本.json`：北风猫二改正式版 1.1，release `20261127`（对应作者 11-20 B 站发布版 [BV1ayypz2E25](https://www.bilibili.com/video/BV1ayypz2E25/)，11-27 为本机下载/打包日期；作者 11-28 发布的新版本 [BV1Ay1TzxEji](https://www.bilibili.com/video/BV1Ay1TzxEji/) 尚未测试） | 以下接口与实测结论均以此已测版本为准。 |
| 引擎 | `data/derivative-engines/MyGO_v3.2.1/webgal-engine.json`：WebGAL MyGO 3.2.1，WebGAL 4.6.4 | 创作与导出应识别项目实际引擎。 |
| 编辑器 | `public/index.html` 加载 WebGAL Terre 与二改 JS 包 | GUI 功能与原版 Terre 有交集，也有本地改动。 |
| 视频组件 | `webvideo-plus.json`、`video-export/product.json`：WebVideo+ 1.1.19，kernel 0.6.71 | 视频任务、批处理和素材共享由附加组件提供。 |
| 手册 | 指定 Markdown 首行修订日期：2026-11-13 | 比当前 11 月 27 日安装早；命令参数要以实际安装再校验。 |
| Git 来源 | 包内没有可用的 `.git` 工作树 | 用户提供的远端标签 `mygo3.2.1`、提交 `ed73e55` 可作为溯源线索；本包只能独立确认版本元数据，不能从本地 Git 历史证明精确提交。 |

本清单的“已发现”表示在本机文档、菜单代码、组件源文件或模板中找到了入口；**不表示已启动程序逐项实测**。特别是桌面/Android 导出、运行时画面、时间轴和 AI 调用，MCP 实现时仍需要隔离工程的端到端验证。打包目录之外的剪映、OBS、DSH、压缩包和第三方插件属于附赠制作工具，不列作整合版自身接口。

### 功能树

```text
整合版
├─ 项目管理与资源
│  ├─ 项目新建/打开/管理、衍生引擎、游戏配置、流程图
│  ├─ 场景/素材/模板/动画表的读写、共享素材
│  └─ 项目备份、版本和更新设置
├─ WebGAL 创作与运行
│  ├─ 剧本编辑：对白、旁白、字幕、背景、人物、音视频
│  ├─ 演出：变换、动画、运镜、手持、风场、灯光、滤镜、粒子
│  ├─ 互动：场景/标签/分支、变量、输入、鉴赏、Steam 等
│  └─ 玩家：手点、AUTO、快进、存读档、回看、界面设置
├─ WebVideo+ 制作辅助
│  ├─ 导航、选区、实际时间、检查标记、预制效果
│  ├─ ID/表情/滤镜/-next/离场批处理、备份恢复
│  └─ Anogo 导入、AI 小说骨架
├─ 实验时间轴
│  └─ 从剧本排布、片段编辑、预览、同步与生成演出剧本
└─ 导出
   ├─ 音乐时间轴、视频任务/资源扫描/续跑
   ├─ 整片、舞台、对话框、音轨、SRT
   └─ 游戏网页、桌面、Android 工程
```

## 2. 数据入口的优先级

以下五类按用户要求的顺序排列。这个顺序是**先调查、再选实现方式**的顺序，不表示每一项功能都存在五种入口。

### 2.1 公开 API：未发现稳定的外部服务 API

本包没有发现对第三方承诺稳定的 Terre/WebVideo+ HTTP API 或 MCP API。WebGAL 的**剧本命令、`config.txt` 和资源目录约定是公开创作格式**，但不是远程服务 API；它们归入第 2.4 节“文件操作”，可用官方[脚本命令目录](https://docs.openwebgal.com/script-reference/commands/)和[资源目录文档](https://docs.openwebgal.com/resources)理解语义。官方在线文档可能继续更新，具体字段仍以本机 4.6.4/二改运行时为准。

### 2.2 内部数据接口：优先用于可结构化读写的能力

**Terre 编辑器接口。** 当前 `public/index.html` 实际加载的编辑器打包入口为 `public/assets/webvideo-plus-a5e50669034d.js`（初版调查曾引用 `index-f95daee0.js`），其中包含下列前端调用的内部路由，尚未证明其独立客户端兼容性。此外，随包 `video-export/source/` 的 C# 源码未包含 `ProjectTransactions` 与 `AutomaticBackups` 类定义，提交与恢复的后端原子性不能仅从路由调用点推断，须经阶段 3 隔离实测确认。

| 领域 | 发现的路由族 | 典型数据 |
|---|---|---|
| 项目 | `/api/manageGame/gameList`、`createGame`、`createProgress?id=`、`derivativeEngines`、`rename`、`delete` | 游戏列表、创建进度、引擎、项目名称。 |
| 游戏配置/流程图 | `/api/manageGame/getGameConfig/…`、`setGameConfig`、`getFlowchart/…`、`setFlowchart/…` | `config.txt`、`flowchart.json`。 |
| 资源/场景 | `/api/assets/readAssets/…`、`createNewFile`、`createNewFolder`、`editTextFile`、`upload`、`rename`、`trash`、`delete`；`/api/manageGame/createNewScene`、`editScene`、`readGameAssets/…` | 目录项、场景 TXT 和媒体文件。 |
| 动画/模板 | `/api/manageGame/updateAnimationTable`；`/api/manageTemplate/templateList`、`createTemplate`、`importTemplate`、`updateTemplateConfig`、`applyTemplateToGame`、`outputTemplate` | 动画注册表和界面模板。 |
| 游戏发布 | `/api/manageGame/ejectGameAsWeb/…`、`ejectGameAsExe/…`、`ejectGameAsAndroid/…` | 导出任务或结果。 |

**WebVideo+ 本机服务。** `video-export/source/app/QueueService.cs` 创建 `http://127.0.0.1:<端口>` 服务，把动态地址和 Bearer 令牌写入 `public/assets/video-export-service.json`；除 `/health` 外需令牌，且检查 `Origin`。MCP 不应固定端口、硬编码令牌、在报告里暴露令牌，或把这些路由称为公开 API。服务未启动时，应降级到受控文件读取和 GUI，而不是伪造成功。

| 领域 | 内部路由 | 能力或关键边界 |
|---|---|---|
| 创建项目 | `/api/project-create`、`/api/project-create/{id}`；`/api/project-resources/source`、`create`、`engine-dialog` | 完整项目或空白/共享资源项目；创建可能异步。 |
| 项目文件提交 | `/api/authoring/read`、`/api/project/commit` | 读取制作元数据；按 `before` 文本校验后提交场景，并保存备份。 |
| 共享素材 | `/api/shared/libraries`、`list`、`resolve`、`add`、`relocate`、`remove`、`copy`、`upgrade-project`、`export`、`materialize` | 素材库、引用和交付时实体化；部分操作取决于模块是否启用。 |
| 批处理支持数据 | `/api/character-map`、`/api/filters`、`/api/filters/save`、`/api/preset-effects`、`/api/preset-effects/save`、`/api/anogo-actions` | 角色映射、滤镜库、预制效果库、Anogo 动作映射；批处理规划本身主要在前端 JS。 |
| 小说骨架 | `/api/ai/config`、`models`、`test`、`save`、`remove`、`novel/start`、`novel/status`、`novel/cancel` | 配置模型、提交/查询/取消生成；需用户自己的服务配置。 |
| 时间与音乐 | `/api/timing`、`/api/timing/{id}`、`/api/music/project`、`/api/music/duration` | 真实时长分析、项目音乐轨。 |
| 视频任务 | `/api/config`、`/api/settings`、`/api/jobs`、`/api/jobs/summary`、`/api/jobs/{id}/status`、`/api/jobs/{id}/{cancel|retry|continue|log|open|folder|delete}` | 配置、排队、状态、资源扫描问题及任务操作。`POST /api/jobs` 支持 `storyScope=full/fromScene/sceneOnly` 与 `exportKind=full/stage/dialog/audio/subtitles`。 |
| 字幕/媒体 | `/api/subtitles/open-editor`、`/api/dialog/subtitle`、`/api/media`、`/api/media/remove` | SRT 后处理、文件对话框、导出用音频。 |
| 备份、运行配置 | `/api/backups/status`、`watch`、`unwatch`、`restore-stories`、`/api/graphics`、`/api/update-preferences` | 自动备份、图形适配器、更新偏好。 |

其中 `/api/jobs` 的成功响应只是任务 ID；MCP 必须继续读状态直至 `completed`，再检查返回的实际输出路径。`encoding`、99% 或“已提交”都不是完成。静态场景链可分析；动态目标、变量或条件跳转可能阻止自动视频导出，不能把游戏引擎能运行的所有分支都视为可自动渲染。

### 2.3 源代码调用：复用逻辑，但不把前端对象当外部 API

| 本机实现点 | 可复用逻辑 | 调用边界 |
|---|---|---|
| `video-export/features/core/project-core.js` 中 `WebVideoProjectCore` | 规范化剧本、制作修改计划、检查提示、锚点与元数据。 | 浏览器全局对象；独立 MCP 需移植/封装并锁版本。 |
| `video-export/features/core/project-bridge.js` 中 `WebVideoProject` | 解析、读写、提交、备份、音乐配置、预览同步。 | 依赖 Terre API、当前标签和缓冲区；在独立进程直接调用会缺上下文。 |
| `video-export/timeline/timeline-core.js`、`timeline-host.js` | 剧本行模型、选择、导航与排布 UI；另有较大的效果样例库。 | 排布和预览依赖浏览器状态。 |
| `video-export/features/modules/*.js` | ID 补全、表情预位、滤镜、`-next`、自动离场、检查、Anogo、AI 草稿等规划。 | 多数模块先生成计划，再经 `WebVideoProject.commit` 写入；MCP 应沿用“预览差异→提交”语义。 |
| `video-export/source/app/*.cs` | 导出队列、素材扫描、共享素材、项目资源、音乐、字幕、图层、备份。 | 这是打包组件源码；C# 方法不自动成为外部可调用 API。优先走已存在的本机服务。 |
| `EditorPreviewClient.sendSyncScene` | 把指定场景与语句同步给编辑器预览。 | 必须有已连接的 Terre 预览；截图和连续画面仍要通过运行中的 UI/播放器获取。 |

### 2.4 文件操作：最稳定的工程数据层

| 文件/目录 | 含义 | 安全读写方式 |
|---|---|---|
| `data/games/<项目>/webgal-engine.json`、`index.html` | 项目使用的引擎和运行时入口。 | 先读，避免对 MyGO 项目按普通 WebGAL 处理。 |
| `game/config.txt` | 名称、画布、标题素材、语言、鉴赏、流程图、界面等设置。 | 按脚本行语义解析；保存前保留原格式与注释。 |
| `game/scene/**/*.txt` | 正式剧本。 | UTF-8；解析、检查资源、原文哈希与 GUI 缓冲区，再原子写入。`start.txt` 通常为入口，但应核实际项目。 |
| `game/background/`、`figure/`、`bgm/`、`vocal/`、`video/`、`tex/` | 背景/CG、静态与 Live2D/Spine 人物、音乐、语音/音效、视频、纹理。 | 检查大小写、相对路径和模型内部依赖；不能只看顶层模型 JSON 是否存在。 |
| `game/animation/animationTable.json` 与动画 JSON | 命名动画与实际关键帧。 | 同时校验引用、目标和导出依赖。 |
| `game/template/`、`userStyleSheet.css`、`game/flowchart.json` | 界面模板、样式、流程图。 | 内容修改与编辑器生成结果交叉核对。 |
| `video-project.json`、`.webvideo-plus/authoring.json`、`.webvideo-plus/backups/*.json` | WebVideo+ 音乐排布、制作标记、备份。 | 使用本版结构和哈希/版本条件；已有编辑器打开时优先经其提交桥。 |
| `WebVideoData/`、`WebVideoWork/`、`成片/` | 服务设置/任务状态、工作缓存、成片。 | 状态/产物可读；不要直接改运行中任务或从同名旧文件推断本次输出。 |

软件目录中另有官方 WebGAL、MyGO、Electron 和 Android 模板。MyGO 模板包含“新”“旧”两代模型目录；盘点本机该模板时，`figure` 约 45,522 个**文件**、`background` 约 1,358 个**文件**，并非相同数量的独立角色或场景。已有项目可能选择共享资源，MCP 应从项目自身引用解析实际素材来源，不能仅根据模板存在就认为项目可用。

### 2.5 GUI 自动化：用于视觉与交互结果，以及未暴露的编辑器动作

GUI 是最终回退层，也是**视觉、声音、手动/AUTO 控制验收的必要层**。可通过 Terre 的代码/图形编辑器、资源浏览器、效果/灯光/运镜编辑器、实验时间轴、Video+ 工具面板和实际播放器操作。需注意同一场景可能有磁盘文件、未保存标签、预览缓存三种状态。GUI 自动化要识别当前项目和编辑标签，不能只凭固定坐标点击或“按钮已按下”认定保存、导出完成。

### 2.6 关键请求的数据形状

以下仅列出本机前端桥和服务源码可直接确认的字段，不构成跨版本请求规范。`/api/assets/editTextFile` 属 Terre 同源路由；其余示例由 WebVideo+ 的本机服务处理。

```json
{"path":"games/<项目>/game/scene/start.txt","textFile":"<完整场景TXT>"}
```

```json
{"nativePath":"games/<项目>/game/scene/start.txt","before":"<预期原文>","text":"<新全文>","label":"修改说明"}
```

前者是 Terre 的文本保存请求体；后者是 `POST /api/project/commit` 的请求体。后者依赖 `before` 与当前文件相符，适合防止旧 Agent 覆盖作者刚保存的修改。`WebVideoProject.commit` 在调用它前还会冲刷编辑缓冲区、生成备份并再次比对磁盘；独立 MCP 不能省掉这几步。

```json
{"project":"<项目名>","scene":"start.txt","storyScope":"sceneOnly","exportKind":"full","settings":{"engine":"mygo"},"requestId":"<UUID>"}
```

这是 `POST /api/jobs` 的**字段示意，不是可直接提交的完整设置**。实际 `settings` 由本机 `/api/config` 返回并经服务校验；`requestId` 用于同一请求的去重，重复 ID 若请求内容不同会报错。提交后查询 `GET /api/jobs/{id}/status`，再检查 `result/output` 指向的实际产物。不能把该示意复制为生产请求。

## 3. 功能到数据入口及手册内容的逐项映射

下表的接口简写：**P**＝公开 API，**I-T**＝Terre 内部 HTTP，**I-V**＝WebVideo+ 内部 HTTP，**S**＝包内源码逻辑，**F**＝文件，**G**＝GUI。每格按实际可获得的优先级排列；`P` 在本包均未确认，故不重复写 `P:无`。手册列中的 **C** 是它要求 Agent 可直接调用/编辑的能力；**W** 是 Agent 决策、顺序或验收流程；“未覆盖”表示手册没有可操作的专门说明。

### 3.1 项目、资源与编辑器

| ID | 功能 | 可用入口，依优先级 | 手册配对 |
|---|---|---|---|
| A01 | 列出、创建、打开项目；选择 MyGO/官方引擎 | I-T `gameList/createGame/derivativeEngines`；I-V `project-create`、`project-resources/create`；F `data/games` 与引擎描述；G 项目页 | C：第 0–1 节定位、新建试验工程。W：确认真正运行入口与版本。 |
| A02 | 项目重命名、删除、目录定位 | I-T `rename/delete/openGameDict`；I-V `project-delete`；F 项目目录；G 项目管理 | W：第 1 节要求避免覆盖现有工程；删除与重命名细节未覆盖。 |
| A03 | 完整项目、空白项目、共享引擎素材项目 | I-V `project-resources/source/create`；S `ProjectResources.cs`；F `.webvideo-engine.json`、模板；G 新建对话框 | C：第 1 节在无作品时新建。W：确认素材是否实际属于项目；空白/共享选项仅间接涉及。 |
| A04 | 游戏配置：名称、标题图/BGM/Logo、画布、语言、玩家选项等 | I-T `getGameConfig/setGameConfig`；F `game/config.txt`；G 游戏配置 | C：第 0–1 节读取画布与定位；第 4 节字幕样式。其余配置多数未覆盖。 |
| A05 | 资源浏览、创建、上传、重命名、删除、预览 | I-T `/api/assets/*`、`readGameAssets`；F `game/*`；G 资源树 | C：第 1、3、8.1 节检查/导入素材。W：保护作者素材与依赖。资源管理 GUI 的全部操作未逐项讲。 |
| A06 | MyGO 新旧立绘、Live2D 模型动作/表情 | I-T 资源接口；S 模型解析和角色映射；F `figure/新`、`figure/旧` 与模型引用；G 立绘选择器/预览 | C：第 3 节及附录三。W：逐套模型核真实键、服装、身份、方向与依赖。 |
| A07 | 共享素材库：添加、引用、复制、移动、导出实体化 | I-V `/api/shared/*`；S `SharedAssets*.cs`、`shared-assets.js`；F `__shared/…` 引用；G 共享素材选择器 | C：第 1 节需解析资源；第 8.3 节交付完整依赖。共享库管理流程基本未覆盖。 |
| A08 | 场景文件新建、打开、改名、删除 | I-T `createNewScene/editScene`、`/api/assets/*`；S `WebVideoProject.createScene`；F `game/scene/**/*.txt`；G 场景列表 | C：第 1 节制作试播场景、第 2 节拆场。W：从正式入口核对转场与回接。 |
| A09 | 代码编辑器、图形语句卡片、参数回读与保存 | I-T `/api/assets/editTextFile`；S `WebVideoProject.parse/writer/commit`；F 场景 TXT；G 编辑器 | C：全手册依赖。W：第 0、1、9.3 节要求磁盘/缓冲区/预览一致、保存重开能继续手改。 |
| A10 | 流程图的启用、编辑和玩家节点 | I-T `getFlowchart/setFlowchart`；F `flowchart.json`、`config.txt`；G 流程图编辑器 | 未覆盖；手册只讨论线性场景入口与调用。 |
| A11 | 界面模板、自定义样式、主题 | I-T `/api/manageTemplate/*`；F `game/template/`、`userStyleSheet.css`、`config.txt`；G 模板和主题面板 | C：第 4 节电影字幕/界面；其余模板管理和 CSS 定制未覆盖。 |
| A12 | 角色映射、动作映射、滤镜/效果预设库 | I-V `/api/character-map`、`anogo-actions`、`filters`、`preset-effects`；S 对应模块；F 配置 JSON；G 设置面板 | C：第 3 节角色 ID 和真实动作、第 5–6 节预设使用。库的 CRUD 未系统覆盖。 |

### 3.2 剧本、演出与玩家运行

| ID | 功能 | 可用入口，依优先级 | 手册配对 |
|---|---|---|---|
| B01 | 对白、旁白、说者名、逐句字号/颜色、口型或立绘绑定 | S 解析器/写回器；F `scene/*.txt` 中普通正文行及参数；G 对话卡与播放器 | C：第 4 节。W：第 2、4、9 节逐字保留、语义分页、说者与镜头一致。 |
| B02 | 背景、CG、人物入退场、换装、位置、层级、动作/表情 | S 运行时/编辑器实现；F `changeBg`、`changeFigure`、资源；G 图形卡和预览 | C：第 3、5.1、5.4 节。W：空间、服装、视线、接触、状态清理。 |
| B03 | 背景音乐、角色语音、效果音，含音量/淡入/循环 | F `bgm`、对白语音参数、`playEffect` 和音频文件；G 音频资源/播放器 | C：第 8.2 节。W：找可用模型、译配、试听、起止与混音核验。 |
| B04 | 游戏内视频播放 | F `playVideo` 与 `game/video`；G 语句菜单/预览 | 未覆盖。手册说的“导出 MP4”是另一功能。 |
| B05 | 语句执行节奏、等待、跨句演出、文本框显隐 | F `-next`、`-keep`、`-continue`、`wait`、`setTextbox`；G 卡片与播放器 | C：第 4.1–4.2、5.2 节。W：不能用定时语句抢走手动停页权。 |
| B06 | 单段、多段、命名与复杂动画；进退场过渡 | F `setTransform`、`setTempAnimation`、`setAnimation`、`setComplexAnimation`、`setTransition`、`animationTable.json`；G 动画/效果编辑器 | C：第 5.3–5.4 节。W：区分人物运动、摄影和外观轨；连续看起中落及叠轨。 |
| B07 | 便捷运镜、摄像机作用范围与多点轨迹 | S 二改编辑器/运行时；F 二改 `setCamera`；G 便捷运镜面板 | C：第 5.0、5.2 节。W：先定人物世界站位与叙事焦点，再调目标、坐标和防露边。 |
| B08 | 手持/晃动镜头和风场动效 | S 本地扩展；F 二改 `setHandheld`、`setWind`；G 添加语句/预览 | C：第 5.5、8 节部分；W：连续、低幅、按剧情标定。具体 1.1 控件/风场参数未系统覆盖。 |
| B09 | 灯组、面光、动态灯、体积光、目标受光 | S 本地灯光实现；F 二改 `setLighting`；G 灯光编辑器 | C：第 6 节。W：光源方向、人物与背景同空间、前后镜连续、固定帧对照。 |
| B10 | 滤镜、变换中的明暗/颜色/模糊/泛光 | S 滤镜面板；F `changeBg/changeFigure` 的 `-transform`、`setTransform`；G 效果编辑器 | C：第 5.4、6 节。W：查最后写入者、人物与背景统一色调。手册指出参考安装的 `setFilter` 解析后不生效，不能仅据命令名暴露“成功调色”。 |
| B11 | Pixi 雨、雪、樱花、自定义效果及二改 26 种预制粒子 | I-V 预制效果库；F `pixiPerform/pixiInit`、相关纹理/效果；G 效果选择器 | C：第 6 节雨雪与清理。W：特效服务剧情、离场检查残留。26 种预制效果未逐项覆盖。 |
| B12 | 电影模式、普通文字框、8 套新增电影字幕模板 | F `filmMode`、`setTextbox`、`config.txt`/模板；G 游戏配置/预览 | C：第 4.1 节。W：区别视觉界面、手点和 AUTO；实际测字号、换行。 |
| B13 | 主线换场、可返回子场景 | F `changeScene`、`callScene`、`return`；G 场景语句卡 | C：第 2.1、5.4 节。W：跨场人物、灯、相机状态及回接首句验证。 |
| B14 | 选择分支、条件选择、标签与跳转 | F `choose`、`label`、`jumpLabel`、条件参数；G 游戏工具/播放器 | 未系统覆盖。手册的同人文主稿默认按线性叙事制作。 |
| B15 | 变量、全局变量、用户输入、显示变量 | F `setVar`、`getUserInput`、`showVars`、`config.txt`；G 游戏工具/运行时 | 未覆盖。 |
| B16 | 单行提示、全屏文字、头像、样式、鉴赏解锁、结束与 Steam 调用 | F `intro`、`miniAvatar`、`applyStyle`、`unlockCg`、`unlockBgm`、`end`、`callSteam`；G 游戏工具 | 基本未覆盖；手册偶尔谈字幕样式，但不教这些游戏控制功能。 |
| B17 | 玩家手点、AUTO、快进、存读档、历史、鉴赏和选项 | 运行时状态/玩家数据；G 实际播放器 | C：第 4.1–4.2 节手点与 AUTO。W：第 9.4 节开、关、中途取消的实测；其余玩家功能基本未覆盖。 |

### 3.3 WebVideo+、时间轴与导出

| ID | 功能 | 可用入口，依优先级 | 手册配对 |
|---|---|---|---|
| C01 | 剧情导航、定位当前句、选择区间/多选 | S `timeline/navigator.js`、`selector.js`、`WebVideoPlus`；G 时间线/导航 | C：第 0–1、9 节定位待查语句。W：用原句和上下文作为锚，不依赖漂移行号。 |
| C02 | 一键 ID 补全、预位表情、自动离场 | S `idTools.js`、`expressionPrep.js`、`autoExit.js`；F 计划后写场景；G 批量操作面板 | C：手册第 3、4、9 节要正确 ID、动作与离场。W：先核角色身份和状态。未教这三个批处理面板的操作。 |
| C03 | 批量加 `-next`、批量滤镜、修改已有滤镜 | I-V 滤镜库；S `batchNext.js`、`filter.js`、`filterEdit.js`；F 场景 TXT；G 批量面板 | C：手册涉及相同脚本效果。W：第 4 节明确不能把普通正文批量设为自动跳页。批处理工具本身未详述。 |
| C04 | 预制效果库与用户自定义效果 | I-V `/api/preset-effects`；S `presetEffects.js`、`timeline-core.js`；F 插入后的场景指令；G 预制选择器 | C：第 5–6 节少量效果。效果库分类、追加和管理未完整覆盖。 |
| C05 | 检查提示、制作状态标记、待核对/待配音/已完成 | S `checks.js`、`WebVideoProjectCore.inspect`；F `.webvideo-plus/authoring.json`；G 检查与标记 | W：第 9 节提出更严格的验收，但不是此面板的全部自动检查项。 |
| C06 | 剧本自动备份、浏览与恢复 | I-V `/api/backups/*`；S `backups.js`；F `.webvideo-plus/backups/*.json`；G 备份面板 | C：第 1、9 节留回退点；W：保护作者最新手改稿。回滚操作只在交付基线与目标确认后执行。 |
| C07 | Anogo JSON/YAML 故事导入与动作/表情映射 | I-V `/api/anogo-actions`；S `textImport.js`；F 输入 JSON/YAML、输出场景 TXT；G 导入面板 | 未覆盖；手册是 Agent 自行读原文并制作。 |
| C08 | AI 小说转基础剧本骨架、模型配置/测试 | I-V `/api/ai/*`；S `generativeAI.js`；F 追加的剧本；G AI 面板 | 目标相邻但实现未覆盖。手册要求更完整的导演制作与复检；内置功能只给对白/旁白/说者和基础舞台骨架。 |
| C09 | 显示实际时间、重新计算时长 | I-V `/api/timing`；S `videoWorkflow.js`；F `authoring.json` 中 timing 缓存；G 时间显示 | C：第 1 节可用时间定位；第 8.3 节导出时长。W：剧本变动后要验证时钟仍对应当前版本。 |
| C10 | 实验性时间轴：从剧本排布、拖片段、改参数、预览、同步、生成演出剧本 | S `timeline/*` 与本地时间轴扩展；F 排布元数据/生成剧本；G 时间轴面板 | C：第 1 节只把它当可选预览工具。完整编排与同步工作流未覆盖；手册强调普通 TXT 是正式可手点主稿。 |
| C11 | 导出音乐时间轴：轨道、起点、时长、音量、淡入淡出、循环 | I-V `/api/music/project`、`duration`；S `musicTimeline.js`；F `video-project.json` 与音频；G 音乐面板 | C：第 8.2–8.3 节音频/导出核验。手册不指导该面板的完整轨道编辑。 |
| C12 | 视频参数、范围、资源扫描、任务入队与状态 | I-V `/api/config`、`/api/jobs`、`/api/jobs/{id}/status`；S `QueueService.cs`、`Planner.cs`；F 任务快照/输出；G 导出面板 | C：第 8.3、10 节。W：先短段，后全片；等 `completed`，按返回路径验证。 |
| C13 | 全片、舞台、对话框、仅音轨、SRT；透明 MOV/WebM | I-V `POST /api/jobs` 的 `exportKind`；S `LayerExport.cs`、`DialogueSubtitles.cs`；F 实际文件；G 各导出按钮 | C：第 8.3 节主要讨论 MP4 与字幕/音轨检查。多种分层/透明参数未逐项覆盖。 |
| C14 | 导出任务取消、重试、继续、日志、缓存与历史 | I-V `/api/jobs/{id}/…`、`/api/jobs/clear-history`、`/api/log`；F 工作/日志目录；G 任务列表 | W：第 8.3、9.7 节要求明确任务状态和失败原因；具体任务管理 UI 未完整覆盖。 |
| C15 | 游戏网页/桌面可执行文件/Android 工程导出 | I-T `ejectGameAsWeb/Exe/Android`；S Terre 打包代码；F `Exported_Games`、模板；G 项目导出菜单 | W：第 8.3、10 节讲跨机器复现依赖；三种发布流程未覆盖。 |
| C16 | 检查更新、图形适配器、缓存位置及服务日志 | I-V `update-preferences`、`graphics`、`cache-directory`、`log`；F 设置与日志；G 设置面板 | 未覆盖；发布包警告明确不要自行更新 WebGAL 引擎或安装插件。 |

### 3.4 按手册章节反查功能

| 手册位置 | 可调用能力配对 | Agent 工作流配对 |
|---|---|---|
| 执行总则、§0–1 | A01、A03–A09、C01、C06、C09–C10 | 找实际入口，分清磁盘/未保存标签/预览，先试难段并保护作者手改。 |
| §2 | A08、B01、B02、B13 | 全篇改编、场次与情绪节拍、知情差和相邻页因果。 |
| §3、附录三 | A06、A12、B02 | 选新旧模型、身份与服装，按模型真实键验证动作/表情/朝向。 |
| §4、附录一、二 | B01、B05、B12、B17 | 语义分页、原文回读、正确说者、电影字幕、手点/AUTO 停页。 |
| §5 | B02、B05–B08、B10、B13 | 摄影与人物移动分层，建立空间关系，防露边、轨道争写和突然跳位。 |
| §6 | B09–B11 | 同一空间的面光/体积光/滤镜/天气，固定帧比较和连续性验收。 |
| §7、附录四–六 | B02、B06–B11 | 历史短片的空间、接触、动作、美学返工案例；这些是案例证据，不是固定参数库。 |
| §8 | A05–A07、B03、B06、C11–C15 | 生图与合成、配音/效果音、可编辑性、导出与跨机器复现。 |
| §9 | A09、C01、C05–C06、B17、C12–C14 | 文件检查、实际截图/听审、GUI 手改、手点/AUTO/取消和有效返工。 |
| §10 | A08–A09、C12–C15 | 交付正式可编辑工程与必要素材；若有视频，核本次真实输出和未验证范围。 |

## 4. 公开脚本指令索引

这是**功能索引，不是“所有指令都有独立 HTTP endpoint”**。编辑器语句菜单和官方 WebGAL 命令目录的交集构成基础层；`setCamera`、`setLighting`、`setHandheld`、`setWind` 等为此二改相关入口。各命令的具体参数必须经本机 parser、图形面板写回和运行时验证。

| 类别 | 指令/参数 | 对应上表 |
|---|---|---|
| 文字与界面 | 普通对白/旁白、`intro`、`miniAvatar`、`setTextbox`、`filmMode`、`applyStyle`、`-next`、`-keep`、`-continue`、`-notend`、`wait` | B01、B05、B12、B16 |
| 画面素材 | `changeBg`、`changeFigure`、`changeFigureDiff`、`playVideo` | B02、B04 |
| 音频 | `bgm`、对白语音参数、`playEffect` | B03 |
| 运动/外观 | `setTransform`、`setTempAnimation`、`setAnimation`、`setComplexAnimation`、`setTransition` | B06、B10 |
| 摄影/灯/环境 | `setCamera`、`setLighting`、`setHandheld`、`setWind`、`pixiPerform`、`pixiInit` | B07–B11 |
| 剧情控制 | `changeScene`、`callScene`、`return`、`choose`、`label`、`jumpLabel`、`end` | B13–B16 |
| 变量与平台 | `setVar`、`getUserInput`、`showVars`、`unlockCg`、`unlockBgm`、`callSteam` | B15–B16 |

本地语句菜单中还提供“单行提示”（利用选择条呈现定时提示）和“Video+预制效果”（插入若干普通 WebGAL 效果语句）。这两项是编辑器操作入口，不能仅按它们的中文按钮名假设有专门运行时命令。

### 阶段 4.1 解析器与运行时命令核对

- 在随包 MyGO 3.2.1 与官方 WebGAL 4.6.4 的命令实现中，`setFilter` 可作为命令解析，但处理器为空操作；不能将语法通过视为滤镜生效。
- `setCamera`、`setLighting`、`setHandheld`、`setWind`、`setTimelineMode` 属于 MyGO 3.2.1 北风猫二改运行时扩展，随包官方 WebGAL 4.6.4 不具备这些处理器。旧索引中的 `changeFigureDiff` 不在本版运行时命令表中，带冒号使用时会按原生回退规则解析为对白。上表保留其调查索引，仅供定位旧语句与兼容性警告。
- `SceneParser` 先处理二改 `setCamera`/`setHandheld`/`setWind`/`setLighting` 多行 JSON 正文，再处理以 ASCII 空格起始的 `|`/`-` 续行和行尾反斜杠续行；JSON 配平须处理字符串转义，句段保留原始物理行跨度。一般语句按未转义分号区分行内注释，未知命令前缀回退为 `say`。阶段 4.1 的纯内存解析按此已定位行为实现，其本身不验证播放器画面与音频（实机播放取证已于阶段 6 由 `verify_scene_playback` / `sync_editor_preview` 承接）。

### 阶段 3 本机 HTTP 服务与 `gamesRoot` 绑定实测补充（2026-11-30）

- **服务发现与进程身份核验**：`WebGAL.Video.exe service`（kernel `0.6.71`）启动后在 `<terreDir>/public/assets/video-export-service.json` 写入 `baseUrl`（仅 `http://127.0.0.1:<动态端口>`，`[::1]` 返回 `ECONNREFUSED`）、48 位小写 hex `token`、`pid`、32 位小写 hex `serviceId` 与 `version`，同时在 `<stateDir>/service-state.json` 写入同 `serviceId`/`pid`/`port`；优雅停机（`POST /api/shutdown`）后两者均自动删除。`GET /health` 免鉴权返回 `ok`/`app: "webgal-video-exporter"`/`version`/`pid`/`serviceId`，客户端调用前须核对 `serviceId` 与 `pid` 一致以防陈旧文件或端口复用。
- **鉴权与 `Origin` 规则**：`/api/*` 路由均校验精确 `Authorization: Bearer <token>`（缺/错返回 `401`）。`Origin` 缺省时服务端原生放行（`200`）；携带白名单 `Origin`（默认 `http://localhost:3003`、`http://127.0.0.1:3003`）时返回 CORS 头；携带非白名单 `Origin` 时连同 `/health` 与 `OPTIONS` 一并拒绝（`403`）。`GET /api/config` 与 `GET /api/character-map` 返回体包含宿主机目录字段（`outputDir`/`workDir`/`folder`），MCP 封装层不得原样透出。
- **`gamesRoot` 分叉风险与物理绑定约束**：`/health` 与 `GET /api/config` 均不返回 `gamesRoot`；`QueueService` 仅在 `config.gamesRoot === ~/.webgal_terre/games` 时自动纠正为 `TerreUserData.GamesRoot(terreDir)`。实测证实当 `config.gamesRoot` 与 `terreDir/data/games` 不一致时（如未启 `portable: true` 的旧打包配置），`LocateScene`（`/api/config`、`/api/jobs`、`/api/timing`）与 `gamesRoot`（`POST /api/authoring/read` 入参 `{ project, path: ".webvideo-plus/authoring.json" }`、备份、提交、创建）会指向不同物理目录。MCP 侧在执行任何有副作用服务操作前，必须通过 `service-state.json` 匹配 `serviceId` 读取 `runtime-session.json`，验证 `realpath(effectiveGamesRoot) === realpath(TerreUserData.GamesRoot(terreDir))` 且等于 `realpath(dirname(projectDir))`，否则拒绝服务调用。
- **`/api/project/commit`、`/api/backups/*` 与在线缓冲区边界实测结论**：
  - `POST /api/project/commit`（`{ nativePath, before, text, label }`）对已有 `game/scene/*.txt` 与 `game/config.txt` 执行比对提交并自动在 `.webvideo-plus/backups/` 落盘单文件备份 JSON（`{ schemaVersion, id, kind, label, path, createdAt, existed, before, after }`），陈旧 `before`、不存在文件与路径穿越均返回 `400` 且磁盘不变；需注意其读盘去 BOM、写盘亦使用无 BOM UTF-8（保留 CRLF），且相同正文 no-op 仍会生成冗余备份。
  - `POST /api/backups/watch` / `unwatch` 必须携带 `{ project, watchId, expiresAt }`，触发即时生成 `automatic-open.json`（`kind: "storySet"`）；`POST /api/backups/restore-stories` 校验 `expectedCreatedAt`（陈旧返回 `400`），成功时恢复备份内场景、保留备份后新增的 `.txt` 并自动写回一份 `recoveryBackup` 安全快照。
  - `flushEditor` 与 `replaceBuffer` 仅存于浏览器内存态，且 `POST /api/backups/status` 仅核对调用方自身 `watchId`（无法探测其他已打开标签页）。因此阶段 5 首版确立为**离线受控写入**（检测到服务运行时默认拒绝覆写），采用本地原子写（完整保留原 BOM 与换行符）+ 兼容 WebVideo+ 的 `.webvideo-plus/backups/*.json` 格式。经核查 `project-bridge.js:107-108`（`listBackups`）与 `backup-panel.js:5-6`，WebVideo+ 备份面板仅扫描顶层 `.webvideo-plus/backups/*.json`（`!item.isDir`，不读取 `authoring.json.backups`），且将顶层 `game/config.txt` 备份判为“备份目标不属于当前项目”；因此 MCP 阶段 5.1 将 `config` 备份分层写入 `.webvideo-plus/backups/config/<uuid>.json`，MCP 侧同时读取顶层与 `config/` 两层，保证 WebVideo+ 面板 0 报错。
  - **阶段 5 L4 Terre GUI 实机补充（2026-12-01）**：实测确认 Terre 代码编辑器在浏览器中为自动落盘保存（浏览器内按 `Ctrl+S` 会触发“网页另存为”而非编辑器保存）；MCP 写入的场景备份、安全快照与分层 `config/` 备份在 WebVideo+ 备份面板均 0 报错；但若工程目录曾以另一目录名被 Terre 打开过，WebVideo+ 生成的原生定时备份（如 `automatic-ten-minute.json`）会保留旧目录名并在改名后于面板提示“备份目标不属于当前项目”（重开仅覆写 `automatic-open.json`）；此外初开面板偶发短暂 `Failed to fetch`，点击刷新列表后恢复。
- **`/api/project-create`、`/api/project-resources/create` 与 `/api/timing` 实测结论**：
  - `POST /api/project-create` 异步返回 `{ id }`，轮询 `GET /api/project-create/{id}` 直至 `state: "completed"`，落盘至 `<gamesRoot>/<gameDir>` 并更新 `Game_name`，清理 `.webvideo-create` 暂存；重名/缺失引擎/保留名/路径穿越均返回 `400`。`POST /api/project-resources/create`（需启用 `sharedAssets`）支持 `webVideoResources.skipAssets: true` 同步轻量创建（约 `139 ms`）并初始化 `start.txt` 为 `:;\n`。
  - **阶段 5.2 定向核实补充（2026-12-01）**：实测统计 `assets/templates/WebGAL_Template` 全量 67 文件 / 64.86 MB；`data/derivative-engines/MyGO_v3.2.1` 运行壳+动画+模板约 103 文件 / 226.29 MB，而 `game/background`（1,358 文件 / 1.11 GB）+ `game/figure`（45,522 文件 / 3.46 GB）合计 46,880 文件 / ~4.58 GB。核查 `ProjectResources.cs` 与 `public/assets/webvideo-plus-a5e50669034d.js` 确认：Terre 创建对话框默认 `ignoreTemplate: true`（保留引擎自带 `game/template/`）；`ProjectResources.cs:65` 对官方模板空白创建省略壳复制会导致缺少 `webgal-engine.json`/`index.html`，`ProjectResources.cs:81` 在 `skipAssets: true` 时同步清空 `Title_img`/`Title_bgm`/`Game_Logo`，而 `mountEngine`/`shareEngineAssets` 会写安装目录注册表；Terre 资源树向 `game/animation/` 上传后会额外调用 `POST /api/manageGame/updateAnimationTable` 刷新 `animationTable.json`。据此 MCP 阶段 5.2 的 `create_project` 与 `upload_asset` 采用离线受控实现（保留运行壳、默认 `skipAssets: true`、2,000 文件 / 512 MiB 同步门禁、不静默修改 `animationTable.json` 或安装目录）。
  - `POST /api/timing` 支持 `requestId` 幂等去重（异体冲突 `400`），通过自带 WebView2 独立运行多场景耗时分析（约 `9 s`），副作用仅写 `stateDir/jobs/<id>/` 并自动清理 `workDir`，不修改剧本也不自动写 `authoring.json`；`GET /api/timing/{id}` 输出的 `storyTimeline.scenes[]` 与阶段 4.2 `read_cached_timing` 实机交叉验证完全一致（`fresh_match`）。

### 阶段 6.1 预览同步通道与双引擎实机运行时实测补充（2026-12-01）

- **Terre 嵌入预览同步通道（`webgal-editor-preview-sync.v1`）**：
  - 编辑器预览与播放器通过回环 WebSocket `/api/webgalsync`（子协议 `webgal-editor-preview-sync.v1`）通信，封包分为 `request` / `response` / `error` / `event` 四类，播放器就绪时先发 `session.register-preview` 与 `preview.ready.updated`（`{ ready: true }`）。
  - **异步落定与 `stopBeforeTarget` 停点**：官方 4.6.4 与 MyGO 3.2.1 的 `preview.command.sync-scene` 处理器均立即返回 `{}`，随后异步读取场景并推进，完成后发出 `stage.snapshot.updated`（超时发 `preview.event.fast-preview-timeout`）；调用方必须等待对应 `stage.snapshot.updated` 而不能把 `{}` 响应当作已到位。MyGO 3.2.1 独有的 `stopBeforeTarget: true` 在源码中计算停点为 `Math.max(0, sentenceId - 1)`（停在目标句执行前）。
  - **工程一致性边界**：Terre 的 `runtime-session.json` + `/assets/video-export-instance.json` 可核验服务端 `gamesRoot` 与进程实例一致，但 WebSocket 协议本身无法确认浏览器预览窗口当前打开的是哪个工程，因此 `sync_editor_preview` 须保持 `targetWindowProjectVerified: false` 并显式提示 `QA-39`。
- **真实引擎 `stageState` 与 PIXI / 扩展运行时探针**：
  - `stage.snapshot.updated` 携带的真实 `stageState` 中：`bgName` 与 `freeFigure[].name` 含 `./game/<category>/` 前缀；`freeFigure[].basePosition` 为位置字符串（如 `"center"`）；背景音位于 `bgm.src`、语音位于 `playVocal`；电影模式 `enableFilm` 为字符串（关闭为空串、开启如 `"enable"`）；Live2D 动作与表情为单数字段 `live2dMotion`、`live2dExpression`。
  - 真实运行时 `window.WebGALCamera.status()` 与 `window.HermesLighting.status()` 均为**函数**而非纯对象；`PIXIapp.stageAnimations` 为 `{ key, targetKey, animationObject }[]` 数组，`PIXIapp.lockTransformTarget` 为 `string[]` 目标名数组；MyGO Live2D 实例挂载于 `figureObject.pixiContainer.children`（含 `internalModel.motionManager` / `expressionManager` 与对象型 `__bftSelectionError: { kind, value, message }`）。
- **隔离无头浏览器实机渲染与首屏边界**：
  - 官方 4.6.4 与 MyGO 3.2.1 在全新浏览器上下文且 `config.txt` 未设 `Default_Language` 时，会因 `localStorage.getItem("lang")` 为空而渲染全屏 `_langSelect_` 语言选择遮罩；隔离上下文启动前预置 `localStorage['lang'] = '0'`（对应 `zhCn`）可无侵入避免遮罩阻断操作。
  - `.html-body__title-enter` 落地页点击后经 `hideDelay = 2000ms` 才 `display: none`；启用 `game/template/UI/Title/title.scss` 的工程会将 `Title_button*` 替换为 Emotion 哈希类名（`css-*`），双引擎通用的稳定结构选择器为 `.title__enter-game-target + div > div > div`。
  - 官方 `WebGAL_Template/index.html` 启动时默认探测可选未打包的 `lib/live2d.min.js` 与 `lib/live2dcubismcore.min.js`（产生 2 条可选 404）；MyGO Live2D 模型合法引用 `game/figure/` 下的 `.compat/` 与 `.mtn_exp/` 目录；`R2程序版本.json` 记录 `QA-05` 为“恢复口型旧行为，接受预览嘴型问题，不再修复”，`QA-39` 为“后文动作可能残留在前文预览”。
- **阶段 6.2 交互控制、音频元素、随包 `ffprobe` 与关键帧时间轴实测补充（2026-12-01）**：
  - **AUTO 控制与 `filmMode` 边界**：双引擎底部控制栏均挂载固定 ID `#Button_ControlPanel_auto`（由 `isAuto` setter 同步切换 `button_on`/`singleButton` 类名），默认 `autoSpeed = 50` 对应每句等待约 `1000 ms` + `100 ms` 轮询；但底部控制栏仅在 `showTextBox && enableFilm === ""` 时挂载。MyGO 3.2.1 另提供 `KeyA` 快捷键（在 `filmMode:enable` 下仍可用）；实机证实 `#FullScreenClick` 取消 AUTO 时会实时更新 `window.BeifengShortcuts.status().auto` 为 `false`，但**不会刷新** `document.documentElement.dataset.bftShortcut`，因此探针须优先调用实时 `BeifengShortcuts.status()`。官方 4.6.4 无 `KeyA` 快捷键。
  - **音频元素与随包 `ffprobe.exe`**：BGM（`#currentBgm`）与语音（`#currentVocal`）常驻 DOM，空占位 `<audio src="">` 在浏览器 `.src` 上会反射当前页 `/index.html` 且带 `mediaErrorCode: 4`（需以原始 `getAttribute('src')` 过滤）；点击按钮时的内置 `uiSe` 使用 `data:audio/...` URL；`playEffect`（对应 `game/vocal/`）则动态创建不挂载 DOM 的 `document.createElement("audio")` 并直接 `.play()`，需经被动只读 `HTMLMediaElement.prototype.play` 观测器捕获。整合版内置只读 `video-export/bin/ffprobe.exe`，可零外部依赖解析音频流编码、采样率、声道与时长（调用方须剥离 `format.filename`）。
  - **关键帧累计时间轴**：`game/animation/*.json`（如 `shake.json`、`move-front-and-back.json`）、`setTempAnimation` 与 `setTransform` 采用累计时长 `t_m = sum_{j=0..m} frames[j].duration`（`ease` 定义在段终点帧）；MyGO `setCamera` 采用 `points[1..8]` 累计段时长，运行时注册于 `PIXIapp.stageAnimations` 的项以 `key: "camera:<target>"` + `targetKey: "<target>"` 标识。
- **阶段 6 L4 在线 Terre GUI 与启动快照实测补充（2026-12-01）**：
  - **启动初始快照与 `title_to_start` 过渡帧**：Official 4.6.4 与 MyGO 3.2.1 在 WS 注册完成发送 `preview.ready.updated` 后，下一语句即刻发送初始启动快照 `stage.snapshot.updated { sceneName: "start.txt", sentenceId: 0 }`；在标题页点击“开始游戏”后也会先发出数帧 `start.txt:0` / 空场景过渡快照，随后才发出首拍执行后的 `sentenceId > 0` 快照。调用方对 `start.txt` 发送 `sync-scene` 前须先排空启动首帧快照，且 `title_to_start` 须等待 `sentenceId > 0`，否则提前点击 `#FullScreenClick` 会触发 `performController.settleNonHoldPerforms()` 立即清除正在播放的 `setAnimation`（如 `fig-center-shake-1000`）。
  - **Terre 原生预览素材边界与 MyGO `beifengPreparePreviewGeometry`**：Terre 原生嵌入预览仅从工程 `game/` 与其自身 `shared-assets.json` 已注册库加载素材，不读取 MCP 侧 `sharedAssetRoots`；若剧本引用未注册 `__shared` 素材，不仅画面黑屏，MyGO 在执行 `stopBeforeTarget: true` / `setCamera` 前还会调用 `beifengPreparePreviewGeometry` 等待最多 `5,000 ms` 纹理加载，加载失败后 `onSettled(null)` 不发送 `stage.snapshot.updated` 从而触发同步超时。将素材实体化写入工程 `game/` 后，真机 Terre GUI 正常渲染背景、立绘与对白，且 `stopBeforeTarget: true` 精确停在 `line - 1`。
  - **同拍 `setTransform` / `setAnimation` 覆盖与淡入键区分**：在同一 `-next` 拍对同一目标同时下发 `setTransform(position.x: 4000, duration: 0)` 与 `setAnimation:shake` 时，`shake.json` 首帧 `position: { x: 0, y: 0 }` 会立即覆盖 `x: 4000`；另在 `PIXIapp.stageAnimations` 中须区分入场/退场淡入键（`*-softin` / `*-softoff`）与 `setAnimation` 键（`${target}-${name}-${duration}`）。
  - **桌面窗口关闭后发现文件偶发残留**：通过关闭桌面窗口退出 `请点我启动.exe` 时，偶发遗留含死 PID 的 `public/assets/video-export-service.json`，离线写守卫须持续通过存活探测识别为 `offline_stale_discovery`。

### 阶段 7 视频导出闭环与 WebVideo+ `0.6.71` 实机实测补充（2026-12-02）

- **导出路由、幂等与控制动作**：
  - `POST /api/jobs` 支持任务级 `outputDir` 与 `fileName`（无需先改全局输出目录），重名时服务端自动追加 ` (2)` 后缀；非 `subtitles` 任务除落盘产物外还会写入同名 `.json` sidecar 并更新 `stateDir/last-output.json` 与 `stateDir/settings.json`。
  - `requestId` 须为标准 36 位 UUID，服务端对规范化请求 JSON 计算 SHA-256 去重：相同载荷返回原任务 ID，异体复用返回 `400 "请求编号已用于不同任务"`；`GET /api/jobs/by-request/{requestId}` 可在超时后安全对账。
  - 任务控制路由为 `POST /api/jobs/{uuid}/{cancel|retry|continue}`：其中 `continue` 仅在 `state === "needs_attention"` 且 `scanReport.complete === true && scanReport.canContinue === true` 时有效，继续导出后会跳过缺失素材并保留 `scanReport.issues`（属降级完成而非干净交付）；`requiresNewExport === true` 表示临时工作目录已清理，无法 `retry`，须重新入队。
- **状态结构、静音导出与引擎回退真实行为**：
  - `GET /api/jobs/{id}/status`（`JobSummary`）中 `includeBackground`、`transparentFormat`、`subtitle`、`subtitleWarning`、`media` 与 `engine` 均位于 `job.result` 下（而非顶层）；`audio` 与 `subtitles` 两种导出不生成 `result.engine`。
  - 静音 `full` MP4 导出时 FFmpeg 使用 `-an`（成品含 0 条音轨），媒体核查须结合 `result.media.streams` 判断是否期望音轨，而非假设所有 `full` MP4 均含音轨；透明 `dialog` MOV 实测输出 `yuva444p12le`（带 alpha）；软字幕嵌入实测生成 `mov_text` 字幕轨。
  - **Official WebGAL 4.6.4 内置运行时行为**：参考安装中 `<WEBGAL_INSTALL_ROOT>/assets/templates/WebGAL_Template/assets/index-*.js` 不包含 `__wgProbe` 导出探针，故 `EngineAdapter.Select` 对官方 4.6.4 工程必然选用自带同版本探针运行时（`id: "webgal"`, `version: "4.6.4"`, `sourceKind: "bundled-runtime"`, `runtimeParity: false`，原因明确为“外部 WebGAL 运行时缺少完整导出探针，改用内置 WebGAL 4.6.4 运行时”）。MCP 层仅对该精确官方 4.6.4 探针原因放行 `engineGate`（保留原始字段与 `note` 透明披露），而对其余任何回退（含补丁失败、版本不匹配及一切 MyGO `mygo-derivative-runtime` 回退）继续硬拦为 `fallback_detected`。
  - **MyGO 3.2.1 导出与 `scanReport` 结构**：MyGO 3.2.1 工程实测以 `id: "mygo"`, `runtimeParity: true` 完成导出；因 `ProjectAssets.cs` 标准指令集未收录北风猫扩展指令（`setCamera`/`setLighting`/`setHandheld`/`setWind`），真实脚本调用 `setCamera` 会产生 `scanReport.warnings`（项结构为 `{ kind: "custom-command", file: "<指令名>", message, lines, sceneLines }`，`scanWarningCount > 0`），MCP 层将其判定为 `completed_with_warnings`（`deliveryPassed: false`）并单列命令与单 worker 缓解状态。
  - **字幕后处理告警**：向 `POST /api/jobs` 传入无法解析的音乐锚点或异常字幕源时，导出服务主视频仍可报 `state: "completed"` 并在 `result.subtitleWarning` 记录告警；MCP 层已实测验证将其硬拦为 `subtitleGate: "failed"` / `deliveryStatus: "failed"`。
- **协同边界**：WebVideo+ 导出服务按自身 `shared-assets.json` 解析 `__shared` 引用，不读取 MCP `sharedAssetRoots`；工程启用 `video-project.json` 且 `useMusicTimeline: true` 时，`replaceGameBgm: true` 会替换剧本 BGM。导出活跃期间，MCP 离线写守卫检测到 `queued`/`running` 任务即返回 `EXPORT_JOB_ACTIVE` 拒绝写入。
- **阶段 7 L4 / M3 实机运行补充（2026-12-02）**：
  - `请点我启动.exe` 启动器窗口可见与 HTTP 服务就绪并不同步，重复启动会拉起多个服务实例，且关闭桌面窗口后偶发遗留死 PID 发现文件（`get_export_capabilities` 返回 `stale_discovery`）；调用方应以 `get_export_capabilities` 返回 `service.status === "running"` 判定服务就绪，而非仅凭窗口或进程。
  - `POST /api/jobs/{id}/continue` 重新入队时，WebVideo+（`QueueService.cs:133`）会将 `approvedScanDigest` 写入 `request.json` 同时将 `status.json` 的 `scanReport` 暂时置空，待 runner 执行后再回写 `scanReport.issues`；MCP 侧已在 `control_export_job(action: "continue")` 即时返回与所有 `issueCount > 0` 非 `needs_attention` 态直接标为 `scanGate: "degraded_skipped_missing"`（进行中 `deliveryStatus` 仍保持 `in_progress`，终态落为 `failed`），消除即时返回误显 `passed` 的混淆。

## 5. 可调用能力与 Agent 工作流的边界

### 5.1 MCP 应暴露为可调用能力的数据动作

| 能力组 | 合适的工具/资源形态 | 返回物应包含 |
|---|---|---|
| 发现与读取 | `list_projects`、`get_project_version`、`list_scenes`、`read_scene`、`list_assets`、`inspect_model`、`read_config` | `rootId`/`projectId`、相对路径、引擎 ID/版本（含 `unknown`）、场景原文单一 `sha256`、资源路径与依赖。 |
| 生成与修改 | `create_project`、`validate_script`、`plan_scene_patch`、`commit_scene_patch`、`create_scene`、`upload_asset`、`update_config` | 改前/改后差异、解析结果、受影响场景、`appliedState`、`retryable`、备份 ID、创建任务状态与落盘核验；改写已有文本须验证预期 `sha256`。 |
| 演出检查 | `inspect_script_state`、`check_asset_dependencies`、`read_effect_catalog`、`read_cached_timing`、`run_timing_analysis`（有副作用任务）、`preview_at_statement` | 可机器核查的错误与警告、目标句定位、是否真正取得预览（区分只读读取时间与入队分析任务）。 |
| 批量制作 | `plan_batch_edit`（`id_completion`、`expression_prep`、`auto_exit`、`filter_change`、`batch_next`） | 五套规则统一为只读变更计划，先于提交；每项标明具体原句与选区。 |
| 视频导出 | `get_export_capabilities`、`queue_export`、`get_export_job`、`control_export_job`、`verify_export_file` | 任务 ID、状态、`subtitleWarning` / `scanWarningCount` / 实际引擎信息、交付输出位置及媒体信息。 |
| 回退 | `list_backups`、`preview_restore_diff`、`restore_backup` | 目标版本、场景与差异；恢复前校验当前 `sha256` 并保存当前版本。 |

这些是**前期 MCP 设计候选名称**，不是已经存在的本机路由；实际已落地并对外暴露的 **33 个工具**（例如将候选 `read_effect_catalog` 合并落地为 `read_local_presets`，将 `preview_at_statement` 拆分为 `sync_editor_preview` 与 `verify_scene_playback`，并补充 `list_shared_libraries`、`resolve_shared_asset`；`run_timing_analysis` 暂未暴露）以 [实现与验证记录](../../development/实现与验证记录.md#一mcp-工具与能力实现状态总表) 为准。WebVideo+ 的 `WebVideoProject.commit` 展示了整合版内部的写入事务顺序：解析计划、冲刷编辑缓冲区、比对磁盘内容、备份、提交、再读回；运行中的 `video-project.json` 与任务状态文件也不应绕过状态直接改写。MCP 层的工具描述、读写分离、参数校验与受控写入规范已统一沉淀至 [开发规范](../../development/开发规范.md)。

### 5.2 保持为 Agent 工作流的判断

手册中以下内容没有稳定的单一软件调用可以替代：

1. **叙事改编**：读完整篇，分辨真实在场者、说者、闪回、知情差、情绪转折与原文逐字保护（第 2、4 节）。
2. **导演与美术判断**：建立空间轴线、安排正反打、人物接触、灯光方向、CG 与 Live2D 的取舍，控制“电影感”而非堆效果（第 5–7 节）。
3. **外部素材创作**：参考图分析、生图/局部修图、手型与透视验收、TTS/译配、音效生成与试听（第 8.1–8.2 节）。这些外部工具不因 WebGAL 有素材目录就自动存在。
4. **复检与返工**：从真实上一页连续播放，检查起中落和接缝，实际查看截图、听音、测试手点/AUTO/取消、作者 GUI 手改和保存重开（第 9 节）。解析成功、无 404、导出完成都不等于美学或交互验收通过。
5. **保护作者工作与交付说明**：以最新手改稿为基线，局部修改，记录未完成与验证范围，交可继续编辑的工程（执行总则、第 9–10 节）。

可调用工具应返回**证据**给这些工作流，而不要把“导演验收通过”“剧情正确”“情绪准确”做成无依据的布尔值。对于预览/音频无法取得的场景，返回 `未验证` 与原因，比返回 `通过` 更符合手册要求。

### 5.3 手册超出软件能力的内容与软件未被手册覆盖的内容

手册超出软件的部分包括文学解读、摄影语言、空间和身体动作设计、图像生成与图像编辑、日语配音译名、TTS/效果音外部能力、人工审片标准、历史案例和反馈沿革。它们指导 Agent 如何使用工具，不要求 MCP Server 本身实现创作智力。

软件中手册缺少系统说明的部分则包括：完整项目管理与 UI 模板、流程图与交互分支/变量/玩家输入、游戏内视频、鉴赏与 Steam、Anogo 导入、内置 AI 骨架、WebVideo+ 各批量面板、26 种粒子预制效果、完整实验时间轴、导出音乐面板、分层/透明导出与网页/桌面/Android 发布。MCP 清单应覆盖这些能力，不能仅按手册章节选工具。

## 6. 验证层级提示与开发计划索引

技术上必须区分整合版中的三个“成功”层级：**文件已保存、播放器实际执行、导出成品确实包含**。例如手册提到的 `setFilter` 在参考安装中可解析却不改变画面；资源文件存在也可能因导出清单缺失而无法进入成片。

分阶段实现路线、开发与测试规范以及本机接口实测进展，已从本文档提取并统一维护于：

- [总体开发计划](../../development/总体开发计划.md)（阶段 0–8 路线、贯穿轨道与验收里程碑）
- [开发规范](../../development/开发规范.md)（工具设计、本地安全、受控写入与测试分级规范）
- [实现与验证记录](../../development/实现与验证记录.md)（工具实现状态总表与软件接口实测台账）

## 7. 本机主要证据位置

| 证据 | 路径或链接 | 支撑范围 |
|---|---|---|
| 版本/模块 | `WebGAL-Integrated/R2程序版本.json`、`webvideo-plus.json`、`video-export/product.json` | 版本和启用模块。 |
| 二改使用说明 | `WebGAL-Integrated/使用说明.md` | 二改新增演出、时间轴、视频、批量与 AI 的用户级说明。 |
| 编辑器语句菜单 | `WebGAL-Integrated/video-export/product-ui/game-tools.js` | 可插入的命令类别及游戏工具。 |
| Video+ 工具栏 | `WebGAL-Integrated/video-export/product-ui/toolbar.js` | 批量、导入、检查与导出按钮。 |
| Terre 打包前端 | `WebGAL-Integrated/public/index.html`、`public/assets/webvideo-plus-a5e50669034d.js`（原 `index-f95daee0.js`） | 当前活动编辑器 bundle 与内部 `/api/manageGame`、`/api/assets`、`/api/manageTemplate` 路由字面量。 |
| WebVideo+ 服务源码 | `WebGAL-Integrated/video-export/source/app/QueueService.cs`、`SharedAssetsApi.cs`、`ProjectResources.cs`（不含 `ProjectTransactions`/`AutomaticBackups` 实现） | 本机服务、认证、导出任务、共享素材和项目创建（后端提交/恢复行为已于阶段 3 隔离黑盒实测，见上文第 4 节与 `实现与验证记录.md`）。 |
| WebVideo+ 前端桥 | `WebGAL-Integrated/video-export/features/core/project-bridge.js`、`project-core.js` | 场景提交、缓冲区/磁盘一致性、备份和制作元数据。 |
| 指定手册 | `适用于二改版的工业化脚本助手AI提示词/WebGAL同人文二创制作手册-Agent专用版（人工勿用！）.md` | Agent 创作目标、脚本约定、案例、验收与交付。 |
| 官方基础规范 | [WebGAL 脚本命令](https://docs.openwebgal.com/script-reference/commands/)、[资源目录](https://docs.openwebgal.com/resources)、[游戏配置](https://docs.openwebgal.com/config.html) | 公开脚本/工程格式的解释；新版本文档不替代本机实测。 |

## 8. 二改预设的具体范围

随包说明将下列效果称为引擎内置预制特效，供 B11/C04 的素材选择能力使用。MCP 应按本机预设 ID 读取和写入，中文名适合展示，不能把中文名当成运行时 ID。

| 组别 | 名称 |
|---|---|
| 原有 4 种 | 雪、大雪、雨、樱花。 |
| 新增自然/氛围 8 种 | 金色萤火、晨光浮尘、蒲公英轻舞、秋叶飘落、蓝蝶飞舞、玫瑰花雨、水色气泡、梦幻星尘。 |
| 新增事件 4 种 | 流星划夜、余烬升腾、缤纷彩纸、绚彩烟花。 |
| 新增华丽 10 种 | 星河旋涡、极光天幕、魔法阵展开、雷暴降临、黄金舞台、流星暴雨、炫彩光海、玫瑰风暴、蝶群幻境、时空跃迁。 |

游戏配置另增加 8 套电影字幕样式：仿电影字幕常规打字机、模糊打字机、跳动打字机，以及名框左置电影打字机字幕 1～5。手册第 4 节重点解释电影模式、字号、分页、手点/AUTO 和实机可读性；它没有逐项对比这 8 套模板的外观与配置。

