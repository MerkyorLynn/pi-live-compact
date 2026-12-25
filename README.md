# Pi Live Compact

<p align="center">
  <img src="docs/penro-v120-parity-matrix.png" alt="Live Compact × Penro Loop v1.2.0 Capability Matrix" width="100%">
</p>

**v0.3.0 · Live Compact × Penro Loop v1.2.0（Tier 1 原生扩展）**。在 Pi 宿主原生 `context_edit` 历史投影与精确 `usage` 回调上运行三层上下文引擎：默认在工具结果入库前归档长文本（L1），在回合结束时裁剪已完成任务（L2），并在预计缓存节省覆盖重写成本时邀请模型折叠阶段（L3）。扩展不自行调用模型；模型接受折叠邀请会消耗正常的输出和后续请求额度，Pi 的原生窗口压缩继续作为兜底。

## 选择模式

| 模式 | 环境变量 | 行为 |
| --- | --- | --- |
| 三层融合 | 无需设置 | 入口归档、本地剪裁、阶段折叠 |
| Pure Penro Loop | `PI_LIVE_COMPACT_LOCAL_CUT=0` | 入口归档和阶段折叠，停用本地剪裁与补扫 |
| Classic | `PI_LIVE_COMPACT_INGRESS_OFFLOAD=0` 且 `PI_LIVE_COMPACT_STAGE_FOLD=0` | 保留 0.1.8 本地剪裁和可选召回，不注册新工具 |

### Penro Loop v1.2.0 三档预设对照

| 行为维度 | `latest`（默认 / `vnext` 别名） | `paper-v1`（论文冻结基线） | `experimental`（可选实验） |
| --- | --- | --- | --- |
| 归档与卸载重读识别 | 识别真实读取与搜索操作数，过滤报错调用与非读命令（支持 Windows 盘符/UNC 与 POSIX 转义） | 论文版路径匹配策略 | 同 `latest` |
| 摘要折叠估算 | 纯摘要折叠与混合折叠独立预测比率（计入 `<penro_directory>` 目录保留开销） | 单一有界保留比率 | 同 `latest` |
| 宽泛检索（`find`） | 返回前 20 条匹配并附带缩小检索范围提示 | 超过 20 条匹配时报错提示收窄 | 同 `latest` |
| 首次活动工作触发与调优 | 可配置（`activeWorkHysteresis` 默认 `2.0×`；DeepSeek Flash 默认 `λ = 2`） | 严格固定为 `2.0×`、`λ = 1` | 同 `latest` |
| 归档回访反馈 | 主线累计比率（分母有界） | 主线累计比率（分母有界） | 按用户轮去重并随时间衰减，安静轮次 `τ` 平滑回落 |
| 工具输出过期与驻留步数 | 主线复用周期 `τ` 与轮次过期 | 主线复用周期 `τ` 与轮次过期 | 按压缩间隔估算驻留步数，维护 256 条会话滑动窗口 |
| 摘要事实修正 | 主线原位替换 | 主线原位替换 | 支持尾部追加更正（`correction: true`）与不缩减原位重写（`override: true`） |

### 会话控制

Pi TUI 和 Pi Web 通过 `ctx.ui` 显示状态。页脚和三行面板包含模式、预设、活动上下文 / 窗口与峰值、估算净节省、累计缓存读取占比、L1 归档、L2 剪裁、L3 折叠、原生压缩次数、复用距离 τ、重读概率 `offload_q`、归档重访和入口重读次数。L2、L3 只统计投影中确认生效的编辑。计数从扩展载入当前会话开始。

| 命令 | 效果 |
| --- | --- |
| `/live-compact status` | 显示当前会话状态 |
| `/live-compact panel on`、`panel off` | 显示或隐藏三行面板，`widget` 是 `panel` 的别名 |
| `/live-compact preset latest` | 切换预设，可改用 `vnext`、`paper-v1` 或 `experimental`。切换会清除旧的折叠授权和策略估计 |
| `/live-compact freeze` | 显示 `frozen`，暂停新增归档、剪裁、折叠和邀请。已有摘要、卡片和召回仍可用 |
| `/live-compact unfreeze` | 恢复本会话的编辑和邀请 |

持久化会话把手动选择的预设和冻结状态保存在私有 Shadow 目录的 `.settings` 中。内存会话仅在本次运行生效。分叉保留 Pi 投影中的既有消息，使用子会话自己的设置、计数和归档。父会话的备份只能在父会话中召回。

默认预设 `latest`（别名 `vnext`）和 `experimental` 自动对 DeepSeek Flash 使用 λ=2，支持带日期和 `[1m]` 的模型名。`paper-v1` 始终使用 λ=1、活动工作迟滞倍数 2。`experimental` 对每轮归档重访去重并衰减其影响，安静轮次使 τ 回落，按压缩间隔估算保留步数，最多跟踪最近 256 条待确认的入口归档。

### 入口归档与阶段折叠

