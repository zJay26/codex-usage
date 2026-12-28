<div align="center">

<img src="docs/branding/icon.png" width="112" height="112" alt="Codex Usage 图标：青色用量柱状图与铜色 Z">

<h1 align="center">Codex Usage<sub><sub><p align="right"><sup>by zJay</sup></p></sub></sub></h1>

**让 Codex 用量一目了然。**

*完整、顺手的本地用量仪表盘，从每台电脑到每一次任务。*

[在线体验](https://zjay26.github.io/codex-usage/?lang=zh-CN) · [Windows x64](https://github.com/zJay26/codex-usage/releases/latest/download/codex-usage-windows-amd64.exe) · [Linux x64](https://github.com/zJay26/codex-usage/releases/latest/download/codex-usage-linux-amd64) · [macOS Apple Silicon](https://github.com/zJay26/codex-usage/releases/latest/download/codex-usage-darwin-arm64) · [全部下载](#快速开始) · [English](README.en.md) / 简体中文

[![CI](https://github.com/zJay26/codex-usage/actions/workflows/ci.yml/badge.svg)](https://github.com/zJay26/codex-usage/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/zJay26/codex-usage?display_name=tag)](https://github.com/zJay26/codex-usage/releases/latest)
[![累计下载量](https://img.shields.io/github/downloads/zJay26/codex-usage/total?label=%E4%B8%8B%E8%BD%BD)](https://github.com/zJay26/codex-usage/releases)
[![Go](https://img.shields.io/badge/Go-1.26-00ADD8?logo=go&logoColor=white)](https://go.dev/)
[![License](https://img.shields.io/github/license/zJay26/codex-usage)](LICENSE)

</div>

https://github.com/user-attachments/assets/b3e96d2b-8606-4e96-ad98-9f360ffbce44

![Codex Usage 完整演示：精确时间查询、小时趋势、月历、任务树、搜索、Fast 筛选、导出、定价与明暗主题](docs/media/codex-usage-demo.gif)

概览 → 分钟级时间查询 → 小时下钻 → 每日月历 → 项目与任务树 → 搜索与 Fast 筛选 → JSON / CSV 导出 → 模型定价 → 明暗主题与中英切换。

[亲手试用在线 Demo](https://zjay26.github.io/codex-usage/?lang=zh-CN) · [高清演示视频](docs/media/codex-usage-demo-zh.mp4) · [宣传片](docs/media/codex-usage-promo-zh.mp4)（[竖屏版](docs/media/codex-usage-promo-zh-vertical.mp4)）

> 视频展示基础操作。在线 Demo 使用合成数据，历史图表模拟用量，分析页和导出使用示例会话。Demo 不读取你的文件、不设 Cookie、无埋点。

**v3.0 新增「分析」**。选中一次任务，查看主任务和每个子任务分别花了多少，追踪到轮次与事件。对比模型和加速方式，检查哪一天用量突增、哪些任务贡献最大。[使用指南和性能实测](docs/analysis-v3.md) · [价格与估算口径](docs/pricing.md)

## 快速开始

**Windows 便携模式**　下载下表对应的 EXE，直接双击即可打开浏览器。程序在当前窗口运行，自动扫描本机日志，无需安装或注册开机启动。请保留服务窗口，按 Ctrl+C 停止。关闭浏览器不会停止统计。再次双击会复用正在运行的同版服务。浏览器没有打开时，可手动访问窗口里的地址。

便携模式也可用 `.\codex-usage-windows-amd64.exe portable` 启动。账本与设置仍保存在当前用户的 `%LOCALAPPDATA%\codex-usage`（或 `CODEX_USAGE_HOME`），与安装版共用。升级便携版时先停止服务，再替换 EXE。若旧版已占用端口，请先退出旧版。

**需要登录后自动统计时**，下载对应程序并运行一次 `install`。

装好后它会自动整理你电脑上已有的 Codex 记录，并在后台持续统计。以后想看用量，用浏览器打开 [http://127.0.0.1:43189](http://127.0.0.1:43189) 即可。不用装数据库，不用注册账号，数据也不会离开你的电脑。

### 第 1 步：选对版本，下载

不确定自己是哪种电脑，可以对照下表：

| 你的电脑 | 点击下载 |
|---|---|
| Windows（绝大多数电脑） | [Windows x64](https://github.com/zJay26/codex-usage/releases/latest/download/codex-usage-windows-amd64.exe) |
| Windows ARM 设备（少数机型；可在“设置 → 系统 → 关于”看到“ARM 处理器”） | [Windows ARM64](https://github.com/zJay26/codex-usage/releases/latest/download/codex-usage-windows-arm64.exe) |
| Mac，M 系列芯片（M1 / M2 / M3 / M4 等） | [macOS Apple Silicon](https://github.com/zJay26/codex-usage/releases/latest/download/codex-usage-darwin-arm64) |
| Mac，Intel 芯片（左上角苹果菜单 → 关于本机，写着“Intel”） | [macOS Intel](https://github.com/zJay26/codex-usage/releases/latest/download/codex-usage-darwin-amd64) |
| Linux / WSL（绝大多数电脑） | [Linux x64](https://github.com/zJay26/codex-usage/releases/latest/download/codex-usage-linux-amd64) |
| Linux / WSL ARM 设备 | [Linux ARM64](https://github.com/zJay26/codex-usage/releases/latest/download/codex-usage-linux-arm64) |

### 第 2 步：运行 install

**已经用浏览器下载好了？** 打开终端（Windows 用 PowerShell），进入文件所在的文件夹，运行 `<程序文件名> install` 就行。例如 Windows：`.\codex-usage-windows-amd64.exe install`；Mac / Linux 需先执行 `chmod +x <程序文件名>` 赋予运行权限，再执行 `./<程序文件名> install`。

**想省事？** 直接复制下面对应系统的命令，粘贴到终端回车，下载和安装一次完成：

**Windows**：开始菜单搜索“PowerShell”并打开，粘贴运行，无需管理员权限。ARM64 设备把地址里的 `amd64` 改成 `arm64`：

```powershell
Invoke-WebRequest https://github.com/zJay26/codex-usage/releases/latest/download/codex-usage-windows-amd64.exe -OutFile codex-usage.exe
.\codex-usage.exe install
```

**macOS**：打开“终端”（启动台里搜索），粘贴运行，无需 `sudo`。以下是 Apple Silicon 版；Intel 设备把地址里的 `arm64` 改成 `amd64`：

```bash
curl -fL https://github.com/zJay26/codex-usage/releases/latest/download/codex-usage-darwin-arm64 -o codex-usage
chmod +x codex-usage
./codex-usage install
```

请在 Mac 的图形登录界面下操作，安装后会随登录自动启动。程序未经 Apple Developer ID 签名或公证，首次运行可能被系统拦截；打开方式和校验见 [macOS 安装说明](docs/macos.md)。只能通过 SSH 连接时，可用 `./codex-usage serve` 前台运行。

**Linux / WSL**：打开终端，粘贴运行。以下是 x64 版；ARM64 设备把地址里的 `amd64` 改成 `arm64`：

```bash
curl -fL https://github.com/zJay26/codex-usage/releases/latest/download/codex-usage-linux-amd64 -o codex-usage
chmod +x codex-usage
./codex-usage install
```

默认通过 `systemd --user` 实现登录自启；如果系统不支持，程序会先在后台启动并给出提示，之后需要自行配置自启。

### 第 3 步：打开 Dashboard

安装完成后，用浏览器访问 [http://127.0.0.1:43189](http://127.0.0.1:43189)（这个地址只有你自己的电脑能打开）。如果安装输出里给出了不同的地址，以输出为准。

这样就完成了：程序在后台运行，历史记录已经整理好，之后的新用量会自动更新，日常直接打开上面的地址查看就行。

## 从总览到每一次任务

**codex-usage 是为日常高频使用 Codex 打磨的完整本地用量统计工具。** 总量、趋势、费用、模型、项目和任务明细集中在一个清晰的 Dashboard：先看全貌，再顺着日期、小时、模型或任务找到消耗来源。单台电脑用起来完整顺手，多台电脑使用同一账号时，逐电脑统计又能让每台主机的用量各自清楚。

安装一次，历史记录自动整理，后续用量持续更新。**从“今天用了多少”到“这 90 分钟、这个项目、这棵子任务树花了多少”，都能在同一个界面里查清。** 常规、Fast、Ultrafast 拆分、精确到分钟的时间范围、Session 搜索、组合筛选、API 等价费用和数据导出一应俱全；中英双语、明暗主题、显示设置与手机布局让日常查看同样舒服。

Windows、Linux / WSL、macOS 均可使用，一个程序即可安装，无需部署数据库或中心服务器。所有统计留在当前电脑，不保存 prompt、回复或工具输出，也不读取 `auth.json`。费用是按内置公开 API 单价及 加速模式额度倍率计算的等价估算，并非真实账单或账号配额。

## 为日常使用打磨的完整功能

| 功能 | 你得到什么 |
|---|---|
| 一眼看清总量与费用 | 总 Token、Input / Cached / Cache Write / Output / Reasoning 构成、API 等价成本与定价覆盖率集中展示 |
| 缓存命中率 | 在概览、选中小时和每日详情查看缓存读取量占全部输入的比例（Cached ÷ Input）。按当前范围汇总后计算，无输入时显示「—」 |
| 自定义时间查询 | 今天、7 日、30 日、全部历史，或精确到分钟的任意起止范围；跨天查询并显示未经缩写的精确总量 |
| 运行模式 | 分别筛选常规、Fast 和 Ultrafast，比较各模式的原始 Token 和加权费用 |
| 每日与小时下钻 | 连续趋势、月历、零用量日、小时分布与模型组成；远程浏览器遵循统一计量时区，正确区分夏令时重复小时 |
| 多维用量归属 | 按模型、来源、项目、Thread、Session，以及主任务、Subagent、Guardian、Memory 理解消耗 |
| 主任务与子任务树 | 展开父子关系，分别查看本任务与含子任务的 Token 和估算费用 |
| 搜索、筛选与导出 | 搜索任务标题、Session ID、项目、模型或来源，组合日期 / 模式 / Agent 等筛选，一键导出当前范围的 JSON / CSV |
| 可配置的模型定价 | 内置 GPT-6.3 Astra、GPT-6.2 Sol、GPT-6.2 Astra 等模型的公开价格，支持本机模型映射、自定义单价和未定价用量提示 |
| 顺手的界面 | 中英双语、明暗主题、字体与密度设置、减少动态效果、手机适配；统计与费用始终跟随同一筛选范围 |
| 逐电脑独立统计 | 公司电脑、家用电脑及 Windows / WSL / Linux / macOS 主机分别查看，定位各自的消耗 |
| 持续更新与数据核对 | 自动整理历史并增量扫描；识别重复、fork 重放和压缩请求，需要重建时保留统计并请求确认 |
| 轻量安装与软件更新 | 六种平台 / 架构的单文件程序，无需外置数据库；可选自动检查新版本，由用户选择下载安装 |
| 本地与隐私 | 数据留在当前电脑，页面资源离线内嵌，不上传用量或对话，不依赖中心服务器 |

## 范围与边界

| 会统计 | 不会统计或保存 |
|---|---|
| 当前电脑的 Token、模型、来源、项目、Thread、Session、Agent 和自然日 | 账号在其他电脑上的用量 |
| 本机已有以及之后新增的 Codex session 用量记录 | 账号配额、订阅余额或真实账单 |
| 按 Standard API 文本价格与 加速模式额度倍率折算的费用和定价覆盖率 | prompt、回复、reasoning 内容、工具输出或 `auth.json` |
| 重复、回退、坏记录和文件重建等数据质量提示 | 云同步、远程遥测或第三方分析 |

> “电脑”指运行 Codex 客户端和 codex-usage 的主机。远程 shell 的活动归入启动该聊天的客户端主机。

### 与 Codex 官方用量分析怎么配合

- **查额度和团队使用情况。** 官方用量页提供账号余额和重置时间。符合条件的工作区还能按模型、推理和速度查看近期趋势、查看高消耗聊天及其费用，并借助 Personal Analytics 或 Usage Insights 分析工作区活动。[账号用量](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan) · [桌面端用量与 Personal Analytics](https://help.openai.com/en/articles/20001478) · [工作区 Usage Insights](https://learn.chatgpt.com/docs/enterprise/usage-insights)
- **查一次任务花在哪里。** 在 codex-usage 中按本机项目、时间段和 Agent 筛选，展开会话树，对照主任务、自身用量和含子任务的合计。官方说明指出，部分子代理和后台工作可能未计入主聊天的显示值。父子归属取决于本机保留的关系记录。[官方聊天用量说明](https://help.openai.com/en/articles/20001478)
- **复核一次运行。** 对本机已经收录的历史，可以按分钟划定区间，导出同一筛选范围的 JSON / CSV 事件，核对缓存写入、推理 Token、fork 重放去重和未定价部分。离线分析无需工作区管理员授权。金额按当前目录估算，账号实扣和跨设备余额以官方记录为准。

<details><summary>查看当前桌面与手机界面（合成数据）</summary>

![Codex Usage Dashboard](docs/images/dashboard.png)

![Codex Usage 移动端 Dashboard](docs/images/dashboard-mobile.png)

</details>

## 工作原理与技术说明

`codex-usage` 是一个 Go 单文件程序，里面同时包含 JSONL 扫描器、SQLite、HTTP API 和 Web Dashboard。安装后，它以用户级后台服务运行。

升级时，安装器只会移除旧版由 codex-usage 自己标记的 OTel exporter，不会改写第三方 exporter，也无需重启 Codex。

```mermaid
flowchart LR
    A[Codex session JSONL] -->|历史 + 持续增量扫描| C[归一化 Token 事件]
    S[state SQLite] -->|只发现路径与补充 metadata| C
    C --> D[(本机 SQLite)]
    D --> P[查询时费用估算]
    D --> E[127.0.0.1 API]
    P --> E
    E --> F[Dashboard]
    E --> G[CLI / JSON / CSV]
```

### 1. 历史扫描

程序只读当前电脑的 `CODEX_HOME`。它优先从 Codex 状态库取得 session 路径、项目和 Thread 信息，再流式读取 `sessions/` 与 `archived_sessions/` 中的 JSONL。

扫描器直接读取 `.jsonl` 和 Zstandard 压缩的 `.jsonl.zst`，无需安装 `zstd` 或手动解压。状态库仍指向原文件时，扫描器会核对同名压缩日志的会话归属。解压失败时回滚该文件本次写入，其他文件照常统计，下次扫描自动重试。

新格式日志优先读取 `token_usage_record` 中的请求模型与轮次，按线程与 `response_id` 去重，并用 `turn_token_usage` 核对已入账增量，普通响应和压缩请求均计入。同一 Turn 的旧 `token_count` 通知只更新旧格式游标，不再重复加账；压缩历史中内嵌的同一请求也不会再次计数。缺少独立明细时，累计补足的时间归属会标为不确定。切换 Turn 时，扫描器会先判断计数器是否重置。沿用原计数器时，累计用量和最近一次用量都未变化的通知会被视为重复快照。其他无法匹配的旧通知仍会提示可能缺少尾部用量。

没有独立请求记录的旧 Turn 继续使用累计差分：新 Turn 的 `total_token_usage` 与 `last_token_usage` 相等时重新起算，连续累计或重发旧快照时保留原基线，一次重置不会决定所有后续 Turn。用量归到记录时间戳对应的计量自然日，不会按 Session 最后更新时间归入同一天。无法确定边界时保留不完整提示；未记录实际用量的旧压缩无法凭上下文长度补算。重复扫描通过请求身份、稳定事件 ID 和游标去重，超大的 prompt、回复和工具输出被跳过且不写入数据库。

Codex 状态库只用于发现 rollout 路径并补充标题、项目等 metadata；其中的 `tokens_used` 不参与 Token 总量。OpenAI 的 [`account/usage/read`](https://learn.chatgpt.com/docs/app-server#7-token-usage-chatgpt) 是服务端账号 Token 活动；本工具只统计当前电脑的本地 JSONL，两者范围不同。

### 2. JSONL 防重与 fork 识别

- 一个物理 JSONL 的 owner session 由第一条 `session_meta` 固定，后续复制进来的父 `session_meta` 不会改写归属
- fork 文件中复制的父线程历史只建立累计基线，不计作子线程新消耗；兼容父 metadata 出现在历史之前或之后的格式，以及仅有一条 metadata 的格式，按对应证据识别子线程开始边界
- 对于引用父日志的分叉，若首个用量快照与父日志中指定字节和记录序号处的累计值及上次请求完全一致，该快照只用作基线。旧账本中的对应行会保留为重放记录并排除在汇总之外
- Session 范围保留累计高水位；Turn 范围保存每个 Turn 的累计进度并按稳定快照标识排重，重启或从复制文件的 Turn 中途恢复时仅计新增部分。升级前 Session 出现在新的物理文件、旧标识无法安全核对时保留统计并提示重建
- `total_tokens` 不变但 Cached Input、Cache Write、Reasoning 等分类被修正时，会修正原事件，而不是当作重复忽略

### 3. 文件与日期稳定性

扫描器每次都用状态库路径与 `sessions/`、`archived_sessions/` 目录取并集，避免状态库漏行。Windows 普通路径与 `\\?\` 扩展路径会归一为同一物理文件。增量扫描忽略日志修改时间，核对上次扫描时文件开头最多 4 KiB 的哈希。这个范围以外的等长改写可能无法识别。单份日志的内容变化无法核实时，扫描器会保留该文件的历史，继续处理其他文件并补齐运行模式。对于重新压缩的日志或旧告警对应的唯一同名新路径，程序会先在内存中重放，核对会话、事件标识、时间和用量。核对成功后自动恢复扫描。

仪表盘会区分本轮跳过的文件和历史提示，次数表示扫描发现次数。确需重建时，先备份账本并确认源日志完整，再在仪表盘确认或运行 `codex-usage scan --rebuild`。重建使用单个事务，扫描失败时保留旧账本。重建成功后，已删除源文件的历史可能消失。

计量时区以 IANA 名称保存在数据库，所有进程与远程浏览器使用同一时区；页脚显示当前时区。首次由 v2.6 系列打开尚未保存时区的库时，会采用 `CODEX_USAGE_TIMEZONE`（例如 `Asia/Shanghai`），未设置则检测主机时区；之后更改系统或进程时区不会覆盖已保存的值。升级保留原有自然日标签，新增事件使用保存的计量时区。小时用真实 UTC 起点标识，夏令时重复小时不会合并，一天可以有 23 或 25 小时。无法完整核对的累计边界、坏记录、无效时间戳和待确认重建会明确提示；文件改写或截断问题经后续扫描确认恢复后，过时的红色提示会自动消除。

事件、模式、累计进度与文件游标按文件原子提交；写入失败整笔回滚并保留重试位置。未完整写入的 JSONL 尾行不会提前消费，包括尚未写到 `type` 字段的前缀。

升级会根据现有日志补齐速度设置、请求模型和可核实的分叉归属，保留原始用量。 历史保留、计量规则和回归验证见 [v2.6 技术说明](docs/accounting-v2.6.md)。

### 4. 展示与服务

后台服务启动时先扫描一次，之后每 30 秒只检查普通和压缩日志的路径与文件大小；检测到变化才执行增量扫描，无变化时每 10 分钟兜底扫描。Dashboard 使用独立只读连接查询同一个本机 SQLite，扫描写入不会再把页面查询堵在单一连接后。没有任何中心服务器，也没有跨电脑同步；要看两台电脑，就分别打开两台电脑的 Dashboard。

Dashboard 有“概览 / 每日 / 明细 / 分析”四个视图。分析页支持任务成本拆分、用量异常和分组对比。概览默认显示最近 7 个计量自然日；每日视图补齐零用量日期并支持月历与小时下钻；明细视图提供模型、来源、Agent、项目、Thread 等维度，以及 Session 列表／任务树切换。

在概览选择“自定义”，输入精确到分钟的开始、结束时间，再点击“查询用量”，即可查看区间内的总 Token、精确总量及 API 等价成本。“现在”将结束时间填为当前分钟，点击查询后生效。输入按页脚的计量时区解释，统计包含开始时刻、不包含结束时刻；修改输入后，下方仍保留上次查询结果，直到再次查询。夏令时重复分钟取首次出现，不存在的分钟会报错。API 的 `since` / `until` 同时支持 `YYYY-MM-DDTHH:mm`（计量时区）和带偏移的 RFC3339；费用接口可用 `fill_days=0` 跳过零用量日补齐，以查询任意跨度。

任务树只使用 JSONL 或 Codex 状态库中明确的父子元数据，fork 来源单独显示。分页按根任务进行，子任务跟随父任务；筛选范围外的祖先仅用于展示结构，不增加用量。每行分别显示自身与含子任务的 Token 和费用，后者覆盖当前筛选范围内的整个子树。不要把每一行子树合计再次相加。缺失父任务或循环关系会作为独立根节点显示并标注。

查询使用持久化的数据版本和 SQLite 读取快照，让 Session 行与费用来自同一版数据；外部定价配置变更也会使缓存失效。搜索先确定匹配的 Session，再统一应用日期、模型、模式等筛选到 Token、费用和导出。Session 查询先选页内任务并聚合其事件，再关联元数据；测量方法和本机延迟对比见 [查询一致性与性能](docs/accounting-v2.6.md#query-consistency-and-performance)。

页头“显示设置”默认采用更舒适的字号层级，并可即时调整字体大小、显示密度、颜色主题、界面动效和语言。所有显示偏好只保存在当前浏览器，不会影响统计数据或导出结果。

### 5. API 等价成本

Dashboard 可分别筛选常规、Fast 和 Ultrafast。原始 Token 直接按日志计数。GPT-6.3 Astra 的 Fast 按 2× 估算，暂不支持 Ultrafast。GPT-6.2 Sol 和 Astra 的费用估算使用订阅内含额度倍率，Fast 为 2×，Ultrafast 为 6×。优先按该轮的明确记录或同一线程已生效的速度设置识别模式。概览显示识别覆盖率，未确认用量暂归常规，可单独筛选。其他模型的倍率见 [模式及接口说明](docs/fast-mode-accounting.md)。[OpenAI 速度倍率](https://learn.chatgpt.com/docs/pricing)

费用在查询时流式读取已经过去重、归属规则筛选后的规范事件，不写入 SQLite，也不会改变原有 Token 统计。计算使用定点 nano-USD：Cached Input 与 Cache Write 从 Input 中扣除，Reasoning 已包含在 Output 中，不会重复收费。

<!-- pricing:start -->

内置 Standard 短上下文文本价格目录更新于 **2026-12-29**，单位为 USD / 1M Token。[价格库与估算假设](docs/pricing.md)

| 模型 | Input | Cached | Cache Write | Output |
|---|---:|---:|---:|---:|
| [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) | 8.00 | 0.40 | 10.00 | 40.00 |
| [GPT-6.2 Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra) | 8.00 | 0.40 | 10.00 | 40.00 |
| [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol) | 2.00 | 0.10 | 2.50 | 10.00 |
| [GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol) | 2.00 | 0.10 | 2.50 | 10.00 |
| [GPT-6.1 Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra) | 1.00 | 0.05 | 1.25 | 5.00 |
| [GPT-6 Astra](https://developers.openai.com/api/docs/models/gpt-6-astra) | 10.00 | 1.00 | 12.50 | 50.00 |
| [GPT-6 Sol](https://developers.openai.com/api/docs/models/gpt-6-sol) | 2.00 | 0.20 | 2.50 | 10.00 |
| [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) | 0.10 | 0.01 | 0.125 | 0.50 |
| [GPT-5.6 Sol](https://developers.openai.com/api/docs/models/gpt-5.6-sol) | 5.00 | 0.50 | 6.25 | 30.00 |
| [GPT-5.6 Terra](https://developers.openai.com/api/docs/models/gpt-5.6-terra) | 2.00 | 0.20 | 2.50 | 12.00 |
| [GPT-5.6 Luna](https://developers.openai.com/api/docs/models/gpt-5.6-luna) | 0.20 | 0.02 | 0.25 | 1.20 |
| [GPT-5.5](https://developers.openai.com/api/docs/models/gpt-5.5) | 5.00 | 0.50 | 未公开 | 30.00 |
| [GPT-5.4 mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini) | 0.75 | 0.075 | 未公开 | 4.50 |
| [GPT-5.4](https://developers.openai.com/api/docs/models/gpt-5.4) | 2.50 | 0.25 | 未公开 | 15.00 |
| [GPT-5.3-Codex](https://developers.openai.com/api/docs/models/gpt-5.3-codex) | 1.75 | 0.175 | 未公开 | 14.00 |
| [GPT-5.2-Codex](https://developers.openai.com/api/docs/models/gpt-5.2-codex) | 1.75 | 0.175 | 未公开 | 14.00 |

<!-- pricing:end -->

GPT-6.3 Astra 和两款 GPT-6.2 模型的 Cache Write 使用 30 分钟缓存写入价。日志中的合计数不足以判定每次请求的上下文档位和缓存保留时长，估算统一采用上表基价。页面同时给出定价覆盖率和未定价原因。

本软件将独立的 `codex-auto-review` 默认按零价估算，Token 仍正常统计。这是根据维护者收到的 Tibo 免费说明采用的本地计价规则；截至 2026-10-07，尚未找到明确的官方公开免费条款，不作为官方 API 报价。已有手动覆写继续优先，删除该项覆写后恢复默认零价。只匹配这一模型标识，不会使开启 Auto-review 的主模型免费；历史估算同样使用当前规则。

内部模型可以在 Dashboard 的“定价设置”中映射到一个明确的内置公开模型，或填写自定义单价。等价配置如下，保存后无需重启：

```json
{
  "pricing_overrides": {
    "internal-review": { "alias_of": "gpt-6.1-sol" },
    "internal-model": {
      "input_usd_per_million": "1.00",
      "cached_input_usd_per_million": "0.10",
      "cache_write_input_usd_per_million": "1.25",
      "output_usd_per_million": "6.00"
    }
  }
}
```

本机 API 提供 `GET /api/v1/sessions`、`GET /api/v1/session-tree`、`GET /api/v1/session-estimates`、`GET /api/v1/cost-estimate`、`GET /api/v1/pricing` 和 `PUT /api/v1/pricing/overrides`。价格随二进制嵌入，运行时不会抓取网页。

## 常用命令

以下用 `codex-usage` 简写已加入 `PATH` 的程序；否则请使用上方对应系统的完整调用路径，再追加参数。CLI 输出可在命令前加全局参数切换语言，例如 `codex-usage --lang en doctor`。

```text
codex-usage                         打开 Dashboard
codex-usage summary --since 7d     查看近 7 日摘要
codex-usage summary --since 30d --json
codex-usage summary --since all --csv
codex-usage scan                    增量扫描
codex-usage scan --rebuild          重建历史扫描数据
codex-usage serve                   前台运行本机服务
codex-usage doctor                  检查路径、JSONL 来源和服务
codex-usage config add-home PATH    添加额外 CODEX_HOME
codex-usage uninstall               卸载程序，保留统计库
codex-usage uninstall --purge       卸载并删除统计数据
```

Dashboard 支持 `?lang=en|zh-CN` 和页头语言按钮；URL 参数优先于已保存语言，其次跟随浏览器。CLI 也支持 `CODEX_USAGE_LANG` 环境变量。`--json` 与 `--csv` 字段不随语言改变。

## 数据存在哪里

| 内容 | Windows | Linux | macOS |
|---|---|---|---|
| Codex Home | `%USERPROFILE%\.codex` | `~/.codex` | `~/.codex` |
| codex-usage 状态 | `%LOCALAPPDATA%\codex-usage` | `${XDG_DATA_HOME:-~/.local/share}/codex-usage` | `~/Library/Application Support/codex-usage` |
| 安装后的程序 | `%LOCALAPPDATA%\Programs\codex-usage\codex-usage.exe` | `~/.local/bin/codex-usage` | `~/Library/Application Support/codex-usage/bin/codex-usage` |
| SQLite | 状态目录下的 `usage.sqlite` | 状态目录下的 `usage.sqlite` | 状态目录下的 `usage.sqlite` |

`CODEX_HOME` 选择要读取的 Codex 源目录；`CODEX_USAGE_HOME` 选择工具自己的专用状态目录，并将程序安装到该目录的 `bin` 下。二者用途不同。Windows 和 WSL 应分别使用自己的统计库；不要跨系统或跨电脑共享、同步活动状态目录，否则逐电脑边界会失真。

macOS 登录项位于 `~/Library/LaunchAgents/com.zjay.codex-usage.plist`。`uninstall` 会卸载服务和程序、保留统计；只有 `uninstall --purge` 才会同时删除工具的统计数据。

`usage.sqlite` 会在首次安装、启动服务、扫描或查询需要打开状态库时自动创建，并持续保存在上述状态目录。程序使用内嵌的纯 Go SQLite 驱动，不要求预装 SQLite、数据库服务、Python、Docker 或 CGO；只需要当前用户对状态目录有读写权限，并有足够磁盘空间。应优先使用本机磁盘，不建议把活动数据库放在网盘、网络共享或多台电脑共同写入的同步目录。

## 隐私边界

`codex-usage` 的边界是刻意收紧的：

- 不读取或解析 `auth.json`
- 不保存 prompt、回复、reasoning 或工具输出
- 不保存 Codex 账号 ID
- 不使用 CDN，页面资源全部离线内嵌
- 不监听 `127.0.0.1` 以外的地址
- 不读取 OpenAI 真实账单或 ChatGPT rate-limit / 账号配额；只提供当前电脑的 API 等价成本估算（含 Fast 折算）
- 定价目录随二进制嵌入，运行时不会为费用功能访问外部网络

本机完整项目路径和 Thread 标题会用于归属视图，因此导出的 JSON/CSV 也可能包含这些本机信息。

## 从源码构建

需要 Go 1.26.x；CI 和正式 Release 使用 **Go 1.26.8**。Linux / macOS 构建当前平台：

```bash
go test ./...
CGO_ENABLED=0 go build -trimpath -o codex-usage ./cmd/codex-usage
```

构建全部平台：

```powershell
# Windows
.\scripts\build.ps1
```

```bash
# Linux（脚本使用 sha256sum）
bash scripts/build.sh
```

两个脚本都会运行 Go 测试，生成六个平台程序及 `dist/SHA256SUMS`。macOS 可按上方命令构建本机程序，或在提供 GNU `sha256sum` 的环境中使用 Bash 脚本交叉构建。

Dashboard 测试（需要 Node.js / npm；CI 使用 Node.js 24）：

```bash
npm ci
npx playwright install chromium
npm test
```

`npm test` 默认在临时目录构建并启动真实 Go 二进制；设置 `CODEX_USAGE_BIN` 可以复用已有构建产物。

README 动图、视频和截图可通过 `npm run capture:media` 重新生成，宣传片可通过 `npm run capture:promo` 重新生成；依赖、演示场景与录制检查见 [媒体说明](docs/media/README.md)。

当前 [CI](https://github.com/zJay26/codex-usage/actions/workflows/ci.yml) 覆盖 Windows、Linux、macOS Apple Silicon 的 Go 测试与 vet、Linux 并发检查、Dashboard 测试，以及 macOS 上的一轮安装、卸载和重装；合并到 main 后还会做六目标交叉构建。Release 发布前还会在 macOS Apple Silicon / Intel 上各重复三轮原生安装检查。

v2.6 的计量回归、任务树、远程时区图表与性能证据见 [技术与验证说明](docs/accounting-v2.6.md)；旧版本验收记录归档于 [ACCEPTANCE.md](ACCEPTANCE.md)。问题反馈前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)；涉及本机数据或路径的安全问题请按 [SECURITY.md](SECURITY.md) 私密报告。

## 已知边界

- 当前版本不做跨电脑聚合；每台机器独立查看
- JSONL 若被外部工具永久删除或损坏，缺失部分无法由 state `tokens_used` 或账号用量伪造补回
- 主动同步同一个 Codex Home 后，安装前的历史无法可靠拆回原始电脑
- `total` 按 Codex 原始值展示，不等于独立生成文字量、真实账单或账号配额；API 等价成本按当前内置目录及本机定价设置对 Token 重新折算，价格不会在线自动同步

## License

[MIT](LICENSE) © Codex Usage contributors
