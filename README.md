# Pi Live Compact

> **姐妹项目**：如果你在使用 **DSH（DeepSeek Harness）**，请前往 [Tranquillitatis-Lab/dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact)（`v1.1.17`）。两者共享同一套“本地就地小切、不调模型、保前缀缓存、切前备份”路线，详见下方 [姐妹项目](#姐妹项目)。

![Pi Live Compact 0.1.8 三模型固定 20 题汇总（HY4 Flash + GLM-5.3 Flash + STEP-5，60 题）](https://raw.githubusercontent.com/MerkyorLynn/pi-live-compact/main/docs/benchmark-pi-0.1.8.png)

Pi 1.7.0 上，**HY4 Flash (`1M`)**、**GLM‑5.3 Flash (`200K`)** 与 **STEP‑5 (`1M`)** 以相同题序、夹具和锁定评分器各完成 20 道 WebUniverse（合计 **60 题 / 1,173 项 Rubric**，单臂连续持久化会话，全部 `60/60 clean`，`124/124` 份 v3 备份逐字节校验通过）：

- **三模型合计（60 题）**：**0.1.8（自适应任务护栏）**整题 **`40/60 (66.7%)`**（较原版 Pi `38/60` **`+2`**，与 `0.1.7` 持平）、Rubric **`1,126/1,173 (96.0%)`**（较原版 **`+21`**、较 `0.1.7` **`+10`**）、Reward **`57.4244`**（**`+0.9254` vs 原版 / `+0.4333` vs `0.1.7`**）；总 Prompt token **`146.5M`**（**`−30.5%` / `−46.7%`**），总输出 **`575.9k`**（**`−16.6%` / `−35.5%`**），总调用 **`990`** 步（**`−6.6%` / `−26.5%`**）；同任务重读已裁文件 **`79 → 0`**，同任务小切 **`204 → 2`**，批次数 **`152 → 54`**，总墙钟较 `0.1.7` 快 **`7.1%`（`−967.3 s`）**。
- **HY4 Flash (`1M`)**：**`17/20 (85.0%)`**（**`+2` vs 原版 / `+2` vs `0.1.7`**）、**`386/391 (98.7%)`**（**`+7` vs 原版 / `+11` vs `0.1.7`**，vs `0.1.7` **2 胜 0 负 18 平**，`#15 12059` 恢复 `12 → 17/17`）、Reward **`19.7061`**；平均 / 峰值上下文 **`206,727 / 360,356`**（**`−22.6% / −26.4%`**），计分墙钟 **`3,365.9 s`**（快于原版 `3,389.5 s`，较 `0.1.7` 快 **`20.9%`**），`40/40` 刀全部为 `lag=1` 跨题单批、`0` 重试。
- **GLM‑5.3 Flash (`200K`)**：**`10/20`**（**`+2` vs 原版 `8/20`**）、**`366/391 (93.6%)`**（**`+15`**，7 胜 3 负 10 平）、Reward **`18.5943`**（**`+0.7253`**）、调用 `305` 步（**`−10.0%` vs 原版 / `−31.2%` vs `0.1.7`**）、同任务重复 `read` **`10 → 0`**（`0.1.8` 全 3 轮 60 题均值 **`363.0/391`**）。
- **STEP‑5 (`1M`)**：**`13/20`**、**`374/391 (95.7%)`**（较 `0.1.7` **`+4`**，`#7 12054` 恢复 **`13 → 21/21`**，与原版 `375/391` 仅差 `1` 项）；平均 / 峰值上下文 **`127,545 / 249,995`**（较原版 **`−47.4% / −48.9%`**、较 `0.1.7` **`−58.6% / −57.4%`**），总 Prompt **`35.7M`（`−59.8%`）**，输出 **`158.4k`（`−41.1%`）**，同任务小切 **`109 → 0`**、重读已裁 **`73 → 0`**、`grep` **`32 → 0`**。

[0.1.8 三模型逐题 Markdown](https://github.com/MerkyorLynn/pi-live-compact/blob/main/docs/benchmark-pi-0.1.8.md) · [结构化 JSON](https://github.com/MerkyorLynn/pi-live-compact/blob/main/docs/benchmark-pi-0.1.8.json) · [HY4 Flash 对照图](https://github.com/MerkyorLynn/pi-live-compact/blob/main/docs/benchmark-pi-hy4flash-0.1.8.png) · [GLM-5.3 对照图](https://github.com/MerkyorLynn/pi-live-compact/blob/main/docs/benchmark-pi-glm53-0.1.8.png) · [STEP-5 对照图](https://github.com/MerkyorLynn/pi-live-compact/blob/main/docs/benchmark-pi-step5-0.1.8.png)

> 耗时与缓存说明：0.1.8 三路均于 `2026-12-09` 直连完成（990 步仅 3 次重试，HY4 `0` 重试）。HY4 Flash 单步快于原版（`7.38` vs `8.51 s/步`，计分墙钟 `3,365.9` vs `3,389.5 s`）；GLM-5.3 与 STEP-5 跑于午间高峰，单步延迟高于 `12-08` 晚间基线（GLM `10.63` vs `5.16 s/步`，STEP-5 `18.51` vs `9.31 s/步`），三模型总墙钟 `12,653.7 s`（较 `0.1.7` 省 `967.3 s`）；插件 990 步边界评估累计仅 **`3.27 s`**（较 `0.1.7` 降 `33.6%`）。原始缓存命中 `96.76%`，剔除上游 `cr=0` 冷启分片后为 HY4 `98.74%`、GLM `97.58%`、STEP-5 `97.77%`。

历史报告包括 [0.1.7 GLM-5.3 报告](https://github.com/MerkyorLynn/pi-live-compact/blob/v0.1.8/docs/benchmark-pi-glm53-0.1.7.md)（`12/20`、`371/391`，含微基准）、[0.1.6 三组对照](https://github.com/MerkyorLynn/pi-live-compact/blob/v0.1.8/docs/benchmark-pi-glm53-0.1.6.json)（`0.1.6` 显式 20k 为 `6/20`、`356/391`）、[0.1.5 三组对照](https://github.com/MerkyorLynn/pi-live-compact/blob/v0.1.8/docs/benchmark-pi-glm53-three-way-0.1.5.json)和 [0.1.5 发布评测](https://github.com/MerkyorLynn/pi-live-compact/pull/2)。

0.1.4 GLM-5.3 Flash 历史报告： [原对照图](docs/benchmark-pi-glm53-0.1.4-2026-11-16.png) · [逐题 Markdown](docs/benchmark-pi-glm53-0.1.4-2026-11-16.md) · [结构化 JSON](docs/benchmark-pi-glm53-0.1.4-2026-11-16.json)

发布后非阻断 STEP5 观察： [逐题 Markdown](docs/benchmark-pi-step5-postrelease-2026-11-16.md) · [结构化 JSON](docs/benchmark-pi-step5-postrelease-2026-11-16.json)

历史模型记录： [STEP5](docs/benchmark-pi-step5-2026-11-14.md) · [DeepSeek V4.1 Flash](docs/benchmark-pi-dsv41-2026-11-14.md) · [旧 GLM 记录（非本版发布证据）](docs/benchmark-pi-glm53-2026-11-14.md)

边做边压的 Pi 扩展。一轮结束就检查已经持久化的旧工具结果。够长就在本机收成卡片，不调用模型。切点前面的原文不动；窗口低于高压线（默认 `85%`，并预留 `24,576` token 余量）时完整保护当前用户任务、下一题首轮单批收起已完结旧任务；达到高压线时自动放开并保留最近 3 个工具轮原文。

## 姐妹项目

**Live Compact** 系列目前面向两个宿主分别提供原生实现，共享“每轮结束后本机就地小切、不调用模型、保留切点前 KV 缓存前缀、切前落盘原子备份且失败拒切”的核心设计，各自适配宿主协议，版本、代码与测评数据独立维护：

| 项目 | 面向宿主 | 当前版本 | 核心特点 | 安装方式 | 同宿主三模型 60 题实测 |
| --- | --- | :---: | --- | --- | --- |
| **Pi Live Compact**（本仓库） | **Pi** (`@earendil-works/pi-coding-agent` `^1.5.2`) | `v0.1.8` | 接入 Pi `turn_end` / `context_edit`；自适应任务护栏（`<85%` 保护当前任务、下一题首轮单批清空旧任务）；支持与 Billion Context 共存让权及 `live_compact_recall` | `pi install npm:pi-live-compact` | 整题 `40/60`（+2）、Rubric `1,126/1,173`（+21）、总 Prompt `−30.5%`、重读已裁 `79→0`（[报告](https://github.com/MerkyorLynn/pi-live-compact/blob/main/docs/benchmark-pi-0.1.8.md)） |
| **[DSH Live Compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact)** | **DSH** (`>=0.2.0-rc.2 <0.3.0`，headless / 网页端 / 桌面端) | `v1.1.17` | 区分云端与本地路由、内置 Windows ACL 与多进程独占旋转锁、提供 `dsh-live-compact stats` 统计与国内镜像 | `dsh plugin --profile headless add dsh-live-compact@1.1.17` | 整题 `49/60`（持平）、Rubric `1,154/1,173`（+13）、总墙钟 `16,527.3 s`（−87.0 s）、58 刀切 `492.7k`（[报告](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/main/docs/benchmark-dsh-1.1.17.md)） |

> 注：两仓均为 WebUniverse 固定 20 题 × 3 模型（60 题 / 1,173 项），但 **Pi 采用 20 题单臂连续持久化会话**、**DSH 采用每题独立会话串行**，各自仅与对应原版宿主对照，不跨宿主直接比较绝对通过率。

Pi 自己的压缩要等到窗口快满，再调一次模型写摘要。这个扩展不替换那一次大压缩。它只在每轮结束时，按自适应护栏把已结束的旧长工具结果收成卡片。

## Billion Context 兼容

0.1.6 支持把新压缩交给 Billion，继续读取已有 Live Compact 卡片。适用条件、Pi 1.7.0 实装结果和复现步骤见[兼容说明](https://github.com/MerkyorLynn/pi-live-compact/blob/v0.1.6/docs/billion-compat-0.1.6.md)。

## 安装

```sh
pi install npm:pi-live-compact
```

试一次、不写入配置：

```sh
pi -e npm:pi-live-compact
```

也可以从 git 安装：

```sh
pi install git:github.com/MerkyorLynn/pi-live-compact
```

## 怎么切

1. 默认起切线为窗口的 25%，上限 4.8 万、下限 1000 token。`PI_LIVE_COMPACT_START` 支持绝对值 `20000` 或窗口百分比 `10%`。usage 或窗口未知时保留原文。
2. **自适应当前用户任务护栏**：高压放开线为 `min(floor(W × 0.85), max(startTokens, W − 24,576))`（如 `200K → 170k`、`1M → 850k`、`32K → 8k`）。低于该线时默认 `guardUserSpans = 1`，完整保护当前未结束任务，并在下一条用户消息的首个 `turn_end` 一次性清空上一已完结任务的合格长结果（避免 `1M` 大窗口下同任务误切与二次缓存失效）；达到高压线时自动放开 `guardUserSpans = 0` 并保留最近 3 个工具轮原文。显式设置 `PI_LIVE_COMPACT_GUARD_USER_SPANS` 或 `PI_LIVE_COMPACT_KEEP_ROUNDS` 始终优先；当步未读工具结果在模型首读前始终完整保留。
3. 更早的工具结果少于 1000 token 就跳过，不回头凑。
4. 同一工具轮里每个符合条件的长结果都可以切；`read` 不再阻塞旁边的 `bash` 或其它结果。
5. 卡片保留调用参数、开头、末尾摘录和原文取回方式，并保留图片块。普通 `read` 结果省略错误行摘录。标记「只留指针」的 3.2 万 token 阈值只影响措辞。每刀至少节省 200 个估算 token。
6. 失败结果默认保留原文。成功小切后以最新的 toolResult 卡片保护其左侧前缀。
7. 原生压缩成功后跳过下一次符合评估条件的轮，失败后继续评估。先前扩展已提交压缩草稿时，本次边界让路。压缩或分支摘要后，等投影出现 user 消息再评估。
8. 窗口快满时由 Pi 自己的压缩生成摘要。扩展独立收起已经结束的旧工具结果。

卡片开头是 `spine-checkpoint`。持久化会话在 `~/.pi/agent/live-compact/shadow/v3/` 下保存原始工具文本和带 SHA256 的元数据（支持无硬链文件系统的独占直写回退）。默认卡片给出备份路径和行数，可用内置 `read` 的 `offset` 与 `limit` 读取；启用 `PI_LIVE_COMPACT_RECALL=1` 时卡片省略宿主机绝对路径，改为引导 `live_compact_recall` 按 `toolCallId` 取回。已有 v2 记录仍可读。**持久化会话默认在备份不可用时拒切（fail-closed）**，需显式设 `PI_LIVE_COMPACT_REQUIRE_BACKUP=0` 才允许无备份切割；内存会话只在当前投影中切割、不落盘原文。同一目标的正文发生变化时拒切。卡片截断保持 UTF-16 代理对完整。`read` 卡片会提示底层文件可能已修改。

POSIX 上备份目录使用 `0700`，文件使用 `0600`。Windows 无 ACL 保护，请把备份放在可信用户目录下。空间不足时按目录修改时间淘汰非活动会话，保护本机 Pi 进程仍在使用的会话。如果活动会话已超过配额，会记录超限并在后续写入时重试。重新打开旧会话时，其卡片引用的文件可能已经被淘汰。

事件日志写到 `~/.pi/agent/live-compact/events.jsonl`。每轮记录 `pressureTokens` 与 `guardUserSpans`；每刀记录目标、工具名、备份状态、原文和卡片的估算 token，以及切点后的完整尾部长 token 估算（含文本、`toolCall.arguments` 与 `thinking`）。日志轮换保留当前文件和 `.1`。可用 Pi 的会话条目区分提案和已落地的 `context_edit`。

| 环境变量 | 默认 | 用法 |
| --- | ---: | --- |
| `PI_LIVE_COMPACT_START` | 自动（`min(48k, 25%)`） | 起切线，支持绝对 token 数（如 `20000`）或窗口百分比（如 `10%`） |
| `PI_LIVE_COMPACT_PRESSURE` | 自动（`min(85%, W−24576)`） | 自适应护栏的高压放开线，支持绝对 token 数或窗口百分比（如 `70%`） |
| `PI_LIVE_COMPACT_GUARD_USER_SPANS` | 自动（`<高压线=1 / ≥高压线=0`） | 显式保护最近 N 条 user span；设为 `0` 退回每轮保留 3 轮的旧策略 |
| `PI_LIVE_COMPACT_KEEP_ROUNDS` | 3（护栏下旧任务=0） | 高压/无护栏时保留的最近工具轮数；显式设置后同时作用于已完结旧任务 |
| `PI_LIVE_COMPACT_KEEP_TOKENS` | 0 | 保留区工具结果的文本 token 预算，0 为无限制。保留轮数大于 0 时至少保留最新轮 |
| `PI_LIVE_COMPACT_CHUNK_MIN` | 1000 | 普通结果的最小估算 token 数 |
| `PI_LIVE_COMPACT_REQUIRE_BACKUP` | 自动（持久化=1 / 内存=0） | 默认持久化会话无备份时拒切；设为 `0` 允许无备份切割，设为 `1` 强制所有会话要求备份 |
| `PI_LIVE_COMPACT_SHADOW` | 默认备份路径 | 指定一处私有备份目录 |
| `PI_LIVE_COMPACT_SHADOW_MAX_MB` | 512 | v2 和 v3 合计容量，以 MiB 计 |
| `PI_LIVE_COMPACT_LOG` | 默认日志路径 | 指定事件日志文件 |
| `PI_LIVE_COMPACT_LOG_MAX_KB` | 1024 | 单个日志文件的轮换阈值，以 KiB 计 |
| `PI_LIVE_COMPACT_CUT_FAILED` | 0 | 设为 1 后才考虑切失败结果，卡片含前 6 行、错误行和末 20 行 |
| `PI_LIVE_COMPACT_FAILED_MIN` | 4000 | 可切失败结果的最小估算 token 数 |
| `PI_LIVE_COMPACT_RECALL` | 0 | 设为 1 时注册 `live_compact_recall`，并隐藏卡片中的宿主机绝对备份路径 |
| `PI_LIVE_COMPACT_SETTLE_SWEEP` | 0 | 实验开关，设为 1 时在 agent 进入空闲前补评估一次 |

中文、日文假名和韩文按每字约 1.5 token 估算。失败结果的错误行超过 40 行或卡片超过 6000 字符时保留原文。

召回工具只查当前持久化会话，支持 `toolCallId` 加 1 起算的 `offset` / `limit`。每次至多返回 20,000 个 UTF-16 单元。长行截断时，保持 offset 和 limit 不变，用返回的 nextCharOffset 作为下一次的 charOffset，可完整拼回原文。`pattern` 支持关键词或 `/regex/flags`，默认最多找 20 条，显式上限为 100 条；每条命中附带最多 5 行 1 起算的 `matchLines`（含代理对安全预览与 `moreMatches` 标记），累计扫描字节上限为 `64 MiB`（超限返回 `scanTruncated: true` 与 `scannedBytes`）。工具按 SHA256 校验、跳过超过 8 MiB 的备份，并可回显位于系统临时目录下的 bash 完整输出路径。

`npm test` 运行离线单测。`npm run test:compat` 在 `.compat/` 缓存已发布的 Pi 1.5.2 和 1.7.0，验证真实宿主投影。无法获取或安装宿主包时会打印对应版本的跳过原因。

## 范围

DSH 的 Windows 权限、预设替换、服务商地址判断不在这个扩展里。Pi 窗口快满时的模型摘要仍由 Pi 自己做。
