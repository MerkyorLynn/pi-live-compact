# Pi Live Compact

<p align="center">
  <img src="docs/penro-v121-parity-matrix.png" alt="Live Compact × Penro Loop v1.2.1 跨四仓能力对齐矩阵" width="100%">
</p>

[English](README.en.md)

**v0.4.2 · P0 热修复（2027-01-01）** 取消流式回复（Esc/Ctrl-C）、回合超时或出错时，Pi 可能留下带有未执行 `toolCall` 的助手消息（`stopReason: "aborted"` 或 `"error"`）。此前，`soloCall()` 会因此拒绝该会话中此后所有单独的 `live_compact_context fold` 调用，报错 `Fold must be called alone`。现在配对检查会跳过这些消息，且它们仍为 `complete: false`，避免 Pi 的 `transformMessages` 连同消息一起移除折叠检查点。

**L3 成为主语义引擎，L2 转为高压时的无损兜底。** Pi Live Compact 通过 Pi 原生 `context_edit` 和 `usage` 回调管理上下文。L1 在工具结果入库前归档长文本，L3 邀请模型总结已完成的阶段，L2 在压力升高时把旧工具结果收为可取回原文的卡片。

- **全面对齐 Penro Loop v1.2.1**。`latest` 跨轮累计 `archiveMisses`，归档重访越多，折叠越谨慎。`resolvePiReserveTokens` 优先使用 Pi 的实时 `compaction` 设置，只有在实时设置不可用时才从磁盘读取并合并 `modelOverrides`。持久化会话在 `/reload` 后从 `counters.json`（上限 64 KiB）恢复累计值。`live_compact_context` 统一按读写方向校验参数，防止混用 `queries` 和 `changes`。
- **L3 优先，L2 自适应启动**。混合模式根据可用窗口和 L3 状态设定起切线。低压时默认保护最近 2 个用户回合。单调保留规则修复了 48K 起切时的反转，压力上升不会让可剪裁的历史反而变少。L2 ↔ L3 双向冷却，常规剪裁为 L3 让路，让模型看到完整原文再总结。
- **本地、零价与包月模型不再累计虚构的云端缓存租金**。`PI_LIVE_COMPACT_BILLING_MODE` 选择计费模式，`PI_LIVE_COMPACT_USABLE_WINDOW` 限定可用窗口。`local` 和 `flat` 采用 `rentCost: () => 0`，L1 按 `LOCAL_COMPUTE_RATES = [10, 1, 25]` 评估计算成本。只在窗口紧急时邀请折叠，避免因价格误判过早改写缓存前缀，保护首字延迟（TTFT）和准确率。

扩展不自行调用模型。模型接受折叠邀请会消耗正常的输出和后续请求额度。Pi 仍负责原生窗口压缩。

## v0.4.2 论文 §4.2 原生 1M 全量实测（Penro Loop v1.2.1 + P0 修复 · DeepSeek-V4.1-Flash · K3.2 Flash 终判）

对齐 **`arXiv:2612.27532` §4.2 Table 3**，Pi 1.7.0 + **DeepSeek-V4.1-Flash**（原生 `1,000K` 窗口、实价计量 `known_cloud`）完成「Stock 原版 vs `v0.4.2`」同窗配对全量实测（`React-8` 官方 Playwright + Vitest 核验；`LongDS-145` 统一由 **Kimi Code `K3.2 Flash` (`temp=1`)** 同口径 XML 终判；原始结构化数据见 [`docs/benchmark-pi-v042-1m.json`](docs/benchmark-pi-v042-1m.json)）：

- **Multi-step SWE React-8 精度领先 `+5.50pp` + 峰值直降 `−37.3%`**：严格满分 **`0/8 → 2/8`（`S4 & S5` 连满 100%）**，`S1–S7` 全线 `≥ 95.5%`（前 7 阶均分 **`98.20%`** vs 原版 `92.04%`），8 阶均分 **`87.76%`**（vs 原版 `82.26%`）；S5 触发 `L3=4` 后水位从 `616.1K` 直降至 **`172.8K (−72%)`**，总输入 **`186.67M → 160.79M (−13.9%，省 2,588 万 Token)`**，端到端狂快 **37.4 分钟（`5,729.2s → 3,487.7s, −39.1%`）**，**`0` 原生大压缩**（原版 1 次）。
- **LongDS-145 零误拒稳定运转**：P0 修复后全集 `L3=18` 次（LongDS `12` 次 + SWE `6` 次）**`0` 次** `Fold must be called alone` 锁死；LongDS-145 **`73/145`**（较 `v0.4.0` 的 `63/145` 回升 **`+10 题`**，其中 `football 31/42` 反超原版 `29/42`），KV **`98.72%`**，耗时 `4,313.3s` 略快于原版 `4,334.4s`；全集端到端快 **37.7 分钟（`−22.5%`）**。

![Pi Live Compact v0.4.2 原生 1M 论文 §4.2 基准全量实测](docs/benchmark-pi-v042-ds41flash-1m.png)

