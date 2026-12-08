# Pi Live Compact

![GLM‑5.3 Flash 固定 20 题：原版 Pi、0.1.5、0.1.6 与 0.1.7 默认 48k](https://raw.githubusercontent.com/MerkyorLynn/pi-live-compact/v0.1.7/docs/benchmark-pi-glm53-0.1.7.png)

Pi 1.7.0 上，GLM‑5.3 Flash 以相同题序、夹具和评分器完成 20 道 WebUniverse（单臂连续持久化会话）。**0.1.7（默认 48k）**通过 **12/20 整题（60.0%）**、**371/391 Rubric（94.9%）**、Reward **18.8593**、缓存命中 **98.21%**，`35/35` 份 v3 备份逐字节校验通过；对比同日配对原版 Pi（**8/20**、**351/391**、Reward `17.8690`）为 **+4 整题、+20 Rubric（8 胜 2 负 10 平）**，对比 0.1.6 默认 48k（**10/20**、**353/391**）为 **+2 整题、+18 Rubric**。48k 两轮均值（0.1.6 + 0.1.7，40 题）为 **11.0/20、362.0/391**（原版 Pi 两轮均值为 `8.0/20、347.0/391`）。[逐题 Markdown](https://github.com/MerkyorLynn/pi-live-compact/blob/v0.1.7/docs/benchmark-pi-glm53-0.1.7.md) · [结构化 JSON 与微基准](https://github.com/MerkyorLynn/pi-live-compact/blob/v0.1.7/docs/benchmark-pi-glm53-0.1.7.json)

> 耗时说明：0.1.7 总墙钟为 `3,979.5 s`（`scoredWall 3,959.4 s`，评分 `403.4 s` vs 原版 `382.5 s`），主因模型多执行 `+104` 次调用（`443` vs `339`）、多输出 `+47,107` token 及晚间 API 单步延迟（`8.03` vs `5.16 s/步`）；插件 443 步边界评估累计仅 `0.97 s`（35 刀小切边界 `580.0 ms`）。

历史报告包括 [0.1.6 三组对照](https://github.com/MerkyorLynn/pi-live-compact/blob/v0.1.7/docs/benchmark-pi-glm53-0.1.6.json)（`0.1.6` 显式 20k 为 `6/20`、`356/391`）、[0.1.5 三组对照](https://github.com/MerkyorLynn/pi-live-compact/blob/v0.1.7/docs/benchmark-pi-glm53-three-way-0.1.5.json)和 [0.1.5 发布评测](https://github.com/MerkyorLynn/pi-live-compact/pull/2)。

0.1.4 GLM-5.3 Flash 历史报告： [原对照图](docs/benchmark-pi-glm53-0.1.4-2026-11-16.png) · [逐题 Markdown](docs/benchmark-pi-glm53-0.1.4-2026-11-16.md) · [结构化 JSON](docs/benchmark-pi-glm53-0.1.4-2026-11-16.json)

发布后非阻断 STEP5 观察： [逐题 Markdown](docs/benchmark-pi-step5-postrelease-2026-11-16.md) · [结构化 JSON](docs/benchmark-pi-step5-postrelease-2026-11-16.json)

历史模型记录： [STEP5](docs/benchmark-pi-step5-2026-11-14.md) · [DeepSeek V4.1 Flash](docs/benchmark-pi-dsv41-2026-11-14.md) · [旧 GLM 记录（非本版发布证据）](docs/benchmark-pi-glm53-2026-11-14.md)

边做边压的 Pi 扩展。一轮结束就检查已经持久化的旧工具结果。够长就在本机收成卡片，不调用模型。切点前面的原文不动，最近 3 个工具轮保留原文。

这个扩展和 DSH 使用相同的“本地小切、不调用模型”方向，但运行在 Pi 自己的 `turn_end` / `context_edit` 接口上，版本和数据都独立维护。

Pi 自己的压缩要等到窗口快满，再调一次模型写摘要。这个扩展不替换那一次大压缩。它只在每轮结束时，把三轮以前的长工具结果收成卡片。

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
2. 最近 3 个已经结束的工具轮留原文，同一条用户消息里的更早工具轮可以切。当步工具结果在模型首读前完整保留。可用 `PI_LIVE_COMPACT_GUARD_USER_SPANS=1` 冻结最近 user span。
3. 更早的工具结果少于 1000 token 就跳过，不回头凑。
4. 同一工具轮里每个符合条件的长结果都可以切；`read` 不再阻塞旁边的 `bash` 或其它结果。
5. 卡片保留调用参数、开头、末尾摘录和原文取回方式，并保留图片块。普通 `read` 结果省略错误行摘录。标记「只留指针」的 3.2 万 token 阈值只影响措辞。每刀至少节省 200 个估算 token。
6. 失败结果默认保留原文。成功小切后以最新的 toolResult 卡片保护其左侧前缀。
7. 原生压缩成功后跳过下一次符合评估条件的轮，失败后继续评估。先前扩展已提交压缩草稿时，本次边界让路。压缩或分支摘要后，等投影出现 user 消息再评估。
8. 窗口快满时由 Pi 自己的压缩生成摘要。扩展独立收起已经结束的旧工具结果。

卡片开头是 `spine-checkpoint`。持久化会话在 `~/.pi/agent/live-compact/shadow/v3/` 下保存原始工具文本和带 SHA256 的元数据（支持无硬链文件系统的独占直写回退）。默认卡片给出备份路径和行数，可用内置 `read` 的 `offset` 与 `limit` 读取；启用 `PI_LIVE_COMPACT_RECALL=1` 时卡片省略宿主机绝对路径，改为引导 `live_compact_recall` 按 `toolCallId` 取回。已有 v2 记录仍可读。**持久化会话默认在备份不可用时拒切（fail-closed）**，需显式设 `PI_LIVE_COMPACT_REQUIRE_BACKUP=0` 才允许无备份切割；内存会话只在当前投影中切割、不落盘原文。同一目标的正文发生变化时拒切。卡片截断保持 UTF-16 代理对完整。`read` 卡片会提示底层文件可能已修改。

POSIX 上备份目录使用 `0700`，文件使用 `0600`。Windows 无 ACL 保护，请把备份放在可信用户目录下。空间不足时按目录修改时间淘汰非活动会话，保护本机 Pi 进程仍在使用的会话。如果活动会话已超过配额，会记录超限并在后续写入时重试。重新打开旧会话时，其卡片引用的文件可能已经被淘汰。

事件日志写到 `~/.pi/agent/live-compact/events.jsonl`。每刀记录目标、工具名、备份状态、原文和卡片的估算 token，以及切点后的文本 token 估算。日志轮换保留当前文件和 `.1`。可用 Pi 的会话条目区分提案和已落地的 `context_edit`。

| 环境变量 | 默认 | 用法 |
| --- | ---: | --- |
| `PI_LIVE_COMPACT_KEEP_ROUNDS` | 3 | 保留的最近工具轮数，允许 0。模型未读的当步工具结果仍受保护 |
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
