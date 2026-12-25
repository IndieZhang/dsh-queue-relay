# 队列接力 · `dsh-queue-relay`

给 [DeepSeek Harness](https://www.deepseek.com/en/harness/)（DSH）用的跨会话排队接力插件。
给每个会话写下一条指令并排入队列，目标会话空闲且经过冷却后，插件通过官方
`sessionController.prompt({ mode: 'queue' })` 按顺序把下一条投进去。

English: [README.md](README.md)

![队列接力面板：队列排在会话列表上方，带固定状态列与色块](docs/screenshots/panel-zh.png)

## 适合谁

- **低显存 / 低内存机器**：默认**严格串行**——有会话在跑时不投下一条，避免并发推理和 KV 缓存
  一起上去把显卡/内存顶爆。注意它不会缩小模型本身的权重占用，模型仍要能放进你的显存/内存。
- **单台 DGX Spark（GB10）**：并发保持 **1**，一个会话跑完再跑下一个。
- **双台 DGX Spark（GB10）/ 多个模型来源**：只有在第二台节点、端点或账号确实能并行服务时，
  才把并发调到 2（一台一个槽位）。单账号多路只会摊薄吞吐，不会让单机变快。

插件本身不额外调用模型、不起守护进程、不引 SQLite，也没有运行时依赖。面板关掉时不起定时器，
不做有效订阅，也不读宿主数据。

## 功能

- 左侧栏面板列出非空白会话，固定状态列 + 色块区分空闲与运行中。
- 已排入内容排在会话列表上方；待投条目可点「编辑」改正文，正在执行、已结束和不确定的条目
  不能编辑（界面与宿主双重拦截）。
- 每行可写下一条指令；点开会话行可看「上一次问答」再写。
- 队列持久化（重启不丢）、草稿、隐藏会话列表、并发设置。
- **投** 按钮手动投递，不受冷却与空闲限制。
- **开启自动接力** 开关，冷却时间可配（默认 60 秒）。
- 并发 **1–4**（默认 1）。正在运行的会话，其待投条目会在界面上置顶显示，但不会改动存储里的原顺序。
- 在会话行切模型、在同目录新建空白会话；多个 DSH 实例共用数据目录时，锁冲突会自动降为只读
  （可点「接管」）。
- 队列数据全部在本地；日志只记条数与耗时，不记正文。

## 环境要求

- DSH **0.3.0-rc.2 及以上（0.3 线）**（`engines.dsh: ^0.3.0-rc.2`）。
- 带 `webServer` 与 `sessionController` 的 Web 界面（普通桌面版/Web profile 均可）。
- 无需构建，无安装脚本。

## 安装

在插件市场或「插件」页：**插件 → 添加插件 → 输入 `dsh-queue-relay` → 安装 → 启用**。
命令行等价写法：

```sh
dsh plugin --profile desktop add dsh-queue-relay
```

profile 名不是 `desktop` 就换成你自己的。刚发布的 npm 版本可能被 pnpm 的 release-age 等待
（通常 24 小时）拦住，等一会儿即可；需要提前装可按
[dshmarket.com](https://dshmarket.com/guides/publish-a-plugin/) 的 release-age-wait 指南安全覆盖。

安装或升级后要把 DSH 桌面版**完全退出（含托盘）再重启**。

## 快速上手

1. 在左侧栏打开 **会话队列**。没打开之前什么都不跑。
2. 选一个会话，在它的行内（或点行弹出的浮层里）写下一条指令。
3. 点 **排入**，条目进入队列；还没投出（待投）时可在该行点 **编辑** 改正文。
4. 点 **投** 立即投递；或打开 **开启自动接力**，等会话空闲且冷却时间到后自动投下一条。

**要连续接力就要保持面板开着。** 关掉面板（或最后一个面板标签页）就会按设计停掉接力；
下次打开面板时队列会继续。

## 低资源部署建议

| 场景 | 并发 | 说明 |
|---|---|---|
| 单张低显存 GPU / 8–24 GB | 1 | 严格串行，降低并发推理与 KV 缓存峰值；模型本身仍要放得下。 |
| 单台 DGX Spark（GB10，128 GB 统一内存） | 1 | 一次跑一个会话，给模型、上下文与系统留余量。 |
| 双台 DGX Spark（GB10），各自有端点/账号 | 2（一台一槽） | 只有两台都能并行服务时才调到 2。 |
| 两个以上节点/账号 | 2–4 | 不超过能并行服务的节点/账号数。 |

队列**不**负责：关停模型服务、改上下文窗口、选量化版本或替你选模型，只负责跨会话安排指令。
接力按 DSH 实例运行；多个 DSH 实例共用同一数据目录时由 `queue.lock` 决定唯一写入方，其余实例
只读，直到点 **接管**。

## 配置

配置写在 bundle 的 `config` 块（插件 → 队列接力 → 设置），越界数字会回落到默认值。

| 键 | 默认 | 含义 |
|---|---|---|
| `tickMs` | `5000` | 面板打开时的巡检间隔（毫秒）。 |
| `staleMs` | `25000` | 面板心跳断供多久算掉线（毫秒）。 |
| `cooldownMs` | `60000` | 会话空闲后到投下一条之间等多久（毫秒）。 |
| `graceMs` | `8000` | 刚投出多久内不判「跑完」（毫秒）。 |
| `modelsTtlMs` | `300000` | 模型目录缓存时限（毫秒）。 |
| `maxItems` | `300` | 条目上限，超出先清最早跑完的。 |
| `maxText` | `20000` | 单条正文字数上限。 |
| `logMaxBytes` | `1000000` | 日志达到该字节数时轮转。 |
| `dataDir` | `""` | 数据目录；留空 = `<DSH_HOME>/data/queue-relay`。 |

环境变量优先于配置块，配置块优先于内置默认值：`DSH_QR_TICK_MS`、`DSH_QR_STALE_MS`、
`DSH_QR_COOLDOWN_MS`、`DSH_QR_GRACE_MS`、`DSH_QR_MODELS_TTL_MS`、`DSH_QR_MAX_ITEMS`、
`DSH_QR_MAX_TEXT`、`DSH_QR_LOG_BYTES`、`DSH_QR_DATA`、`DSH_QR_TRASH`；旧的 `DSH_SQ_*` 仍兼容。
环境变量优先让自动化测试不受已保存设置影响（`DSH_QR_DATA` 同样覆盖 `dataDir`）。

## 数据与隐私

- 队列、草稿、隐藏会话、并发：`<DSH_HOME>/data/queue-relay/data/queue.json`
- 日志：`<DSH_HOME>/data/queue-relay/logs/queue.jsonl`（只记元数据）
- 跨进程锁：`<DSH_HOME>/data/queue-relay/data/queue.lock`
- 从旧 `session-queue` 升级：首次装载会把旧
  `<DSH_HOME>/data/session-queue/data/queue.json` **复制**过来（不删原件）。
- 如果新旧两份都被改过，旧文件会另存为 `queue.json.from-legacy-*`，不覆盖新数据。

正文存在本地 `queue.json` 里以便重启后继续排队，除了发往目标 DSH 会话不会发到别处。

## 行为保证与限制

- **关面板 = 停**：面板关闭时不起定时器、不读宿主、不投递；心跳断供 25 秒的看门狗会兜底停掉引擎。
- **写操作绑定面板令牌**：改状态、读正文的路由必须带 `/open` 发放的令牌，伪造无效；
  令牌只用来绑定「哪一格面板还开着」，不是权限边界（真正的边界是 DSH 登录态/同源访问）。
- **插件本身不调用模型**：投递走官方会话控制器。
- **不是会话内消息队列的替代品**：它只跨会话排指令，目标会话仍按正常流程执行。
- **手动「投」不受冷却/并发限制**；界面置顶只影响显示，不改存储顺序。
- 不新增后台服务、托盘图标、开机启动项或监听端口。

## 开发与自检

仓库含宿主半（`index.js`）、浏览器半（`client.js`）和 `tools/` 下的自检脚本。
快速开始：

```sh
# 在仓库根目录（可用 DSH 运行时的 node，也可用普通 node）
node tools/sq-unit.mjs
node tools/sq-closecheck.mjs <url>      # 关面板后计数冻住
node tools/sq-guard.mjs <url>           # 令牌/写保护
node tools/sq-hidden.mjs <url>          # 多视口自适应
node tools/qr-e2e.mjs <url> <sessionId> # 双会话自动接力 E2E（隔离 lab + 本地模型）
node tools/qr-ui-check.mjs <url> en     # 1500/980/700/560/420 px、DPR 1.75、明暗主题、中英面板
node tools/qr-detail-check.mjs <url> en # 插件详情页、预览图、390 px、中英
```

用 `DSH_QR_DATA=<临时目录>`（旧 `DSH_SQ_DATA` 也可）起隔离 lab，绝不要让测试指向真实 profile 的数据目录。

## 许可

MIT © 2026 IndieZhang