<details>
<summary>历史版本基准 · v0.4.0（DS-V4.1-Flash 1M 实价/零成本）、v0.3.4（DS-V4.1-Flash 1M）、v0.3.3（model-a 1M &amp; 275K 双轨 612 轮）与 v0.3.0（前后端 64 场 &amp; HY4 Flash 1M 206 场）</summary>

### v0.4.0 论文 §4.2 原生 1M 全量实测（DeepSeek-V4.1-Flash · K3.2 Flash 终判）

原始结构化数据见 [`docs/benchmark-pi-v040-1m.json`](docs/benchmark-pi-v040-1m.json)：

- **React-8 SWE（实价计量 `known_cloud`）**：8 阶连续均分 `98.88% (+16.62 pp vs 原版)`，终局 `S8 13.76% → 94.35%`，总输入 `−6.8%`、峰值 `542.8K (−44.8%)`、`0` 原生压缩；零成本 `flat` 组（`rentCost: () => 0`）连斩 `S4–S8` 连续 `5/8` 满分。
- **LongDS-145（实价计量）**：`63/145`（`L1=21 / L2=0 / L3=32 / 0 原生压缩`），KV `99.32%`，峰值 `605.5K (−38.4%)`，未缓存 `2.17M`（低于原版）。

### v0.3.4 论文 §4.2 原生 1M 全量实测（DeepSeek-V4.1-Flash · 306/306 完赛）

对齐 **`arXiv:2612.27532` §4.2 Table 3**，Pi 1.7.0 + **DeepSeek-V4.1-Flash** 在 **原生 1,000K 窗口** 下完成完整 306 轮对比实测（`Multi-step SWE React-8` 16 阶段官方 Playwright + Vitest 实测打分 + `LongDS-145` 290 轮独立零温裁判 `GLM-5.3 Flash (temp=0)` XML 终判）：

- **Multi-step SWE React-8 全阶段碾压原版**：严格二值全通率 **`0/8 → 4/8 (+50.0 pp)`**（`S1–S4` 连续 4 阶 `100%` 满分，`S5–S7` 均 `97.62%`，`8/8` 阶段全线胜出）；连续均分 **`82.26% → 88.39% (+6.13 pp)`**；总输入 **`186.67M → 135.02M (-27.7%，省 51.65M)`**；峰值上下文 **`982.5K → 385.1K (-60.8%)`**；原生有损大压缩 **`1 → 0 (-100%)`**（仅触发 `L3=14`）。
- **LongDS-145 零原生大压缩稳控与诚实披露**：原生有损大压缩 **`1 → 0 (-100%)`**，峰值 **`983.6K → 850.2K (-13.6%)`** 并在第 120 轮由 `L2+L3` 平滑回落至 `623K`（`KV 98.20%`）；合并双赛道 306 轮总输入 **`401.21M → 369.83M (-7.8%，净省 31.38M)`**。准确率 `86/145 (59.31%) → 79/145 (54.48%, -4.83 pp)`，其中 `5` 题差值发生在首个项目 `food`（前 33 轮 L2/L3 尚未触发前），中段 `football` 反超至 **`32/42 (76.2%)`**。

![Pi Live Compact v0.3.4 原生 1M 论文 §4.2 基准全量实测](docs/benchmark-pi-v034-ds41flash-1m.png)

### v0.3.3 论文 §4.2 双轨实测（model-a · 原生 1M & 275K · 612 轮终判）

对齐 **`arXiv:2612.27532` §4.2 Table 3**，Pi 1.7.0 + **model-a** 测试 **原生 1M** 与 **275K 对齐**双轨（`LongDS-145` 580 轮由独立零温裁判 `GLM-5.3 Flash (temp=0)` XML 终判 + `React-8` 32 阶段官方 Playwright/Vitest 连续评分，合计 **612/612** 轮有终判记录，含超时）：

- **原生 1M · LongDS-145 准确率近翻倍**：`40/145 (27.59%) → 72/145 (49.66%, +22.07 pp / +32 题净胜)`，`food 18→19`、`football 7→24`、`earthquakes 10→18`、`movies 5→11` 四大项目全线净胜；全程仅 `L1=2 / L2=50 / L3=0`、**`0` 次原生大压缩**、**KV 命中 `99.53%`** 直达 `960K` 峰值。
- **275K 对齐 · LongDS-145 同样大幅胜出**：`54/145 (37.24%) → 66/145 (45.52%, +8.28 pp / +12 题净胜)`，其中 `earthquakes` 从 `6/36` 跃升至 `20/36 (+38.9 pp)`。
- **React-8 回归与超时**。原生 `1M` 下，`S5–S8` 四个阶段得分均超过原版（`88.6%`、`91.4%`、`67.1%`、`72.9%`），但 `S1–S4` 均达到 3,600 秒超时上限，均分从 `68.61%` 降至 `45.71%`。`275K` 下，`S2/S3/S8` 超时，均分从 `94.82%` 降至 `57.36%`。同一窗口下的 LongDS-145 触发了 651 次 L3 折叠。以上均为 `v0.3.3` 数据。