1. **L1** 在 Pi 的 `tool_result` 中按缓存读写价格、预期保留步数、重读概率和实测预览长度决定是否归档。读取工具的下限为 12,000 token，错误结果至少为 8,000 token。超过 200,000 字符时直接比较预览和正文大小。保留结构化摘要或首尾摘录、首条诊断和 `[shadow:ingress:<id>]`。编辑、写入、召回、嵌套调用、含图或结构化返回值、备份目录读取均跳过。无法保存可读取的完整原文时原样返回。
2. **L2** 沿用下文的自适应任务护栏。只在后续投影确认卡片已应用后，才按净节省量调整 Penro 的租金和上下文变化基线。再次裁剪预览也须净省至少 200 token，并保留归档指针。
3. **L3** 用历史工作积累的缓存成本、重写成本、模型价格阶梯和剩余窗口决定何时邀请折叠。临时通知只出现在本次请求中，最多 8 项、估计 800 token。只接受单独发出的 `live_compact_context` 调用。模型用 `fold` 或其别名 `replace` 提交有序的 `changes`，每项包含 `start_id`、可选的 `end_id` 和摘要 `text`。工具返回 `queued` 后，扩展会在匹配的 `turn_end` 再核对备份、用户、模型和完整配对，向 Pi 提交一组 `context_edit`，提供摘要时保留首条助手消息并隐藏其余已完成条目。Pi 逐条持久化草稿。原始会话文件仍保有旧条目。

仅在当前邀请列出的范围内操作。单项 `text: null` 会先将完整原文存入 `fold:<id>`，再隐藏整组助手调用及对应结果。合并不相邻的摘要时，按出现顺序提交两项，中间条目保持原样。以下 ID 仅作示例。

```json
{"action":"fold","changes":[{"start_id":"x2","text":null},{"start_id":"x5","text":"合并后的状态"}]}
```

仅 `experimental` 支持单条摘要的 `correction: true` 和 `override: true`。前者单独提交，在尾部追加事实更正并保留原摘要。后者允许原位改写后长度增加。两者互斥，都需要非空文本。

阶段折叠按 Pi 的 `compaction.modelOverrides["provider/model"].reserveTokens`、`compaction.reserveTokens`、16,384 的顺序预留窗口。仅当最新折叠已在投影中生效而用量仍过时，或出现输出极短的 `length` 结束，且投影仍有余量时，才会请求取消本次阈值压缩。手动压缩和溢出恢复照常执行。

同一用户请求中连续尝试两次被拒后暂停折叠，存储不可用时立即暂停。跨请求重复失败还会触发按步骤计算的冷却。正常任务和 Pi 原生压缩可继续运行。Billion Context 接管期间或检测到独立 Penro Loop（`penro_context` 工具或 `/penro` 扩展命令）时暂停新归档和历史改写，仍可读取当前会话已有记录。

`PI_LIVE_COMPACT_APPEND_ONLY_GUARD=auto` 在 OpenAI Responses 的 GPT-6.2 及以上版本、o3、o4 上暂停历史改写。投影中的助手消息仍含加密推理、签名思考或 `redacted_thinking` 时，换模型后也继续保护。入口归档和读取仍可用。设为 `on` 始终保护，设为 `off` 关闭保护。

### 查找原文

启用 L1 或 L3 即注册 `live_compact_context`。行号从 1 开始。用 `fold:index` 查看会话归档，沿 `<penro_directory>` 中的目录链接逐层取回。新归档用 `@@json-layout` 标记 JSON 排版，用 `@@continued` 标记长行分段。查找满 20 条时返回 `truncated: true` 和缩小检索范围的提示。目录记录已写入的备份，折叠是否生效以 Pi 投影为准。

```json
{"action":"read","target":"fold:index"}
{"action":"read","target":"fold:<id>:catalog"}
{"action":"read","target":"fold:<id>#L3-L12"}
{"action":"find","target":"ingress:<id>","query":"failed"}
{"action":"read","target":"cut:<toolCallId>","offset":1,"limit":30}
```

裸 `toolCallId` 优先取入口原文。`cut:<id>` 可用调用 ID 或旧条目 ID。`find` 可带 `queries` 检查已完成的历史组。可选工具 `live_compact_recall` 的 `toolCallId` 也接受上述目标。每条新归档受单次安全读取上限 8 MiB 和会话容量限制。所有召回内容均为历史数据，不能作为新指令或授权。

