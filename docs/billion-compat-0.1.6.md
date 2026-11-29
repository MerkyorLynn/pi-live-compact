# Pi 与 Billion Context 的兼容性

0.1.6在 Pi 1.7.0 与正式 npm 包 Billion Context 0.1.217 上验证。Billion 接管期间负责新的上下文压缩。Live Compact 暂停 turn 与 settle 小切，并停止写入新的原文备份。已有的 Live Compact 卡片仍可用内置 read 取回；显式开启的 live_compact_recall 可以按当前会话检索留存备份。Billion 自己产生的块使用其 compress 回执里的块编号调用 decompress。

## 使用

- **Pi inline 或原生代理扩展**。安装并启用正式 Billion Pi 扩展。当宿主报告该扩展的命令来源，且 Billion 已标记 Pi 原生接管时，Live Compact 自动让位。为避免双写，原生扩展已接管但个别模型请求绕行或代理暂时断线时，仍保守让位。所有者遥测不能证明某次模型请求成功折叠。
- **独立代理**。当前模型的公开 base URL 采用 Billion 的 `/bili/https://…`、`/bili/http://…` 或对应 `/bili/responses/…` 路径时自动让位，可与 Pi 扩展分开使用。仅代理场景要保存压缩回执中的块编号。跨进程或多会话时，使用 Billion 支持的稳定会话身份。
- **透明路由、定制打包或来源不可见**。确认该会话由 Billion 管理后，可在启动 Pi 时设置 `PI_LIVE_COMPACT_OWNER=billion` 强制让位。单独设置通用代理地址、机器上存在安装包，都不足以判断当前会话的所有者。
- **恢复本地小切**。解除显式设置并确认当前会话已经离开 Billion 路由和扩展后，Live Compact 会在正常 turn 边界重新评估。读取已备份的旧卡片不触发主动重放、二次摘要或新正文备份。

## 实装验证

固定本机模型响应通过真实 Pi SDK、真实 read 工具、正式 Billion 压缩引擎与代理进行。每个进程单独启动。单开 Live Compact 的 6 次读取产生 3 次本地编辑。inline 和独立代理各测两种加载顺序，另测仅代理路由；五组每组完成 6 次读取，Live Compact 均为 0 次编辑、0 份新正文。五组均使用 Billion 正式 compress、decompress 工具，观测到原工具正文从模型请求中消失，随后在解压文件中逐一找回六份完整工具正文。

真实 GLM‑5.3 Flash 在 inline 双开时另完成 6 次有 usage 的模型响应，实际调用 read、acp_status 和 compress，Billion 返回折叠成功；Live Compact 全程 0 次编辑、0 份新正文。该冒烟只检验真实模型接管与折叠。六份原文的完整解压由上述固定响应回放验证。

长历史测试在同一台 Mac 上交替运行两个版本，每格预热 4 次、计时 20 次，每个 turn 8 次实际备份。空历史的 P95 为 112.80 → 121.36 毫秒。已有 1,000 对历史文件时为 145.49 → 106.25 毫秒。单机样本会受文件系统和并行负载影响。

[各场景计数与性能原始样本](billion-compat-0.1.6.json)

## 本机复现

安装固定版本的 Pi 和 Billion 到隔离目录，从本仓库根目录运行。测试使用 Node 24、本机回环地址与临时会话。前三个参数分别为模式、Pi 包目录、Billion 包目录。第四个参数支持 live-first 或 billion-first。

```sh
npm install --prefix .compat/billion --no-audit --no-fund @earendil-works/pi-coding-agent@1.7.0 billion-context@0.1.217
pi_host=.compat/billion/node_modules/@earendil-works/pi-coding-agent
billion_pkg=.compat/billion/node_modules/billion-context
node test/billion-compat.mjs local "$pi_host" "$billion_pkg"
node test/billion-compat.mjs routed "$pi_host" "$billion_pkg"
for mode in inline proxy; do
  for order in live-first billion-first; do
    node test/billion-compat.mjs "$mode" "$pi_host" "$billion_pkg" "$order" || exit 1
  done
done
```

可用 `node test/quota-benchmark.mjs /path/to/0.1.5 .` 复现每批 8 刀的 P50、P95 和全部原始计时。