[Pi Live Compact v0.3.3 原生 1M & 275K 论文 §4.2 基准全量实测](docs/benchmark-pi-historical.md#033)

### 前后端双模型实测（v0.3.0 · 64 场全量完赛）

Pi 1.7.0 · **model-a & HY4 Flash** · 前端 WebUniverse 40 题（782 项）+ 后端 12 题八轮马拉松（552 项），全量 64 场通过严格审计：

- **前端 40 题**：`appendOnlyReasoningGuard` 识别签名推理块零破缓存，未缓存计费输入较 `v0.1.8` 骤降 **`-37.94%`**（**model-a `-72.20%`**、**HY4 Flash `-19.39%`**）、较原版 Pi **`-10.03%`**；总输入 **`-9.03%`**；加权 KV 缓存命中 **`98.71%`**（**model-a `99.26%`**、**HY4 `98.50%`**，HY4 检查项 `382/391` 较原版 `+3` 项）；model-a 总耗时较原版快 **`-25.01%`**、较 `v0.1.8` 快 **`-49.03%`**。
- **后端 12 题八轮马拉松**：双模型一次全过 **`12/12 · 552/552（100% 满分）`**，较干净原版总输入 **`-7.42%`**（model-a **`-11.53%`**、耗时快 **`-3.67%`**），并彻底消除原版 model-a 首轮 `3-coldstore` 膨胀至 589K 的 68 分钟死循环事故（含首轮实测总耗降 **`-55.32%`**）。

[Pi Live Compact v0.3.0 双模型前后端全量实测对比](docs/benchmark-pi-historical.md#030)

### v0.3.0 论文对齐长程基准（HY4 Flash 1M · 206 场）

- **论文对齐长程基准（`arXiv:2612.27532` · HY4 Flash `1M` · 206/206 终判）**：**LongDS 94 轮**准确率 **`45/94 → 48/94（+3.19 pp）`**、总输入 **`-20.73%`**、未缓存 **`-31.55%`**、峰值 **`-40.03%`**、KV 命中 **`97.55%（+0.39 pp）`**、耗时 **`-16.04%`**；**Multi-step SWE 9 阶段**（严格 1.0 二值门禁双方均 `0/9`）总输入 **`-25.19%`**、未缓存 **`-36.37%`**、峰值 **`-15.42%`**、KV **`98.58%`**；合并 206 场总输入 **`-24.28%`**、未缓存 **`-34.91%`**、KV **`98.36%`**、耗时 `+0.60%`。（诚实口径注：HY4 Flash `1M` 通道携带上游受保护推理签名，触发 `1,108` 次 `protected-replay` 自动防破缓存护栏且 1M 窗口未达 L1 卸载线，L1/L2/L3 均 `0`，该组数据验证零破缓存护栏的零回退稳定性，含单次采样波动。）

![Pi Live Compact v0.3.0 论文对齐长程基准实测](docs/benchmark-pi-v030-paper-swe-longds.png)

</details>

## 选择模式

| 模式 | 环境变量 | 行为 |
| --- | --- | --- |
| 三层融合 | 无需设置 | 入口归档、本地剪裁、阶段折叠 |
| Pure Penro Loop | `PI_LIVE_COMPACT_LOCAL_CUT=0` | 入口归档和阶段折叠，停用本地剪裁与补扫 |
| Classic | `PI_LIVE_COMPACT_INGRESS_OFFLOAD=0` 且 `PI_LIVE_COMPACT_STAGE_FOLD=0` | 使用本地剪裁和可选召回，不注册新工具 |

### Penro Loop v1.2.1 三档预设对照

| 行为维度 | `latest`（默认 / `vnext` 别名） | `paper-v1`（论文冻结基线） | `experimental`（可选实验） |
| --- | --- | --- | --- |
| 归档与卸载重读识别 | 识别真实读取与搜索操作数，过滤报错调用与非读命令（支持 Windows 盘符/UNC 与 POSIX 转义） | 论文版路径匹配策略 | 同 `latest` |
| 摘要折叠估算 | 纯摘要折叠与混合折叠独立预测比率（计入 `<penro_directory>` 目录保留开销） | 单一有界保留比率 | 同 `latest` |
| 宽泛检索（`find`） | 返回前 20 条匹配并附带缩小检索范围提示 | 超过 20 条匹配时报错提示收窄 | 同 `latest` |
| 首次活动工作触发与调优 | 可配置（`activeWorkHysteresis` 默认 `2.0×`；DeepSeek Flash 默认 `λ = 2`） | 严格固定为 `2.0×`、`λ = 1` | 同 `latest` |
| 归档回访反馈 | 每个用户轮次按来源去重，跨轮累计 | 主线累计比率（分母有界） | 按用户轮去重并随时间衰减，安静轮次 `τ` 平滑回落 |
| 工具输出过期与驻留步数 | 主线复用周期 `τ` 与轮次过期 | 主线复用周期 `τ` 与轮次过期 | 按压缩间隔估算驻留步数，维护 256 条会话滑动窗口 |
| 摘要事实修正 | 主线原位替换 | 主线原位替换 | 支持尾部追加更正（`correction: true`）与不缩减原位重写（`override: true`） |

### 会话控制

Pi TUI 和 Pi Web 通过 `ctx.ui` 显示状态。页脚和三行面板包含模式、预设、活动上下文 / 窗口与峰值、估算净节省、累计缓存读取占比、L1 归档、L2 剪裁、L3 折叠、原生压缩次数、复用距离 τ、重读概率 `offload_q`、归档重访和入口重读次数。L2、L3 只统计投影中确认生效的编辑。持久化会话在私有 Shadow 目录的 `counters.json` 中保存净节省、L1 归档数、L2 剪裁数、L3 折叠范围数与调用数、原生压缩次数。`/reload` 恢复这些累计值。峰值、缓存命中率和策略估计从本次载入开始。

| 命令 | 效果 |
| --- | --- |
| `/live-compact status`、`/live-compact help` | 查看会话状态或命令用法，两者都显示当前的 `statusbar` 开关 |
| `/live-compact statusbar off`、`/live-compact statusbar on` | 立即隐藏或恢复底部单行状态栏，`status-bar` 是 `statusbar` 的别名 |
| `/live-compact panel on`、`panel off` | 显示或隐藏三行面板，`widget` 是 `panel` 的别名 |
| `/live-compact preset latest` | 切换预设，可改用 `vnext`、`paper-v1` 或 `experimental`。切换会清除旧的折叠授权和策略估计 |
| `/live-compact freeze` | 显示 `frozen`，暂停新增归档、剪裁、折叠和邀请。已有摘要、卡片和召回仍可用 |
| `/live-compact unfreeze` | 解除冻结，会话仍须处于启用状态 |
| `/live-compact disable`、`/live-compact enable` | 关闭或启用当前会话的 L1、L2、L3 和折叠邀请。已有归档仍可读，冻结状态和全局默认值保持不变 |

底部单行状态栏默认显示。启动 Pi 前设置 `PI_LIVE_COMPACT_STATUS=0`（也接受 `false` 或 `off`）可默认隐藏。用 `/live-compact statusbar on|off` 或 `/live-compact status-bar on|off` 可在当前会话覆盖环境设置。状态栏和三行面板独立开关，隐藏任一项都不影响压缩和命令。

持久化会话把手动选择的预设、启用和冻结状态、状态栏和面板开关保存在私有 Shadow 目录的 `.settings` 中。内存会话仅在本次运行生效。分叉保留 Pi 投影中的既有消息，使用子会话自己的设置、计数和归档。父会话的备份只能在父会话中召回。

默认预设 `latest`（别名 `vnext`）和 `experimental` 自动对 DeepSeek Flash 使用 λ=2，支持带日期和 `[1m]` 的模型名。`paper-v1` 始终使用 λ=1、活动工作迟滞倍数 2。`experimental` 对每轮归档重访去重并衰减其影响，安静轮次使 τ 回落，按压缩间隔估算保留步数，最多跟踪最近 256 条待确认的入口归档。

`latest` 在每个用户轮次只统计同一归档的首次有效重读。分页、别名、目录、空页和无匹配的 `find` 不会重复抬高重读概率。重访次数跨轮累计。仅 `experimental` 对反馈做 0.9 倍衰减，在没有重访的轮次让 τ 向基线回落。

### 入口归档与阶段折叠

1. **L1** 在 Pi 的 `tool_result` 中按缓存读写价格、预期保留步数、重读概率和实测预览长度决定是否归档。读取工具的下限为 12,000 token，错误结果至少为 8,000 token。超过 200,000 字符时直接比较预览和正文大小。保留结构化摘要或首尾摘录、首条诊断和 `[shadow:ingress:<id>]`。编辑、写入、召回、嵌套调用、含图或结构化返回值、备份目录读取均跳过。无法保存可读取的完整原文时原样返回。
2. **L2** 沿用下文的自适应任务护栏。只在后续投影确认卡片已应用后，才按净节省量调整 Penro 的租金和上下文变化基线。再次裁剪预览也须净省至少 200 token，并保留归档指针。
3. **L3** 用历史工作积累的缓存成本、重写成本、模型价格阶梯和剩余窗口决定何时邀请折叠。临时通知只出现在本次请求中，普通邀请最多 4 个区块，窗口紧急或接近价格阶梯时最多 8 个，估计不超过 800 token。只接受单独发出的 `live_compact_context` 调用。模型用 `fold` 或其别名 `replace` 提交有序的 `changes`，省略 `queries`。每项包含 `start_id`、可选的 `end_id` 和摘要 `text`。工具返回 `queued` 后，扩展会在匹配的 `turn_end` 再核对备份、用户、模型和完整配对，向 Pi 提交一组 `context_edit`，提供摘要时保留首条助手消息并隐藏其余已完成条目。Pi 逐条持久化草稿。原始会话文件仍保有旧条目。

范围 `A..B` 对应 `{"start_id":"A","end_id":"B"}`，包含两端。单项只填 `start_id`，省略 `end_id`。省略 `end_id` 时也可把范围写成 `"start_id":"A..B"`。每个区块包含同一用户回合内所有连续、同类型且已获授权的组，包括两端之间未逐一显示的 ID。建议每个区块只写一条摘要。不同区块分开提交，避开受保护的尾部。跨界时，工具会指出阻挡组的 ID、原因及拆分方法。

L3 用实际目录估算摘要开销。每条归档按 UTF-8 JSON 计量，上限为 8 MiB，超限时按完整组拆分。单组超限则保留原文并记录 `fold_excluded`。实验预设只允许修订时，逐条显示摘要 ID。合并时若显式删除旧条目，已完成工作、当前工作和摘要各自只能指定一个接收方，归档链接与节省量只计入同类接收方。

同一步、同一投影内刷新用量会复用原决定。忽略邀请后仍累计缓存成本，普通邀请依次暂停 8、16、32 次请求，之后上限为 32 次。即使忽略普通邀请后窗口立即变紧，紧急邀请也要等待 4 次请求。单独调用 `find` 成功后照常计入退避，原授权可静默沿用一步。新用户回合、已确认的折叠或 Pi 原生压缩会清零忽略次数。

折叠被拒（包括参数校验失败）后，最多立即补发一次邀请，只允许重试内容未变且仍获授权的组。同一用户回合连续两次被拒后，本回合暂停折叠。第二次失败的步骤结束后若立即进入新用户回合，仍需等待 7 次请求。

Pi 确认 L3 折叠或 L2 剪裁后，分别暂停普通邀请和缓存成本累计 8 步或 4 步。持有 L3 授权或刚完成折叠的 4 步内，非紧急 L2 暂停。紧急邀请提前到来时，扣除摘要和维护调用及其结果后，预计至少要净省 256 token。仅含维护调用的交互无法触发新折叠。Pi 原生压缩独立于这些计时。相邻摘要可通过一次显式折叠合并。读取上下文时保留原消息边界，避免追加新摘要时改写已有缓存前缀。

单项 `text: null` 会先将完整原文存入 `fold:<id>`，再隐藏整组助手调用及对应结果。合并不相邻的摘要时，按出现顺序提交两项，中间条目保持原样。以下 ID 仅作示例。

```json
{"action":"fold","changes":[{"start_id":"x2","text":null},{"start_id":"x5","text":"合并后的状态"}]}
```

仅 `experimental` 支持单条摘要的 `correction: true` 和 `override: true`。前者单独提交，在尾部追加事实更正并保留原摘要。后者允许原位改写后长度增加。两者互斥，都需要非空文本。

阶段折叠按 Pi 的 `compaction.modelOverrides["provider/model"].reserveTokens`、`compaction.reserveTokens`、16,384 的顺序预留窗口。仅当最新折叠已在投影中生效而用量仍过时，或出现输出极短的 `length` 结束，且投影仍有余量时，才会请求取消本次阈值压缩。手动压缩和溢出恢复照常执行。

存储不可用时立即暂停折叠。跨请求重复失败还会延长冷却。正常任务和 Pi 原生压缩可继续运行。Billion Context 接管期间或检测到独立 Penro Loop（`penro_context` 工具或 `/penro` 扩展命令）时暂停新归档和历史改写，仍可读取当前会话已有记录。

`PI_LIVE_COMPACT_APPEND_ONLY_GUARD=auto` 在 OpenAI Responses 的 GPT-6.2 及以上版本、o3、o4 上暂停历史改写。投影中的助手消息仍含加密推理、签名思考或 `redacted_thinking` 时，换模型后也继续保护。同时识别 pi-ai 的工具调用签名和对齐的回放元数据。保护中途生效时，已投影的剪裁仍计入统计。入口归档和读取仍可用。设为 `on` 始终保护，设为 `off` 关闭保护。

在 `latest` 下，若保护限制了历史改写，成功的命令或搜索返回单段纯文本，且原文将触及 Pi 自动压缩线（窗口减去预留量），L1 可提前归档。完整预览必须能留在线内，并满足最小长度和节省要求。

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

策略源自 Xiangjin Xie（向近）的 [Penro Loop v1.2.1](https://github.com/muzhi-xie/penro-loop)（[arXiv:2612.27532](https://arxiv.org/abs/2612.27532)），按 Apache-2.0 分发。移植基于 [dsh-live-compact v1.3.0](https://github.com/Tranquillitatis-Lab/dsh-live-compact)，本版同步 v1.3.1 的五项社区改进。详见 `NOTICE` 和 `LICENSE-PENRO`。

<details>
<summary>历史版本测试归档 · v0.1.8 / v0.1.4（已由上方 v0.3.0 实测替代）</summary>

以下数据均来自历史版本 `0.1.8`（[0.1.8 三模型对照表](docs/benchmark-pi-0.1.8.md)）。

Pi 1.7.0 上，**HY4 Flash (`1M`)**、**GLM‑5.3 Flash (`200K`)** 与 **model-a (`1M`)** 以相同题序、夹具和锁定评分器各完成 20 道 WebUniverse（合计 **60 题 / 1,173 项 Rubric**，单臂连续持久化会话，全部 `60/60 clean`，`124/124` 份 v3 备份逐字节校验通过）：

- **三模型合计（60 题）**：**0.1.8（自适应任务护栏）**整题 **`40/60 (66.7%)`**（较原版 Pi `38/60` **`+2`**，与 `0.1.7` 持平）、Rubric **`1,126/1,173 (96.0%)`**（较原版 **`+21`**、较 `0.1.7` **`+10`**）、Reward **`57.4244`**（**`+0.9254` vs 原版 / `+0.4333` vs `0.1.7`**）；总 Prompt token **`146.5M`**（**`−30.5%` / `−46.7%`**），总输出 **`575.9k`**（**`−16.6%` / `−35.5%`**），总调用 **`990`** 步（**`−6.6%` / `−26.5%`**）；同任务重读已裁文件 **`79 → 0`**，同任务小切 **`204 → 2`**，批次数 **`152 → 54`**，总墙钟较 `0.1.7` 快 **`7.1%`（`−967.3 s`）**。
- **HY4 Flash (`1M`)**：**`17/20 (85.0%)`**（**`+2` vs 原版 / `+2` vs `0.1.7`**）、**`386/391 (98.7%)`**（**`+7` vs 原版 / `+11` vs `0.1.7`**），Reward **`19.7061`**；平均 / 峰值上下文 **`206,727 / 360,356`**（**`−22.6% / −26.4%`**），计分墙钟 **`3,365.9 s`**。
- **GLM‑5.3 Flash (`200K`)**：**`10/20`**（**`+2` vs 原版 `8/20`**）、**`366/391 (93.6%)`**（**`+15`**）、Reward **`18.5943`**（**`+0.7253`**）、调用 `305` 步（**`−10.0%` vs 原版 / `−31.2%` vs `0.1.7`**）。
- **model-a (`1M`)**：**`13/20`**、**`374/391 (95.7%)`**（较 `0.1.7` **`+4`**）；平均 / 峰值上下文 **`127,545 / 249,995`**（较原版 **`−47.4% / −48.9%`**），总 Prompt **`35.7M`（`−59.8%`）**。

[0.1.8 三模型逐题 Markdown](https://github.com/MerkyorLynn/pi-live-compact/blob/main/docs/benchmark-pi-0.1.8.md) · [结构化 JSON](https://github.com/MerkyorLynn/pi-live-compact/blob/main/docs/benchmark-pi-0.1.8.json) · [HY4 Flash 对照图](https://github.com/MerkyorLynn/pi-live-compact/blob/main/docs/benchmark-pi-hy4flash-0.1.8.png) · [GLM-5.3 对照图](https://github.com/MerkyorLynn/pi-live-compact/blob/main/docs/benchmark-pi-glm53-0.1.8.png)

历史报告：[0.1.7 GLM-5.3](https://github.com/MerkyorLynn/pi-live-compact/blob/v0.1.8/docs/benchmark-pi-glm53-0.1.7.md) · [0.1.6](https://github.com/MerkyorLynn/pi-live-compact/blob/v0.1.8/docs/benchmark-pi-glm53-0.1.6.json) · [0.1.5](https://github.com/MerkyorLynn/pi-live-compact/blob/v0.1.8/docs/benchmark-pi-glm53-three-way-0.1.5.json) · [0.1.4 原图](docs/benchmark-pi-glm53-0.1.4-2026-11-16.png) · [0.1.4 Markdown](docs/benchmark-pi-glm53-0.1.4-2026-11-16.md) · [model-a 观察](docs/benchmark-pi-model-a-postrelease-2026-11-16.md) · [历史模型记录 (model-a)](docs/benchmark-pi-model-a-2026-11-14.md) · [DS V4.1](docs/benchmark-pi-dsv41-2026-11-14.md)

</details>

## Live Compact 家族

| 项目 | 宿主 | 版本 | 安装方式 |
| --- | --- | --- | --- |
| [dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact) | DSH | `v1.4.3` | `dsh plugin --profile web add dsh-live-compact` |
| **pi-live-compact**（本仓库） | Pi (`@earendil-works/pi-coding-agent` `^1.5.2`) | `v0.4.2` | `pi install npm:pi-live-compact` |
| [codex-live-compact](https://github.com/MerkyorLynn/codex-live-compact) | Codex | `v0.3.2` | `npx -y codex-live-compact@latest install` |
| [agy-live-compact](https://github.com/MerkyorLynn/agy-live-compact) | Antigravity | `v0.3.2` | `npx -y agy-live-compact@latest install` |

### Pi 与 DSH 历史评测

| 项目与测试版本 | 三模型通过数 | Rubric |
| --- | ---: | ---: |
| [Pi 0.1.8](https://github.com/MerkyorLynn/pi-live-compact/blob/main/docs/benchmark-pi-0.1.8.md) | 40/60 | 1,126/1,173 |
| [DSH 1.1.17](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/main/docs/benchmark-dsh-1.1.17.md) | 49/60 | 1,154/1,173 |

> 注：两仓均为 WebUniverse 固定 20 题 × 3 模型（60 题 / 1,173 项），但 **Pi 采用 20 题单臂连续持久化会话**、**DSH 采用每题独立会话串行**，各自仅与对应原版宿主对照，不跨宿主直接比较绝对通过率。


## 计费模式与折叠条件

`PI_LIVE_COMPACT_BILLING_MODE` 默认为 `auto`。零价卡、本地提供商和本地引擎始终按 `local` 处理。回环或内网代理上的模型若有明确的正价报价或费率，则按 `known_cloud` 计费，否则使用 `local`。代理未提供价格时，可用 `metered` 强制按量计费。包月服务可设为 `flat`。`local` 和 `flat` 用相对计算权重 `[10, 1, 25]` 评估 L1，所有预设都保留窗口紧急折叠，关闭按价格或累计成本触发的 L3。只有 L3 停用、暂停或不可用时，才在制动区间内启用 L2 兜底。

未列入内置目录的云模型优先使用宿主报价，缺失时使用 `[1, 0.05, 5]`。输入收费但缓存读取价为零时，按目录比例或输入价的 5% 估算。`latest` 与 `experimental` 默认对未列出模型采用 λ=2。只统计输入不少于 4,096 token 的请求，连续 3 次未命中缓存时升至 3。符合条件的请求命中缓存或切换模型路线时，连续计数清零，λ 恢复为 2。

普通 L3 同时检查窗口占用、回本条件和最多四个获准范围的净节省。可用窗口为 1M 时，占用至少达到 96,000 token，所选范围预计至少节省 32,000 token。实际提交扣除摘要和工具交互开销后也须达到这一下限。窗口紧急、价格阶梯与 `paper-v1` 跳过占用和净节省下限。更多改动见[更新日志](CHANGELOG.md)。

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

1. 扩展优先使用 Pi 返回的实时 `compaction` 设置，即使只包含部分字段，也不会从磁盘补齐。仅当实时设置不可用时，扩展才读取 `~/.pi/agent/settings.json` 和项目的 `.pi/settings.json`，将项目配置递归合并到全局配置中，包括各模型的 `modelOverrides`。Pi 优先采用完整 `provider/id` 精确匹配的预留量，其次采用 `compaction.reserveTokens`，默认预留 16,384 token。启用原生压缩时，窗口扣除预留量后如有余额，可用窗口 W 不超过该余额。20,000 token 的窗口默认剩余 3,616 token。`PI_LIVE_COMPACT_USABLE_WINDOW` 可进一步限制 W，压力告警也按 W 计算。若预留量达到或超过窗口，Pi 从第 1 个 token 起即可压缩，扩展无法抢先触发。此时 Penro 的默认预留量最多为窗口的一半，读取 Pi 显式配置时至少留出 1,024 token 与半个窗口中的较小值。W 最低为 1 token，Pi 原生阈值不变。L3 可用时默认起切线取 `min(48000, 55% × W)` 与 `30% × W` 中的较大者，L3 不可用时取 48,000 与 `15% × W` 中的较大者。两种默认值都不晚于制动区间起点。用量或窗口未知时保留原文。
2. 默认保护最近两段用户任务，达到 W 的 75% 后保护一段。当剩余空间降至 12,000 token 与 W 的 35% 中的较小值时，解除全部任务保护。小窗口可能在用量达到 75% 前直接解除保护。这条边界不随实时制动余量变化。达到 W 后停止 L2。默认保留最近 3 个工具轮，已受保护的轮次计入其中。显式配置保留轮数或 token 上限时，在受保护任务之外另行保留。当步未读结果在模型首读前始终完整保留。
3. 更早的工具结果少于 1000 token 就跳过，不回头凑。
4. 同一工具轮里每个符合条件的长结果都可以切。`read` 不再阻塞旁边的 `bash` 或其它结果。
5. 卡片保留调用参数、开头、末尾摘录和原文取回方式，并保留图片块。普通 `read` 结果省略错误行摘录。标记「只留指针」的 3.2 万 token 阈值只影响措辞。每刀至少节省 200 个估算 token。
6. 失败结果默认保留原文。成功小切后以最新的 toolResult 卡片保护其左侧前缀。
7. 原生压缩成功后跳过下一次符合评估条件的轮，失败后继续评估。先前扩展已提交压缩草稿时，本次边界让路。压缩或分支摘要后，等投影出现 user 消息再评估。
8. 窗口快满时由 Pi 自己的压缩生成摘要。扩展独立收起已经结束的旧工具结果。

低于高压线时，如果预计重写量超过整批净节省量的 **8 倍**，L2 会推迟本次回合末剪裁，后续回合重新评估。重写量从第一张替换卡片起算到末尾，后续卡片按替换后的大小计入，整段只算一次。估算包括 shell 输出、分支与压缩摘要、自定义消息及保留的图片（每张 1,200 token）。已排除的 shell 命令计为零，遇到未知消息结构时推迟本次剪裁。例如净省 1,000 token 时，允许重写最多 8,000 token。达到高压线后跳过倍数检查，其他保护仍然生效。日志用 `cache_rewrite` 标记推迟，并记录 `rewriteTokens`、`netSaved` 和 `maxRewriteRatio`。

卡片开头是 `spine-checkpoint`。持久化会话在 `~/.pi/agent/live-compact/shadow/v3/` 下保存原始工具文本和带 SHA256 的元数据（支持无硬链文件系统的独占直写回退）。默认卡片给出备份路径和行数，可用内置 `read` 的 `offset` 与 `limit` 读取；启用 `PI_LIVE_COMPACT_RECALL=1` 时卡片省略宿主机绝对路径，改为引导 `live_compact_recall` 按 `toolCallId` 取回。已有 v2 记录仍可读。**持久化会话默认在备份不可用时拒切（fail-closed）**，需显式设 `PI_LIVE_COMPACT_REQUIRE_BACKUP=0` 才允许无备份切割；内存会话只在当前投影中切割、不落盘原文。同一目标的正文发生变化时拒切。卡片截断保持 UTF-16 代理对完整。`read` 卡片会提示底层文件可能已修改。

POSIX 上备份目录使用 `0700`，文件使用 `0600`。Windows 无 ACL 保护，请把备份放在可信用户目录下。空间不足时按目录修改时间淘汰非活动会话，保护本机 Pi 进程仍在使用的会话。如果活动会话已超过配额，会记录超限并在后续写入时重试。重新打开旧会话时，其卡片引用的文件可能已经被淘汰。

事件日志写到 `~/.pi/agent/live-compact/events.jsonl`。每轮记录 `pressureTokens` 与 `guardUserSpans`；每刀记录目标、工具名、备份状态、原文和卡片的估算 token，以及切点后的完整尾部长 token 估算（含文本、`toolCall.arguments` 与 `thinking`）。日志轮换保留当前文件和 `.1`。可用 Pi 的会话条目区分提案和已落地的 `context_edit`。

| 环境变量 | 默认 | 用法 |
| --- | ---: | --- |
| `PI_LIVE_COMPACT_STATUS` | 1 | 设为 `0`、`false` 或 `off` 默认隐藏单行状态栏。会话中显式选择的开关优先 |
| `PI_LIVE_COMPACT_PRESET` | latest | 未设置时读取 `PENRO_PRESET`，支持 latest、vnext、paper-v1、experimental |
| `PI_LIVE_COMPACT_HYSTERESIS` | 2 | 活动工作首次折叠的迟滞倍数，须为正数，paper-v1 固定为 2 |
| `PI_LIVE_COMPACT_LOCAL_CUT` | 1 | 允许本地剪裁 |
| `PI_LIVE_COMPACT_INGRESS_OFFLOAD` | 1 | 允许入口归档 |
| `PI_LIVE_COMPACT_INGRESS_MIN_TOKENS` | 0 | 动态阈值，正整数可提高下限 |
| `PI_LIVE_COMPACT_STAGE_FOLD` | 1 | 允许阶段折叠 |
| `PI_LIVE_COMPACT_FOLD_CONSERVATISM` | auto | `light` 为 2，`standard` 为 1，也接受正数。auto 对 Flash、mini、lite 等使用 λ=2，并要求保留约束、数值、依据、失败和后续动作 |
| `PI_LIVE_COMPACT_APPEND_ONLY_GUARD` | auto | `auto`、`on` 或 `off` |
| `PI_LIVE_COMPACT_BILLING_MODE` | auto | `auto`、`metered`、`local`、`flat` |
| `PI_LIVE_COMPACT_USABLE_WINDOW` | Pi 窗口减预留 | 支持 `400k`、`0.5m` 或宿主总窗口的 `80%`，最低 1 token |
| `PI_LIVE_COMPACT_START` | 随可用窗口和 L3 状态调整 | 起切线，支持绝对 token 数（如 `20000`）或窗口百分比（如 `10%`） |
| `PI_LIVE_COMPACT_PRESSURE` | 自动 | 缓存重写倍数检查的放开线，支持绝对 token 数或窗口百分比（如 `70%`） |
| `PI_LIVE_COMPACT_MAX_REWRITE_RATIO` | 8 | 低于高压线时，回合末允许的重写量与整批净节省量之比。支持正数，设为 `0` 关闭倍数检查 |
| `PI_LIVE_COMPACT_GUARD_USER_SPANS` | 自动（2 → 1 → 0） | 显式保护最近 N 段用户任务，设为 `0` 关闭任务保护 |
| `PI_LIVE_COMPACT_KEEP_ROUNDS` | 3 | 默认包含任务保护范围，显式设置时对已结束任务单独计数 |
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

`npm test` 运行离线单测。`npm run test:compat` 从 npm 官方 registry 解析最新版，在 `.compat/` 缓存 Pi 1.5.2、1.7.0、1.11.0、最新 1.x 和 latest（去重），检查真实宿主的斜杠命令、参数校验、空值删除、会话投影、磁盘重开及 Anthropic、OpenAI Completions、OpenAI Responses 和 Google 的离线请求体。安装失败即报错。已有本地缓存时，可用 `npm_config_offline=true npm run test:compat` 检查固定版本和已缓存的 Pi 1.x 宿主。离线模式不查询 registry，SDK 通过内存接收测试事件流。`node test/billion-compat.mjs` 运行六个本机兼容场景。

## 范围

DSH 的 Windows 权限、预设替换、服务商地址判断不在这个扩展里。Pi 窗口快满时的模型摘要仍由 Pi 自己做。

<details>
<summary>历史能力矩阵 · Penro Loop v1.2.0</summary>

<p align="center">
  <img src="docs/penro-v120-parity-matrix.png" alt="Live Compact × Penro Loop v1.2.0 Capability Matrix" width="100%">
</p>

</details>