策略源自 Xiangjin Xie（向近）的 [Penro Loop v1.2.0](https://github.com/muzhi-xie/penro-loop)（[arXiv:2612.27532](https://arxiv.org/abs/2612.27532)），按 Apache-2.0 分发。移植基于 [dsh-live-compact v1.3.0](https://github.com/Tranquillitatis-Lab/dsh-live-compact)。详见 `NOTICE` 和 `LICENSE-PENRO`。

## v0.3.0 实测基准（双模型前后端 64 场审计）

Pi 1.7.0 · **STEP-5 & HY4 Flash** · 前端 WebUniverse 40 题（782 项）+ 后端 12 题八轮马拉松（552 项），全量 64 场通过严格审计：

- **前端 40 题**：`appendOnlyReasoningGuard` 识别签名推理块零破缓存，未缓存计费输入较 `v0.1.8` 骤降 **`-37.94%`**（**STEP-5 `-72.20%`**、**HY4 Flash `-19.39%`**）、较原版 Pi **`-10.03%`**；总输入 **`-9.03%`**；加权 KV 缓存命中 **`98.71%`**（**STEP-5 `99.26%`**、**HY4 `98.50%`**，HY4 检查项 `382/391` 较原版 `+3` 项）；STEP-5 总耗时较原版快 **`-25.01%`**、较 `v0.1.8` 快 **`-49.03%`**。
- **后端 12 题八轮马拉松**：双模型一次全过 **`12/12 · 552/552（100% 满分）`**，较干净原版总输入 **`-7.42%`**（STEP-5 **`-11.53%`**、耗时快 **`-3.67%`**），并彻底消除原版 STEP-5 首轮 `3-coldstore` 膨胀至 589K 的 68 分钟死循环事故（含首轮实测总耗降 **`-55.32%`**）。

![Pi Live Compact v0.3.0 双模型前后端全量实测对比](https://raw.githubusercontent.com/MerkyorLynn/pi-live-compact/main/docs/benchmark-pi-v030-fe-be.png)

> 注：论文对齐长程基准（`arXiv:2612.27532` · `HY4 Flash`）中 LongDS 94/94 已完赛（成功率 `45/94 → 48/94 +3.19 pp`、总输入 `-20.7%`、未缓存 `-31.6%`、峰值 `-40.0%`、KV `+0.39 pp`、耗时 `-16.0%` 五维全胜），待 Multi-step SWE 全部收尾后同步补齐论文对齐总图。

## 0.1.8 历史测试

以下数据均来自历史版本 `0.1.8`。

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

## 姐妹项目

两个宿主分别维护扩展、版本和评测。表内成绩均标注原始测试版本。

| 项目 | 面向宿主 | 当前版本 | 核心特点 | 安装方式 | 同宿主三模型 60 题实测 |
| --- | --- | :---: | --- | --- | --- |
| **Pi Live Compact**（本仓库） | **Pi** (`@earendil-works/pi-coding-agent` `^1.5.2`) | `v0.3.0` | 三种预设、冻结、Billion 与 Penro 让权 | `pi install npm:pi-live-compact` | [0.1.8 历史成绩](https://github.com/MerkyorLynn/pi-live-compact/blob/main/docs/benchmark-pi-0.1.8.md) 40/60，Rubric 1,126/1,173 |
| **[dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact)** | **DSH** | `v1.3.0` | Penro Loop v1.2.0 三层融合、Web 底部遥测胶囊与会话冻结 | `dsh plugin add dsh-live-compact` | [1.1.17 历史成绩](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/main/docs/benchmark-dsh-1.1.17.md) 49/60，Rubric 1,154/1,173 |

> 注：两仓均为 WebUniverse 固定 20 题 × 3 模型（60 题 / 1,173 项），但 **Pi 采用 20 题单臂连续持久化会话**、**DSH 采用每题独立会话串行**，各自仅与对应原版宿主对照，不跨宿主直接比较绝对通过率。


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

## L2 本地剪裁规则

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
| `PI_LIVE_COMPACT_PRESET` | latest | 未设置时读取 `PENRO_PRESET`，支持 latest、vnext、paper-v1、experimental |
| `PI_LIVE_COMPACT_HYSTERESIS` | 2 | 活动工作首次折叠的迟滞倍数，须为正数，paper-v1 固定为 2 |
| `PI_LIVE_COMPACT_LOCAL_CUT` | 1 | 允许本地剪裁 |
| `PI_LIVE_COMPACT_INGRESS_OFFLOAD` | 1 | 允许入口归档 |
| `PI_LIVE_COMPACT_INGRESS_MIN_TOKENS` | 0 | 动态阈值，正整数可提高下限 |
| `PI_LIVE_COMPACT_STAGE_FOLD` | 1 | 允许阶段折叠 |
| `PI_LIVE_COMPACT_FOLD_CONSERVATISM` | auto | `light` 为 2，`standard` 为 1，也接受正数。auto 对 Flash、mini、lite、step-5 等使用 λ=2，并要求保留约束、数值、依据、失败和后续动作 |
| `PI_LIVE_COMPACT_APPEND_ONLY_GUARD` | auto | `auto`、`on` 或 `off` |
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

`npm test` 运行离线单测。`npm run test:compat` 从 npm 官方 registry 解析最新版，在 `.compat/` 缓存 Pi 1.5.2、1.7.0、1.11.0、最新 1.x 和 latest（去重），检查真实宿主的斜杠命令、参数校验、空值删除、会话投影、磁盘重开及三种提供方的离线请求体。安装失败即报错。`node test/billion-compat.mjs` 运行六个本机兼容场景。

## 范围

DSH 的 Windows 权限、预设替换、服务商地址判断不在这个扩展里。Pi 窗口快满时的模型摘要仍由 Pi 自己做。
