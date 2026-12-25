/**
 * dsh-session-queue — 多会话排队接力（宿主半 v1）
 *
 * 装载即静默（用户 2026-12-18 明确要求：不点打开就不许有任何激活或后台占用）：
 *   apply() 只做三件事——读一次 queue.json、注册 HTTP route、返回清理函数。
 *   不起定时器、不订阅宿主事件、不调 sessionController 的任何方法。
 * 激活态只由面板驱动：
 *   POST /api/queue-relay/open      面板挂载 → 激活
 *   POST /api/queue-relay/keepalive 面板每 ~10s 一次心跳
 *   POST /api/queue-relay/close     面板卸载/关标签页(pagehide) → 立刻停摆
 *   心跳断供超过 STALE_MS 也会自动停摆（清 tick + abort 全部在途调用），
 *   所以面板被直接关掉、刷新、崩溃都不会留下活动状态。
 * 投递只走官方 sessionController.prompt({mode:'queue'})，目标就是队列条目里
 * 写死的 sessionId，不存在「猜这条草稿属于哪个会话」。
 *
 * 2026-12-19 整体审查后补的两条硬约束：
 *  ① 面板按 panelId 记账，不是单个布尔：开着几个算几个，谁关都不误伤别人；
 *    窗口最小化/被遮挡时定时器被浏览器节流、心跳断供被看门狗判掉之后，
 *    下一次心跳会自己把这一格面板记回来 = 引擎重新跑起来（不再需要切走再切回面板）。
 *  ② 每一个会改状态、或会把会话正文回给调用方的路由，都必须带 /open 发的面板令牌
 *    （panelId + token）。它挡的是没拿到面板句柄的请求、误触和过期句柄；真正的权限边界是
 *    DSH 登录态（同一登录态的同源页面本来就能调 /open），不要宣传成能防同源标签页/配对手机。
 *    令牌由宿主 /open 发放且写路由必须校验；panelId 不能自己声称（没发过就 403）。
 */
import path from 'node:path'
import os from 'node:os'
import { randomBytes } from 'node:crypto'
import { promises as fs, readFileSync, rmSync } from 'node:fs'

export const name = 'dsh-queue-relay'

/**
 * 配置项（修 T3.1）。官方做法是插件 export 一个 Config schema，宿主在 apply(ctx, config) 之前校验，
 * 用户值写在 profile 的 cordis.patch.yml 的 config 块里（插件管理界面可改）。
 * schema 库（cordis 的 Schema）要从宿主合成树里解析——本插件是从工作区路径直接装载的，
 * 解析不到就退回 undefined（不校验）+ 环境变量 + 下面的钳位，装载绝不能因此失败。
 */
let z = null
try {
  const mod = await import('@deepseek-ai/schemastery')
  z = mod.default ?? mod
} catch {
  z = null
}
export const Config = z?.object
  ? z.object({
    tickMs: z.number().default(5000).description('面板打开时的巡检间隔（毫秒） · Poll interval while the panel is open (ms)'),
    staleMs: z.number().default(25000).description('面板心跳断供多久算掉线（毫秒） · Heartbeat timeout before the panel is considered gone (ms)'),
    cooldownMs: z.number().default(60000).description('会话跑完后到投下一条之间等多久（毫秒） · Delay after a session goes idle before the next prompt is sent (ms)'),
    graceMs: z.number().default(8000).description('刚投出去多久之内不判「跑完」（毫秒） · Grace period before a freshly sent prompt can be marked done (ms)'),
    modelsTtlMs: z.number().default(300000).description('模型目录缓存时限（毫秒） · Model list cache lifetime (ms)'),
    maxItems: z.number().default(300).description('队列条目上限，超出先清最早跑完的 · Maximum queue items; oldest finished items are trimmed first'),
    maxText: z.number().default(20000).description('单条正文字数上限 · Maximum characters per queued prompt'),
    logMaxBytes: z.number().default(1000000).description('日志轮转大小（字节） · Log rotation size (bytes)'),
    dataDir: z.string().default('').description('数据目录，留空用 <DSH_HOME>/data/queue-relay · Data directory (empty = <DSH_HOME>/data/queue-relay)'),
  })
  : undefined

/** 取数并钳位：脏值一律退回默认，绝不因为配置写错把间隔变成 0 或 NaN。 */
function num(value, min, max, dft) {
  const v = Number(value)
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : dft
}
function applyConfig(cfg) {
  const e = process.env
  const pick = (key) => e[`DSH_QR_${key}`] ?? e[`DSH_SQ_${key}`]
  // 环境变量优先于配置块（自测/部署可覆盖），配置块优先于默认值。
  // schema 的 .default() 让 cfg 永远带值，若配置优先，DSH_QR_* 就永远不起作用了。
  TICK_MS = num(pick('TICK_MS') ?? cfg?.tickMs, 1000, 60000, 5000)
  STALE_MS = num(pick('STALE_MS') ?? cfg?.staleMs, 10_000, 120_000, 25_000)
  COOLDOWN_MS = num(pick('COOLDOWN_MS') ?? cfg?.cooldownMs, 0, 600_000, 60_000)
  PROMOTE_GRACE_MS = num(pick('GRACE_MS') ?? cfg?.graceMs, 0, 120_000, 8_000)
  MODELS_TTL_MS = num(pick('MODELS_TTL_MS') ?? cfg?.modelsTtlMs, 30_000, 3_600_000, 300_000)
  MAX_ITEMS = num(pick('MAX_ITEMS') ?? cfg?.maxItems, 20, 5000, 300)
  MAX_TEXT = num(pick('MAX_TEXT') ?? cfg?.maxText, 1_000, 100_000, 20_000)
  LOG_MAX_BYTES = num(pick('LOG_BYTES') ?? cfg?.logMaxBytes, 100_000, 20_000_000, 1_000_000)
  const dir = String(cfg?.dataDir ?? '').trim()
  configuredDataDir = dir
  if (dir && !dataEnv()) useDataDir(dir) // 自测隔离目录优先，配置改不动它
}

/**
 * 「在跑」状态改听官方事件（修 T3.2）：宿主 session-controller 把 agent/status 转成
 * `api-session/status`(sessionId, running) 这个 **emit** 事件广播出来。被动听、一次都不查宿主，
 * 所以不会多出 list / state 调用（历史上主动查宿主出过事）。
 * 只在面板开着（active）时记账：关掉以后这个监听器什么都不做，仍然满足「关闭零占用」。
 */
const eventRunning = new Map() // sessionId → 最近一次被宿主说「在跑」的时间
let statusEvents = 0
let statusWired = false
function wireStatus(ctx) {
  try {
    ctx.on('api-session/status', (sessionId, running) => {
      if (!active) return // 面板关着：不记、不查、不留状态
      const sid = String(sessionId ?? '')
      if (!sid) return
      if (running === true) {
        if (eventRunning.size > 200) eventRunning.clear() // 防意外堆积
        eventRunning.set(sid, now())
      } else eventRunning.delete(sid)
      statusEvents++
    })
    statusWired = true
  } catch (error) {
    void log('status:unwired', { message: String(error?.message ?? error) })
  }
}

/** 纯函数：宿主 list 的 running ∪ 最近 ttl 内事件说「在跑」的。事件比 list 新，list 比事件全，两个都要。 */
function mergeRunning(rows, events, nowMs, ttlMs) {
  const set = new Set(runningIdsOf(rows ?? []))
  for (const [sid, at] of (events instanceof Map ? events : [])) {
    if (typeof sid === 'string' && sid && Number.isFinite(at) && nowMs - at <= ttlMs) set.add(sid)
  }
  return set
}

// 数据目录：默认 <DSH_HOME>/data/queue-relay；旧版目录 <DSH_HOME>/data/session-queue 会自动复制迁移（只拷不删）。
// 顺序：DSH_QR_DATA（兼容旧 DSH_SQ_DATA；自测隔离用）→ 官方 dshPath('data','queue-relay') → $DSH_HOME/data/queue-relay。
let DATA_DIR = ''
let QUEUE_FILE = ''
let LOG_FILE = ''
let LOCK_FILE = '' // 跨进程锁文件路径，跟着数据目录走（见下方「跨进程锁」）
let configuredDataDir = '' // 配置块里的 dataDir：非空时优先于官方默认目录，但低于 DSH_QR_DATA 隔离变量
let homePaths = null // @deepseek-ai/dsh-home-paths（可选依赖）；解析不到时退回 DSH_HOME / ~/.dsh
/** 把三个落盘路径一次性定下来；装载一开始就用兜底值定好，路由先于初始化到达也不会拿到空路径。 */
function useDataDir(dir) {
  DATA_DIR = dir.replace(/[\\/]+$/, '')
  QUEUE_FILE = path.join(DATA_DIR, 'data', 'queue.json')
  LOG_FILE = path.join(DATA_DIR, 'logs', 'queue.jsonl')
  LOCK_FILE = path.join(DATA_DIR, 'data', 'queue.lock')
  return DATA_DIR
}
/** 宿主数据根：官方 helper 优先，退回复算一遍 $DSH_HOME（本机那个指向 D:/AI-Data/DSH-Data/home 的 junction）。 */
function homeRootFallback() { return (process.env.DSH_HOME || path.join(os.homedir(), '.dsh')).replace(/[\\/]+$/, '') }
function dataEnv() { return process.env.DSH_QR_DATA || process.env.DSH_SQ_DATA || '' }
useDataDir(dataEnv() || `${homeRootFallback()}/data/queue-relay`)

/** 数据目录说明：装载后会被初始化改掉，快照里回给面板（出问题时第一时间能看到数据到底落在哪）。 */
let dataNote = { dir: DATA_DIR, helper: false, migrated: null, conflict: null, loadError: null, legacy: path.join(homeRootFallback(), 'data', 'session-queue', 'data', 'queue.json') }

/** 官方 helper @deepseek-ai/dsh-home-paths：装得上就用它定 data / 回收站目录；解析不到（插件目录没装这个依赖）就退回复算。 */
async function loadHomePaths() {
  if (homePaths) return homePaths
  try {
    const mod = await import('@deepseek-ai/dsh-home-paths')
    const api = mod.default ?? mod
    if (typeof api?.dshPath === 'function' || typeof api?.dshHomePath === 'function') homePaths = api
  } catch { /* 没有可选依赖：使用下面的回退 */ }
  return homePaths
}
function officialDataDir() {
  if (!homePaths || typeof homePaths.dshPath !== 'function') return null
  try {
    const p = homePaths.dshPath('data', 'queue-relay')
    return typeof p === 'string' && p ? p : null
  } catch { return null }
}
/** 数据根与回收站路径必须跟着 helper / DSH_HOME 走，不能再写死某个开发者目录。 */
function resolvedHomeRoot() {
  try {
    if (typeof homePaths?.resolveDshHome === 'function') {
      const p = homePaths.resolveDshHome()
      if (typeof p === 'string' && p) return p.replace(/[\\/]+$/, '')
    }
    if (typeof homePaths?.dshHomePath === 'function') {
      const p = homePaths.dshHomePath()
      if (typeof p === 'string' && p) return p.replace(/[\\/]+$/, '')
    }
  } catch { /* 回退到环境变量 / 用户主目录 */ }
  return homeRootFallback()
}
function trashDir() {
  const explicit = process.env.DSH_QR_TRASH || process.env.DSH_SQ_TRASH
  if (explicit) return explicit
  try {
    if (typeof homePaths?.dshHomePath === 'function') {
      const p = homePaths.dshHomePath('session-trash')
      if (typeof p === 'string' && p) return p
    }
  } catch { /* 回退到数据根下的 session-trash */ }
  return path.join(resolvedHomeRoot(), 'session-trash')
}

/** 升级迁移：把旧版 `<DSH_HOME>/data/session-queue/data/queue.json` 拷到新目录（只拷不删）。
 *  两边都改过就把旧的存成旁文件，绝不覆盖新的。 */
async function migrateLegacy() {
  try {
    const legacy = dataNote.legacy
    if (path.resolve(legacy) === path.resolve(QUEUE_FILE)) return
    const l = await fs.stat(legacy)
    let c = null
    try { c = await fs.stat(QUEUE_FILE) } catch { /* 新位置还没有，正好搬 */ }
    await fs.mkdir(path.dirname(QUEUE_FILE), { recursive: true })
    if (!c) {
      await fs.copyFile(legacy, QUEUE_FILE)
      dataNote.migrated = l.size
      await log('queue:migrate', { from: legacy, to: QUEUE_FILE, bytes: l.size })
    } else if (l.mtimeMs > c.mtimeMs + 60_000) {
      const side = `${QUEUE_FILE}.from-legacy-${new Date(l.mtimeMs).toISOString().replace(/[:.]/g, '-')}`
      await fs.copyFile(legacy, side)
      dataNote.conflict = side
      await log('queue:migrate:conflict', { legacy, side, legacyMtime: Math.round(l.mtimeMs), curMtime: Math.round(c.mtimeMs) })
    }
  } catch (error) { await log('queue:migrate:error', { message: String(error?.message ?? error) }) }
}

/** 装载时的路径初始化：官方 helper → 配置 → 回退，再迁移旧位置。DSH_QR_DATA / DSH_SQ_DATA（自测隔离）设了就直接跳过，绝不碰真数据。 */
async function initPaths() {
  await loadHomePaths()
  HOME_ROOT = resolvedHomeRoot()
  TRASH_DIR = trashDir()
  dataNote.legacy = path.join(HOME_ROOT, 'data', 'session-queue', 'data', 'queue.json')
  if (dataEnv()) { dataNote.helper = false; dataNote.dir = DATA_DIR; return }
  if (configuredDataDir) {
    useDataDir(configuredDataDir)
    dataNote.helper = false
  } else {
    const off = officialDataDir()
    if (off) { useDataDir(off); dataNote.helper = true }
  }
  // 自定义目录由配置明确指定：不要把宿主的旧默认位置悄悄搬进来。
  if (!configuredDataDir) await migrateLegacy()
  dataNote.dir = DATA_DIR
}

/** 回收站：第三方删除插件（@xrn1997/dsh-session-delete）把会话目录整体搬到 <宿主数据根>/session-trash/<时间戳>-<原目录名>。
 *  它搬走文件不一定清掉内存里那条会话，而宿主 sessionController.list = 磁盘持久化 ∪ 内存活体，
 *  所以「已进回收站」的会话仍会出现在 list 里，只能自己按目录名滤掉（用户 2026-12-19 要求）。 */
// 宿主数据根优先由官方 dsh-home-paths / DSH_HOME 解析，最后回退 ~/.dsh；DSH_QR_TRASH（兼容旧 DSH_SQ_TRASH）可手动指定别的目录。
let HOME_ROOT = homeRootFallback()
let TRASH_DIR = process.env.DSH_QR_TRASH || process.env.DSH_SQ_TRASH || path.join(HOME_ROOT, 'session-trash')
/** 归档集 / 回收站清单的缓存寿命：只在面板激活时读，一次面板会话里读几次就够。 */
const EXCLUDE_TTL_MS = 30_000
/** 模型目录缓存寿命：切模型的下拉用它，5 分钟够。 */
let MODELS_TTL_MS = 300_000

let STALE_MS = 25_000 // 面板 10s 一次心跳，25s 没收到就判面板已关
let TICK_MS = 5_000 // 激活期间的巡检间隔（只在激活时存在）
let COOLDOWN_MS = 60_000 // 对方跑完 → 再等 60s 才投下一条（用户定的间隔）
let PROMOTE_GRACE_MS = 8_000 // 投出去至少等这么久才判「跑完」，免得刚投递还没起跑就被判完
/** 自动接力的同时路数上限：Xpark 双机串联后支持 2–4 路并发（用户 2026-12-19 定，面板可设 1..4）。 */
const MAX_CONCURRENCY = 4
const DEFAULT_CONCURRENCY = 1
let MAX_TEXT = 20_000
let MAX_ITEMS = 300 // 条目总数上限：超了先自动清最早的「跑完」的腾地方，清不出来就明确拒绝（修 C5）
let LOG_MAX_BYTES = 1_000_000 // 日志到 1MB 转一次 .1，只留一份备份（修 C5：日志只增不减）

/** 并发数一律过这道钳：脏值 / 缺字段 / 越界都回落到 1..4 里的合法值。 */
const clampConcurrency = (v) => {
  const n = Math.trunc(Number(v))
  return Number.isFinite(n) ? Math.min(MAX_CONCURRENCY, Math.max(DEFAULT_CONCURRENCY, n)) : DEFAULT_CONCURRENCY
}

/** 队列条目：{ id, sessionId, text, state: pending|sent|done|failed, createdAt, sentAt, note } */
/** ignored：面板本地隐藏的会话 id（【已隐藏】浮层里逐条显示/隐藏）。 */
/** 空白会话（新建后还没发过言）、归档的、进回收站的：一律不进列表，没有开关（用户 2026-12-19 定）。 */
/** drafts：sessionId → 面板输入框里还没「排入」的草稿。用户 2026-12-18 要求：切出面板不能丢。 */
/** concurrency：自动接力同时最多几路（1..4，落盘保留）。 */
let store = { autoOn: false, items: [], ignored: [], drafts: {}, concurrency: DEFAULT_CONCURRENCY }

/**
 * 草稿写入序号（只在 Host 内存里，不落盘）：每个面板实例生成单调递增的 draftSeq，
 * 迟到的旧请求不能把新输入盖回旧文本。进程重启后清空即可——旧请求不可能跨重启存活。
 */
const lastDraftSeq = new Map()

/**
 * 面板引用计数（修整体审查 A1「僵尸面板」）：
 * 以前只有一个 active 布尔——第二个窗口关掉面板会把另一个还开着的面板一起停掉；
 * 窗口最小化/被遮挡时 Chromium 把定时器拖到几十秒一次，25s 看门狗照样停摆，
 * 于是面板还挂在屏幕上、宿主已经不干活了，界面停在「会话列表要到 3 秒内自动出现」且不会自愈。
 * 现在每个挂载的面板各占一格（panelId → { token, beat }），active 只看这里有没有人。
 */
const panels = new Map() // panelId → { token, beat }
// 宿主发出去过的令牌：panelId → { token, at }。看门狗判掉面板时不动这里，
// 所以被拖慢心跳的面板下一次心跳能凭原令牌记回来；只有显式 close 或超出上限才会忘。
const issued = new Map()
const ISSUED_CAP = 32 // 只留最近 32 格面板身份，防止反复开关把内存堆起来
const PANELS_CAP = 32 // 同时在线的面板格数上限：防 /open 用新 panelId 堆内存
let active = false // 还有面板挂着？（= 允许读宿主、允许跑接力）
let lastBeat = 0 // 最近一次任何面板心跳，只为日志/排查
let sweepTimer = 0 // 看门狗定时器：只在还有面板挂着时存在，面板全没了自己关掉
let tickTimer = 0
let busy = false
let engineGen = 0 // 每次 stopEngine 递增，旧 tick 完成后不能再排下一轮
let tickInflight = null // 上一轮 tick 的 promise；停摆后重开必须等它结束，不能两条链重叠
const sendingItems = new Set() // 正在投递的 item id，防止 /send 与 tick 同时投同一条
const tickTargetErrors = new Map() // sessionId → 最近一次非「不存在」错误，避免每 tick 重复刷日志
let stateCalls = 0 // 宿主读取次数：面板关掉就必须冻住，用它自证「关闭零占用」
const idleSince = new Map() // sessionId → 首次观察到空闲的时刻
const aborts = new Set() // 在途调用的 AbortController，停摆时全部 abort

const now = () => Date.now()
const newId = (p) => `${p}-${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
const HOST_TIME_ZONE = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } catch { return 'UTC' }
})()
/** 校验浏览器传来的 IANA 时区；非法/缺失返回 null。 */
function validTimeZone(value) {
  const tz = typeof value === 'string' ? value.trim() : ''
  if (!tz) return null
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz }).format()
    return tz
  } catch { return null }
}
/** 条目带的浏览器时区；缺失/非法时退回宿主时区，绝不再写死 Asia/Shanghai。 */
function timeZoneOf(item) {
  return validTimeZone(item?.clientTimeZone) || HOST_TIME_ZONE
}
function isMissingSessionError(error) {
  const message = String(error?.message ?? error ?? '')
  return /not found|not exist|no such session|unknown session|session[^\n]*(?:不存在|找不到)|会话[^\n]*(?:不存在|找不到)|找不到[^\n]*会话/i.test(message)
}
function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR'
}

/** 还没排完的条目。只有这些参与 ↑↓ 换位（跑完/失败的不参与，否则点了像没反应）。 */
const MOVABLE_STATES = new Set(['pending', 'sent', 'unknown'])
/** 只有还没投出的条目可改正文；投出中/已投（执行中）以及已结束的都不改。 */
const EDITABLE_STATES = new Set(['pending'])

/** 用户还没处理完的状态：清理 / 上限腾地方时一条都不碰它们。 */
const ALIVE_STATES = new Set(['pending', 'sending', 'unknown', 'sent'])

/**
 * 条目数上限用（修整体审查 C5）：只丢「已结束」的旧条目，保留最新 keepMax 条，
 * 还在排 / 正在投 / 不确定 / 投出去没判跑完的一条都不动。返回丢掉的条数。
 */
function trimFinished(items, keepMax) {
  const list = Array.isArray(items) ? items : []
  const finished = []
  for (let i = 0; i < list.length; i++) {
    const it = list[i]
    if (!it || ALIVE_STATES.has(it.state)) continue
    finished.push(i)
  }
  const drop = finished.length - Math.max(0, keepMax)
  if (drop <= 0) return 0
  const cut = new Set(finished.slice(0, drop)) // 排在前面的算更早
  for (let i = list.length - 1; i >= 0; i--) if (cut.has(i)) list.splice(i, 1)
  return drop
}

/**
 * ↑↓ 的落点（修整体审查 B3）：以前在整条 items 里跟相邻一格换，邻居往往是已跑完/失败的条目，
 * 而显示又按「正在跑的那一路置顶」重排过，所以点一下看不出任何变化。
 * 现在只在「还没排完」的条目之间换，跳过 done/failed；存储里其余条目的顺序一个字不动。
 */
function movePair(items, id, dir) {
  const list = Array.isArray(items) ? items : []
  const i = list.findIndex((it) => it && it.id === id)
  if (i < 0) return null
  const step = dir === 'down' ? 1 : -1
  for (let j = i + step; j >= 0 && j < list.length; j += step) {
    const other = list[j]
    if (!other || !MOVABLE_STATES.has(other.state)) continue
    const t = list[i]
    list[i] = list[j]
    list[j] = t
    return { from: i, to: j }
  }
  return null
}

/**
 * 面板增减只走这里：引擎起停、open/close 日志都收在一处，active 真翻转才记日志。
 * 返回这次有没有让 active 翻转。
 */
function syncActive(reason) {
  const should = panels.size > 0
  if (should === active) return false
  active = should
  lastBeat = should ? now() : 0
  if (should) {
    startEngine()
    void log('engine:open', { reason, panels: panels.size, items: store.items.length, autoOn: store.autoOn })
  } else {
    stopEngine()
    void log('engine:close', { reason })
  }
  return true
}

/** 看门狗：谁的心跳断供超过 STALE_MS 就删掉那一格面板。没有面板时自己退出，不许常驻。 */
/** 发（或复用）这一格面板的身份令牌。重复 open 同一 panelId 拿回同一张，不用重连。 */
function issueToken(pid) {
  const old = issued.get(pid)
  const token = old?.token ?? `tok-${randomBytes(24).toString('hex')}`
  issued.delete(pid)
  issued.set(pid, { token, at: now() }) // 重新插入 = 最近用过
  if (issued.size > ISSUED_CAP) issued.delete(issued.keys().next().value) // 忘掉最旧的
  return token
}

function startSweep() {
  if (sweepTimer) return
  sweepTimer = setInterval(() => {
    const cut = now() - STALE_MS
    let dropped = 0
    let latest = 0
    for (const [pid, p] of panels) {
      if (p.beat < cut) { panels.delete(pid); dropped++ } else latest = Math.max(latest, p.beat)
    }
    if (dropped > 0) {
      void log('engine:auto-stale', { dropped, panelsLeft: panels.size, sinceBeatMs: latest ? now() - latest : now() - lastBeat })
      syncActive('stale')
    }
    if (panels.size === 0) stopSweep()
  }, STALE_MS)
}

function stopSweep() {
  if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = 0 }
}

let logRotating = false
async function log(kind, fields = {}) {
  try {
    await fs.mkdir(path.dirname(LOG_FILE), { recursive: true })
    await fs.appendFile(LOG_FILE, JSON.stringify({ t: now(), iso: new Date().toISOString(), kind, ...fields }) + '\n')
    // 日志只往后再不删，跑半年就是几十 MB（修 C5）。到 1MB 转成 .1 覆盖上一份：
    // 最多占两倍大小，排查时最近的这一段和上一段都在。同一时刻只轮转一次。
    if (!logRotating) {
      logRotating = true
      try {
        const st = await fs.stat(LOG_FILE)
        if (st.size > LOG_MAX_BYTES) {
          const bytes = st.size
          await fs.rm(`${LOG_FILE}.1`, { force: true })
          await fs.rename(LOG_FILE, `${LOG_FILE}.1`)
          await fs.appendFile(LOG_FILE, JSON.stringify({ t: now(), iso: new Date().toISOString(), kind: 'log:rotated', bytes }) + '\n')
        }
      } finally {
        logRotating = false
      }
    }
  } catch {
    /* 日志失败不影响功能 */
  }
}

async function loadStore() {
  let raw
  try {
    raw = await fs.readFile(QUEUE_FILE, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') { dataNote.loadError = null; return }
    dataNote.loadError = `读取队列文件失败：${String(error?.message ?? error)}`
    await log('queue:load:error', { message: dataNote.loadError })
    return
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    parsed = null
    dataNote.loadError = `queue.json 损坏（JSON 解析失败）：${String(error?.message ?? error)}`
  }
  if (!parsed || !Array.isArray(parsed.items)) {
    if (!dataNote.loadError) dataNote.loadError = 'queue.json 结构不符合预期（缺少 items 数组）'
    // 坏文件改名保留，绝不直接覆盖；后续写盘会生成新的 queue.json。
    const side = `${QUEUE_FILE}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`
    try {
      await fs.rename(QUEUE_FILE, side)
      dataNote.loadError += `；坏文件已保留为 ${path.basename(side)}`
    } catch (error) {
      dataNote.loadError += `；保留坏文件失败：${String(error?.message ?? error)}`
    }
    await log('queue:load:error', { message: dataNote.loadError })
    return
  }
  dataNote.loadError = null
  store = {
    autoOn: parsed.autoOn === true,
    items: parsed.items.filter((it) => it && typeof it.id === 'string' && typeof it.sessionId === 'string'),
    ignored: Array.isArray(parsed.ignored) ? parsed.ignored.filter((x) => typeof x === 'string') : [],
    drafts: parsed.drafts && typeof parsed.drafts === 'object'
      ? Object.fromEntries(Object.entries(parsed.drafts).filter(([, v]) => typeof v === 'string' && v.length > 0))
      : {},
    concurrency: clampConcurrency(parsed.concurrency),
  }
  // A3：上次投到一半宿主重启 / 面板关掉把请求掐了，条目会卡在 sending。
  // 这时到底投进去了没有是不知道的——当没投过自动重投，可能把同一条指令投两遍。
  // 所以重启后一律标成「不确定」，由人看着对方会话决定重投还是标跑完。
  let orphans = 0
  for (const it of store.items) {
    if (it.state === 'sending') {
      it.state = 'unknown'
      it.note = '上次投到一半宿主重启或面板断开：不确定有没有投进去（重投可能重复）'
      orphans++
    }
  }
  if (orphans > 0) {
    await log('queue:orphan', { count: orphans })
    await saveStore() // 改写要落盘：不然下次装载又把 sending 当一遍
  }
}

let saveChain = Promise.resolve() // 写盘排队：一次只写一份
let saveSeq = 0
/**
 * 存储序号：每次落盘 +1，快照跟着回给面板（修整体审查 B1）。
 * 面板用它挡掉比自己本地那份旧的快照：3 秒一次的轮询是在写操作之前发出的，
 * 回来得晚就会把刚点下去的并发 / 开关 / 模型顶回旧值，看着像点了没反应。
 */
let storeRev = 0

/**
 * 落盘。必须串行：一次排 4 条时四个写会抢同一个 `queue.json.tmp`，
 * 实测会 `ENOENT ... rename`（2026-12-19 lab 日志 queue:save:error），丢掉一次写。
 * 所以后来者等前一个写完再写，tmp 也带序号不重名。
 * 写失败不再只记日志（修整体审查 A2）：把错误回给调用方，面板要把它显示出来——
 * 内存里已经有了、盘上没落住，重启就丢，这种事不能悄悄。
 */
function saveStore() {
  storeRev++
  const run = saveChain.then(async () => {
    try {
      // 每份落盘前先确认锁还在自己手里；被别的实例接管后立刻停写，绝不把对方数据盖掉。
      if (!(await ensureOwnLock())) {
        const message = lockConflict ? (lockNote() ?? '锁被另一个实例占用') : (lockError ?? '无法写入锁文件')
        await log('queue:save:lock-blocked', { message })
        return { ok: false, error: message, rev: storeRev }
      }
      await fs.mkdir(path.dirname(QUEUE_FILE), { recursive: true })
      const tmp = `${QUEUE_FILE}.tmp-${process.pid}-${saveSeq++}`
      await fs.writeFile(tmp, JSON.stringify(store, null, 2))
      await fs.rename(tmp, QUEUE_FILE)
      return { ok: true, rev: storeRev }
    } catch (error) {
      const message = String(error?.message ?? error)
      await log('queue:save:error', { message })
      return { ok: false, error: message, rev: storeRev }
    }
  })
  saveChain = run
  return run
}

function sendJson(res, code, value) {
  const body = JSON.stringify(value)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

/**
 * 跨进程锁（修整体审查 T3.4）。两个 DSH 实例（日常实例 + 一个 lab，或两个 profile）同时装载本插件、
 * 又都写同一份 queue.json 时，现在是「谁最后写谁赢」，另一边的条目会无声消失。
 * 装载时抢一张锁文件：抢不过就转只读——写路由一律 409、自动接力停摆，面板上写明是谁占着，
 * 并给一个「接管」按钮（用户确认只有自己在用再点）。前任进程已经死了的锁直接接管。
 */
let lockConflict = null // null = 我们持有；{pid, at} = 别的实例占着
let lockError = null // 最近一次锁写入/夺取失败原因；有值就按只读处理，不能假装持有锁
let exitHookRegistered = false

/** 进程还在不在。ESRCH = 没了；EPERM = 在、但不是我的进程（Windows 上也会这么报）。 */
function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

function lockPayload() {
  return JSON.stringify({ pid: process.pid, at: now(), app: name })
}

function registerExitHook() {
  if (exitHookRegistered) return
  exitHookRegistered = true
  // 进程退出时只摘自己那张锁；被接管后 pid 已不是自己，绝不能删掉新主人的锁。
  process.once('exit', () => {
    try {
      const cur = JSON.parse(readFileSync(LOCK_FILE, 'utf8'))
      if (Number(cur?.pid) === process.pid) rmSync(LOCK_FILE, { force: true })
    } catch { /* 读不到/不是自己那张就不动 */ }
  })
}

async function writeLock() {
  let tmp = ''
  try {
    await fs.mkdir(path.dirname(LOCK_FILE), { recursive: true })
    tmp = `${LOCK_FILE}.tmp-${process.pid}-${saveSeq++}`
    await fs.writeFile(tmp, lockPayload())
    await fs.rename(tmp, LOCK_FILE)
    lockError = null
    return true
  } catch (error) {
    if (tmp) { try { await fs.rm(tmp, { force: true }) } catch { /* 临时文件可能已随 rename 消失 */ } }
    lockError = String(error?.message ?? error)
    await log('queue:lock:error', { message: lockError })
    return false
  }
}

/** 每次落盘前确认锁还属于本进程；别人活着占着就转只读，锁文件丢了就补写。 */
async function ensureOwnLock() {
  if (lockConflict) return false
  try {
    const prev = JSON.parse(await fs.readFile(LOCK_FILE, 'utf8'))
    const pid = Number(prev?.pid)
    if (Number.isFinite(pid) && pid > 0 && pid !== process.pid && pidAlive(pid)) {
      lockConflict = { pid, at: Number(prev?.at) || 0 }
      await log('queue:lock:conflict', lockConflict)
      return false
    }
  } catch { /* 锁文件被删/读坏：下面重建 */ }
  return writeLock()
}

async function acquireLock() {
  lockConflict = null
  lockError = null
  registerExitHook()
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await fs.mkdir(path.dirname(LOCK_FILE), { recursive: true })
      // 'wx' 原子创建：两个实例同时启动时只有一个能当成「第一张锁」的主人。
      await fs.writeFile(LOCK_FILE, lockPayload(), { flag: 'wx' })
      lockError = null
      return true
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        lockError = String(error?.message ?? error)
        await log('queue:lock:error', { message: lockError })
        return false
      }
    }
    let prev = null
    try { prev = JSON.parse(await fs.readFile(LOCK_FILE, 'utf8')) } catch { /* 坏锁 = 陈旧 */ }
    const pid = Number(prev?.pid)
    if (Number.isFinite(pid) && pid > 0 && pid !== process.pid && pidAlive(pid)) {
      lockConflict = { pid, at: Number(prev?.at) || 0 }
      await log('queue:lock:conflict', lockConflict)
      return false
    }
    if (Number.isFinite(pid) && pid > 0 && pid !== process.pid) await log('queue:lock:stale', { pid, at: Number(prev?.at) || 0 })
    try { await fs.rm(LOCK_FILE, { force: true }) } catch (error) {
      lockError = String(error?.message ?? error)
      await log('queue:lock:error', { message: lockError })
      return false
    }
  }
  lockError = '锁文件反复被别人抢先创建，请稍后重试'
  await log('queue:lock:error', { message: lockError })
  return false
}

function lockNote() {
  if (!lockConflict) return null
  const ago = lockConflict.at ? `${Math.max(0, Math.round((now() - lockConflict.at) / 1000))} 秒前还在写` : '不知道占了多久'
  return `另一个 DSH 实例（pid ${lockConflict.pid}，${ago}）也在用同一份队列数据：这里改成只读，以免两边互相盖掉。确认只有你在用就点「接管」。`
}

function lockProblem() {
  if (lockConflict) return lockNote() ?? '另一个实例占着同一份队列数据'
  if (lockError) return `锁文件不可用：${lockError}（为避免两边互相盖，写操作已暂停）`
  return null
}

const MAX_BODY_BYTES = 2_000_000 // 请求体上限：正文上限 100k 字（含转义）也放得下，防止无界读入内存
async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      const error = new Error(`请求体过大（超过 ${MAX_BODY_BYTES} 字节）`)
      error.code = 'BODY_TOO_LARGE'
      throw error
    }
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw ? JSON.parse(raw) : {}
}

/** 宿主里的模型选择是 {provider, model} 对象，不是字符串——面板只收纯文本，别让对象穿过去。 */
function fmtModel(v) {
  if (!v) return null
  if (typeof v === 'string') return v
  const parts = [v.provider, v.model].filter((x) => typeof x === 'string' && x)
  return parts.length ? parts.join(' / ') : null
}

function fmtTokens(v) {
  const out = Number(v?.outputTokens)
  return Number.isFinite(out) ? out : null
}

/** 会话真正会用的模型：modelSelection.next 是下一次请求要用的，lastUsed 是最近真跑过的。 */
function modelSelOf(row) {
  const sel = row?.projections?.values?.modelSelection
  if (sel?.next && typeof sel.next.model === 'string') return sel.next
  if (sel?.lastUsed && typeof sel.lastUsed.model === 'string') return sel.lastUsed
  return null
}

/** 会话行 → 面板要的那几列（别的列一概不带，日志也永远不含正文）。 */
function rowOf(r) {
  const sel = modelSelOf(r)
  return {
    sessionId: r.sessionId,
    title: r.projections?.values?.title ?? null,
    cwd: typeof r.cwd === 'string' ? r.cwd : null,
    running: r.running === true,
    blank: r.blank === true,
    updatedAt: r.updatedAt,
    model: fmtModel(sel),
    modelProvider: typeof sel?.provider === 'string' ? sel.provider : null,
    modelId: typeof sel?.model === 'string' ? sel.model : null,
    tokens: fmtTokens(r.projections?.values?.tokenUsage),
  }
}

/**
 * 面板列表的过滤规则（纯函数，自测直接喂假行）：
 *  - exclude（归档 ∪ 回收站）里的会话：哪儿都不出现，也没有「恢复」的说法；
 *  - ignored（用户手动隐藏）：进【已隐藏】浮层；
 *  - blank（空白会话）：一律不进列表，没有开关。
 */
function splitRows(rows, exclude, ignored) {
  const hidden = new Set(ignored)
  const kept = []
  const hiddenRows = []
  let blank = 0
  let dropped = 0
  for (const r of rows ?? []) {
    if (!r || typeof r.sessionId !== 'string') continue
    if (exclude instanceof Set && exclude.has(r.sessionId)) { dropped++; continue }
    const row = rowOf(r)
    // 空白会话先算掉：它本来就自动不显示，跟「手动隐藏」是两回事，
    // 混进【已隐藏】名单里会让「显示」按钮点了没反应。
    if (row.blank) { blank++; continue }
    if (hidden.has(r.sessionId)) { hiddenRows.push(row); continue }
    kept.push(row)
  }
  return { kept, hidden: hiddenRows, blank, dropped }
}

/** 队列条目里目标会话已经不在的（归档/回收站，或宿主 list 里已找不到）：只挑条目 id，不删条目。 */
function deadItemIds(items, exclude, liveIds = null) {
  const excluded = exclude instanceof Set ? exclude : new Set()
  const live = liveIds instanceof Set ? liveIds : null
  return (items ?? []).filter((it) => it && (excluded.has(it.sessionId) || (live && !live.has(it.sessionId)))).map((it) => it.id)
}

// 自测入口：只是纯函数，DSH 装载插件时不看这些。
export const testables = { trashIdsOf, rowOf, splitRows, modelSelOf, fmtModel, deadItemIds, runningIdsOf, planDispatch, clampConcurrency, movePair, MOVABLE_STATES, EDITABLE_STATES, trimFinished, ALIVE_STATES, pidAlive, mergeRunning, num, validTimeZone, timeZoneOf, isMissingSessionError, isAbortError }

/** 归档集 / 回收站清单的缓存。ready=false 时第一次读还会再试；读不到不是错误，只是少滤一层。 */
let excludedCache = { at: 0, ready: false, ids: new Set(), archived: 0, trashed: 0, note: '' }

/** 模型目录的缓存（面板下拉用）：只在面板激活时读，见 /api/queue-relay/models。 */
let modelsCache = { at: 0, value: null }

/** 回收站目录名 = <时间戳>-<原会话目录名>；原目录名就是宿主认的会话 id（session-<uuid> 或裸 uuid）。 */
function trashIdsOf(names) {
  const ids = []
  for (const n of names) {
    if (typeof n !== 'string') continue
    const m = /^\d{8}T\d{6}Z-(.+)$/.exec(n)
    ids.push(m ? m[1] : n)
  }
  return ids
}

/**
 * 面板必须屏蔽的会话 id：归档集（workspaceRegistry.archivedSessionIds，宿主 registry 的持久状态，
 * 侧栏就是靠它隐藏归档会话的）∪ 回收站目录。两侧都只读，不碰宿主数据。
 */
async function excludedIds(registry) {
  if (excludedCache.ready && now() - excludedCache.at < EXCLUDE_TTL_MS) return excludedCache.ids
  const ids = new Set()
  const note = []
  let archived = 0
  try {
    const list = registry?.archivedSessionIds
    if (Array.isArray(list)) {
      for (const id of list) if (typeof id === 'string') ids.add(id)
      archived = list.length
    } else {
      note.push('archived-set-unavailable')
    }
  } catch (error) {
    note.push(`archived:read-error:${String(error?.message ?? error)}`)
  }
  let trashed = 0
  try {
    const names = await fs.readdir(TRASH_DIR)
    for (const id of trashIdsOf(names)) ids.add(id)
    trashed = names.length
  } catch {
    note.push('no-trash-dir')
  }
  excludedCache = { at: now(), ready: true, ids, archived, trashed, note: note.join(',') }
  return ids
}

/** 取一个带 abort 的 signal，停摆时统一 abort。 */
function signal() {
  const ac = new AbortController()
  aborts.add(ac)
  return { signal: ac.signal, done: () => aborts.delete(ac) }
}

function stopEngine() {
  engineGen++
  if (tickTimer) clearTimeout(tickTimer)
  tickTimer = 0
  stopSweep() // 看门狗也不留：面板全没了就一个定时器都不剩（关闭零占用）
  for (const ac of aborts) {
    try {
      ac.abort()
    } catch {
      /* 已结束 */
    }
  }
  aborts.clear()
  idleSince.clear()
  tickTargetErrors.clear()
  // 在途 tick 结束时会自己把 busy 置回 false；若这里硬清，快速重开会起第二条投递链。
  if (!tickInflight) busy = false
}

function startEngine() {
  if (tickTimer) return
  const gen = engineGen
  const loop = () => {
    tickTimer = 0
    if (!active || gen !== engineGen) return
    void (async () => {
      // 停摆后立刻重开：先等旧 tick 走完，再开始新一轮，杜绝两条投递链重叠。
      while (tickInflight) {
        try { await tickInflight } catch { /* tick 自处理 */ }
        if (!active || gen !== engineGen) return
      }
      if (!active || gen !== engineGen) return
      stateCalls++ // 每个 tick 读一次宿主会话状态：计数只可能在面板激活期间增长
      const run = tick()
      tickInflight = run
      try { await run } finally {
        if (tickInflight === run) tickInflight = null
        if (active && gen === engineGen) tickTimer = setTimeout(loop, TICK_MS)
      }
    })()
  }
  tickTimer = setTimeout(loop, TICK_MS)
}

/** 官方 state() 的三条件 idle：没在跑 + 自己队列空 + 没有等输入。 */
async function isIdle(controller, sessionId) {
  const s = signal()
  try {
    const st = await controller.state({ sessionId }, s.signal)
    if (!st) return false
    const queueEmpty = !Array.isArray(st.queue) || st.queue.length === 0
    const noPendingInput = !Array.isArray(st.pendingInput) || st.pendingInput.length === 0
    return st.running === false && queueEmpty && noPendingInput
  } finally {
    s.done()
  }
}

/** apply() 里拿到的 workspaceRegistry 取值器；deliver() 靠它判断目标会话是不是已经归档/进回收站。 */
let getRegistry = () => null

/**
 * 宿主 list 行里 running === true 的会话 id。
 * 用户自己手动发消息、此刻正在跑的会话也算「正在执行」——它要占一路并发坑，
 * 接力不能跟它抢（用户 2026-12-19 定①）。只认 === true，字段缺失不当成在跑，免得死锁。
 */
function runningIdsOf(rows) {
  const ids = []
  for (const r of Array.isArray(rows) ? rows : []) {
    if (r && r.running === true && typeof r.sessionId === 'string') ids.push(r.sessionId)
  }
  return ids
}

/**
 * 这一轮该投哪几条 —— 纯函数，好单测。规则（用户 2026-12-19 定①②）：
 *  ① 已经在跑的会话先占坑：cap=1 时「有人在做就一条都不投」，等它做完再按列表顺序往下走；
 *  ② 并发上限 cap（1..4）：还能塞几路就投几条，按 items 原顺序取，不越过你手写的顺序；
 *  ③ 目标会话必须确证空闲（state() 三条件）且空闲满 cooldownMs（60s，每会话独立计时）；
 *  ④ 同一个会话一轮里只投一条，不往同一会话连投两条。
 */
function planDispatch({ items, idle, idleSince, busy, cap, at, cooldownMs }) {
  const limit = clampConcurrency(cap)
  const busySet = busy instanceof Set ? busy : new Set(Array.isArray(busy) ? busy : [])
  const idleMap = idle instanceof Map ? idle : new Map()
  const sinceMap = idleSince instanceof Map ? idleSince : new Map()
  const picked = []
  const taken = new Set()
  let used = busySet.size
  if (used >= limit) return picked
  for (const it of Array.isArray(items) ? items : []) {
    if (used >= limit) break
    if (!it || it.state !== 'pending' || !String(it.text ?? '').trim()) continue
    const sid = it.sessionId
    if (taken.has(sid) || busySet.has(sid)) continue
    if (idleMap.get(sid) !== true) continue
    const since = sinceMap.get(sid)
    if (since == null || at - since < cooldownMs) continue
    taken.add(sid)
    picked.push(it)
    used++
  }
  return picked
}

async function deliver(controller, item, how) {
  if (sendingItems.has(item.id)) return false
  sendingItems.add(item.id)
  const prevState = item.state
  const s = signal()
  try {
    // 会话已经归档或在回收站里：宿主找不到它，投也是白投。条目标成失败并写清原因，
    // 自动接力不在它身上空转；条目本身留着，要不要删由用户决定。
    const dead = await excludedIds(getRegistry())
    if (dead.has(item.sessionId)) {
      item.state = 'failed'
      item.note = '这个会话已归档或进了回收站，投不出去（条目留在队列里，用「删」清掉）'
      await saveStore()
      await log('queue:dead', { id: item.id, sessionId: item.sessionId, how })
      return false
    }
    // A3：先落盘「正在投」并把 requestId 定死存下来，再去敲宿主。
    // 宿主在应答前崩了、或面板关掉把请求掐了，重启后看到的是 sending：
    // 到底投进去没有是不知道的，当没投过自动重投就可能把同一条指令投两遍。
    item.state = 'sending'
    item.requestId = item.requestId || newId('sq')
    item.sendingAt = now()
    const pre = await saveStore()
    if (!pre.ok) {
      // 没把「正在投」落盘就绝不能敲宿主：否则重启后会丢状态、可能重复投。
      item.state = prevState
      item.note = `投出前写盘失败，没有发送：${pre.error ?? '未知错误'}`
      await log('queue:send:save-blocked', { id: item.id, sessionId: item.sessionId, how, message: item.note })
      return false
    }
    const value = await controller.prompt(
      {
        requestId: item.requestId,
        sessionId: item.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: String(item.text) }],
        clientTimeZone: timeZoneOf(item),
      },
      s.signal,
    )
    item.state = 'sent'
    item.sentAt = now()
    delete item.note
    const post = await saveStore()
    if (!post.ok) {
      // 宿主已经收下，但落盘没成：如实标成「不确定」，不能声称已保存。
      item.state = 'unknown'
      item.note = `已投出，但落盘失败（重启后可能重复投）：${post.error ?? '未知错误'}`
      await log('queue:send:save-error', { id: item.id, sessionId: item.sessionId, how, message: item.note })
      return false
    }
    await log('queue:sent', { id: item.id, sessionId: item.sessionId, how, requestId: item.requestId, accepted: value?.accepted === true, chars: String(item.text).length })
    return true
  } catch (error) {
    const message = String(error?.message ?? error).slice(0, 200)
    // 「被掐断」和「宿主明确拒绝」是两回事（修 A3）：拒绝可以放心重投；
    // 掐断时宿主可能已经收下了，只能标成不确定，等人看一眼对方会话再定。
    const aborted = s.signal.aborted === true || /abort/i.test(message)
    if (aborted) {
      item.state = 'unknown'
      item.note = '投到一半请求被掐断（面板关掉或宿主停摆）：不确定有没有投进去（重投可能重复）'
    } else {
      item.state = 'failed'
      item.note = message
    }
    await saveStore()
    await log(aborted ? 'queue:send:unknown' : 'queue:send:error', { id: item.id, sessionId: item.sessionId, how, requestId: item.requestId, message })
    return false
  } finally {
    s.done()
    sendingItems.delete(item.id)
  }
}

/** 激活期间唯一的周期性工作：只有 active 才会被排。并发逻辑全在这。 */
async function tick() {
  if (busy || !active || lockConflict || lockError) return // 别人占着/锁不可用时不自动接力：写了也是互相盖
  busy = true
  try {
    const controller = queueController
    if (!controller) return
    // 谁在跑：宿主 list 行的 running（含用户手动发消息的会话）∪ 我们投出去还没判跑完的条目。
    // 一次 list 就够，不逐个会话问；确证空闲只对「有条目」的会话问（省 state() 调用）。
    const ls = signal()
    let rows = []
    try {
      const value = await controller.list({}, ls.signal)
      rows = Array.isArray(value?.items) ? value.items : []
    } finally { ls.done() }
    const runningSids = mergeRunning(rows, eventRunning, now(), STALE_MS)
    const pendings = store.items.filter((it) => it.state === 'pending' && String(it.text ?? '').trim())
    const probe = [...new Set([
      ...store.items.filter((it) => it.state === 'sent').map((it) => it.sessionId),
      ...pendings.map((it) => it.sessionId),
    ])]
    if (probe.length === 0 && runningSids.size === 0) return

    const idle = new Map()
    let changed = false
    let markedDone = false
    for (const sid of probe) {
      try {
        const free = await isIdle(controller, sid)
        idle.set(sid, free)
        tickTargetErrors.delete(sid)
        if (!free) {
          idleSince.delete(sid)
          continue
        }
        if (!idleSince.has(sid)) idleSince.set(sid, now())
        for (const it of store.items) {
          if (it.state === 'sent' && it.sessionId === sid && now() - (it.sentAt ?? 0) >= PROMOTE_GRACE_MS) {
            it.state = 'done'
            changed = true
            markedDone = true
          }
        }
      } catch (error) {
        // 停摆/abort 必须立刻中止整轮，不能把「被掐断」误判成目标会话不存在。
        if (!active || isAbortError(error)) throw error
        const message = String(error?.message ?? error).slice(0, 200)
        if (isMissingSessionError(error)) {
          let deadChanged = false
          for (const it of store.items) {
            if (!it || it.sessionId !== sid) continue
            const prev = it.state
            if (prev !== 'pending' && prev !== 'sending' && prev !== 'sent' && prev !== 'unknown') continue
            it.state = 'failed'
            it.note = prev === 'sent'
              ? '目标会话已不存在，无法确认这条是否跑完；已标失败，请人工确认是否跑过'
              : '目标会话不存在（可能已删除或不在当前工作区），投不出去'
            deadChanged = true
          }
          if (deadChanged) {
            changed = true
            await log('queue:dead', { sessionId: sid, reason: 'session-missing', message, how: 'tick' })
          }
          tickTargetErrors.delete(sid)
        } else {
          // 同一个坏目标只记一次日志，避免每个 tick 刷屏；但每轮仍继续探测其他会话。
          const prev = tickTargetErrors.get(sid)
          if (!prev || prev.message !== message) {
            if (tickTargetErrors.size > 500) tickTargetErrors.clear()
            tickTargetErrors.set(sid, { message, at: now() })
            await log('engine:tick:target-error', { sessionId: sid, message })
          }
        }
        idle.set(sid, false)
        idleSince.delete(sid)
      }
    }
    if (changed) {
      await saveStore()
      if (markedDone) await log('queue:marked-done', { sessions: probe.filter((sid) => idle.get(sid) === true) })
    }

    if (!store.autoOn || pendings.length === 0) return

    // 占坑的会话：list 说在跑的、以及还有 sent 条目没判跑完的；被 state() 确证空闲的让位。
    const stillSent = new Set(store.items.filter((it) => it.state === 'sent').map((it) => it.sessionId))
    const occupied = new Set()
    for (const sid of runningSids) if (idle.get(sid) !== true) occupied.add(sid)
    for (const sid of stillSent) if (idle.get(sid) !== true) occupied.add(sid)

    const picked = planDispatch({
      items: store.items,
      idle,
      idleSince,
      busy: occupied,
      cap: store.concurrency,
      at: now(),
      cooldownMs: COOLDOWN_MS,
    })
    for (const it of picked) {
      await deliver(controller, it, 'auto')
      idleSince.delete(it.sessionId)
    }
    if (picked.length > 0) {
      await log('queue:dispatch', { picked: picked.length, cap: store.concurrency, busy: occupied.size, pendings: pendings.length })
    }
  } catch (error) {
    await log('engine:tick:error', { message: String(error?.message ?? error) })
  } finally {
    busy = false
  }
}

const textOf = (blocks) =>
  (Array.isArray(blocks)
    ? blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()
    : '')
/** turn/end 的 reason.kind → 中文 */
const TURN_END_CN = {
  completed: '完成',
  aborted: '被中止',
  blocked: '被拦住',
  error: '报错',
  'max-tokens': '输出超长',
  interrupted: '被中断',
  forked: '分叉',
}

/** 只有 kind === 'user' 才是人写的——长期记忆注入也是 user/message，必须排掉 */
const humanKind = (ev) => ev?.data?.source?.kind === 'user'
/** 宿主自己拼进用户位的系统块（压缩摘要等），不算「你上次说的」 */
const HOST_PADDING = ['This is an automatically generated checkpoint', '<system-reminder>', '【记忆系统】']
const isPadding = (t) => HOST_PADDING.some((p) => t.startsWith(p))
const evModel = (ev) => {
  const s = ev?.data?.message?.source
  const parts = [s?.provider, s?.model].filter((x) => typeof x === 'string' && x)
  return parts.length ? parts.join(' / ') : null
}
const cut = (t, n) => (t.length > n ? `${t.slice(0, n)}…` : t)
const tailCut = (t, n) => (t.length > n ? `…${t.slice(-n).replace(/^[\s…]+/, '')}` : t)
/**
 * 「这个会话上次做到哪」——点会话行时按需读一次（用户 2026-12-19 定 B 方案）。
 * 实测（lab，2026-12-19）：
 *  - listEvents 对大会话只回 50 条，且 SessionEventRecord 没有 data；
 *  - filterEvents 走搜索索引，覆盖不全（老会话 0 条、大会话只有 5 条轮次记录），
 *    它的 text 还把 tool-call 混进正文，不能当回答用；
 *  - readSurface 一次就给出「当前模型面上」的完整会话（压缩后的可见版本，带原始 data），
 *    所以只用它：上一条人话、最后一次助手回复、这一轮的工具步数全从这里取。
 * 全程只读：不写回、不调 sessionStatus.mark（那会把会话标成已读）。
 */
async function peekSession(q, sessionId) {
  const t0 = now()
  try {
    if (typeof q.readSurface !== 'function') return { ok: false, error: '这个 DSH 版本没有 readSurface（读不了会话内容）', ms: now() - t0 }
    const snap = await q.readSurface(sessionId)
    const evs = (snap?.events ?? []).filter((e) => e && Number.isFinite(e.seq))
    // 上一条「人话」：从后往前。source.kind === 'user' 才是人写的；
    // 宿主自己拼的（compact-checkpoint / time-context / agent-instructions / runtime-context /
    // skill-catalog / plugin:xxx）全排掉。整个会话被压缩过的时候，原话只留在 checkpoint 里，
    // 那就退而用它，并标出来。
    let question = null
    let checkpoint = null
    let boundary = 0
    for (let i = evs.length - 1; i >= 0; i--) {
      const e = evs[i]
      if (e.type !== 'user/message') continue
      const text = textOf(e.data?.content)
      if (!text || isPadding(text)) continue
      const kind = e.data?.source?.kind
      if (kind === 'compact-checkpoint') {
        checkpoint ??= { at: e.time, chars: text.length, text: cut(text, 1400), from: 'checkpoint' }
        continue
      }
      if (kind !== 'user') continue
      question = { at: e.time, chars: text.length, text: cut(text, 1400), from: 'user' }
      boundary = e.seq
      break
    }
    question ??= checkpoint

    // 最后一次助手回复：只取 text 块（reasoning / tool-call 都不算回答）
    let answer = null
    for (let i = evs.length - 1; i >= 0; i--) {
      const e = evs[i]
      if (e.type !== 'assistant/message') continue
      const text = textOf(e.data?.message?.content)
      if (!text) continue
      // textCapped：正文只带了前 4000 字。面板点「展开全文」时必须让用户看得见「还有更多没显示」，
      // 不能把截断后的正文当成整篇（修整体审查 B7）。
      answer = { at: e.time, chars: text.length, text: cut(text, 4000), textCapped: text.length > 4000, tail: tailCut(text, 900), model: evModel(e) }
      break
    }

    // 这一轮做了多少步工具、最后调了哪几个：都从助手消息的 tool-call 块里读，免费
    let steps = 0
    const actions = []
    for (const e of evs) {
      if (e.type !== 'assistant/message' || e.seq < boundary) continue
      for (const b of e.data?.message?.content ?? []) {
        if (b?.type !== 'tool-call' || typeof b.name !== 'string') continue
        steps++
        actions.push(b.name)
      }
    }

    // 上轮为什么停：面上的事件里没有 turn/end，所以从尾部小窗口里找一次（找不到就不显示）
    let end = null
    const through = snap?.capturedThroughSeq
    if (Number.isFinite(through) && typeof q.readEvent === 'function') {
      try {
        const win = await q.readEvent({ sessionId, seq: through, before: 24, after: 0 })
        const tail = Array.isArray(win?.events) ? win.events : []
        for (let i = tail.length - 1; i >= 0; i--) {
          const e = tail[i]
          if (e?.type !== 'turn/end') continue
          const kind = e.data?.reason?.kind
          end = { kind: kind ?? null, reasonCn: TURN_END_CN[kind] ?? '结束', at: e.time }
          break
        }
      } catch {
        // 读不到就少一行信息，不影响问答
      }
    }

    return {
      ok: true, ms: now() - t0, events: evs.length,
      empty: !question && !answer,
      question, answer, end, steps, whole: !boundary, actions: actions.slice(-3),
    }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), ms: now() - t0 }
  }
}

let queueController = null

export function apply(ctx, config) {
  // 装载时不激活：active 恒为 false，等面板来 open。
  applyConfig(config)
  wireStatus(ctx)
  // 先定数据目录（含旧数据搬迁）→ 再抢锁 → 再读队列：同一份数据被两个实例同时写会互相盖掉（修 T3.4）。
  // 路由先注册但每个 handler 都等 ready：否则极早到达的请求会在 loadStore 前读到空 store，甚至被随后加载覆盖。
  const ready = (async () => {
    try {
      await initPaths()
      await acquireLock()
      await loadStore()
      await log('plugin:load', {
        items: store.items.length, autoOn: store.autoOn, concurrency: store.concurrency,
        lock: lockConflict ? `conflict:${lockConflict.pid}` : lockError ? `error:${lockError}` : 'held',
        dir: DATA_DIR, helper: dataNote.helper, migrated: dataNote.migrated, schema: Config ? 'schemastery' : 'none',
      })
    } catch (error) {
      await log('plugin:init:error', { message: String(error?.message ?? error) })
    }
  })()

    ctx.inject(['webServer', 'sessionController'], (sctx) => {
      const webServer = sctx.webServer
      queueController = sctx.sessionController
      // sessionQuery 是 optional 服务：拿不到就 null，绝不能让装载失败
      let querySvc
      const sessionQuery = () => {
        if (querySvc !== undefined) return querySvc
        try {
          querySvc = (typeof sctx.get === 'function' ? sctx.get('sessionQuery') : sctx.sessionQuery) ?? null
        } catch {
          querySvc = null
        }
        return querySvc
      }

      // 同样是 optional 服务：workspaceRegistry 给归档集，modelController 给模型目录。
      // 拿不到就少那一项功能，不许拖垮装载。
      let registrySvc
      let modelSvc
      const optional = (key) => {
        try {
          return (typeof sctx.get === 'function' ? sctx.get(key) : sctx[key]) ?? null
        } catch {
          return null
        }
      }
      const registryOf = () => (registrySvc !== undefined ? registrySvc : (registrySvc = optional('workspaceRegistry')))
      const modelCtl = () => (modelSvc !== undefined ? modelSvc : (modelSvc = optional('modelController')))
      getRegistry = registryOf

      /**
       * 面板令牌（修整体审查 A4）。/open 发一个只活在内存里的随机令牌；之后每个会改状态、
       * 或会把会话正文回给调用方的路由都必须带 panelId + token，否则 403。
       * 边界：DSH 登录态才是真实边界。同一登录态下的同源页面本来就能调 /open 再拿令牌；
       * 这张令牌只挡没拿到面板句柄的请求、误触和过期句柄，不能宣传成防同源标签页/配对手机。
       * 顺带把这一格面板的心跳刷新（这些请求本身就证明面板活着）。
       */
      /** opts.allowLocked = true 只给「接管锁」这一条用：别的写在冲突期间一律挡，
       *  不然冲突状态下连解锁的按钮都按不动，就死锁了。 */
      const verifyPanel = (body) => {
        const pid = String(body?.panelId ?? '')
        const p = panels.get(pid)
        if (!pid || !p) return { ok: false, code: 403, error: '没有开着的面板（panelId 无效或已过期）' }
        if (!body?.token || body.token !== p.token) return { ok: false, code: 403, error: '面板令牌不符' }
        return { ok: true, panel: p }
      }
      const touchPanel = (p) => { p.beat = now(); lastBeat = p.beat }
      const panelAuth = async (req) => {
        const body = await readJson(req).catch(() => ({}))
        const v = verifyPanel(body)
        if (v.ok) touchPanel(v.panel)
        return { ...v, body }
      }
      const guarded = async (req, opts = {}) => {
        const a = await panelAuth(req)
        if (!a.ok) return a
        if (!opts.allowLocked && (lockConflict || lockError)) return { body: a.body, ok: false, code: 409, error: lockProblem() ?? '另一个实例占着同一份队列数据' }
        return a
      }

      /** 落盘并把写盘失败暴露出来（修 A2）：返回错误文本，null = 写住了。 */
      const persist = async () => {
        const r = await saveStore()
        return r && r.ok === false ? (r.error ?? '写盘失败') : null
      }

    const routes = [
      // 接管（修 T3.4）：确认只有自己在用（那边的实例其实已经关了、或那个 pid 是别的程序），
      // 就把锁抢过来，写路由恢复可用。要带面板令牌——不能让外部脚本替用户做这个决定。
      { kind: 'exact', path: '/api/queue-relay/lock/takeover', handler: async (req, res) => {
          const g = await guarded(req, { allowLocked: true })
          if (!g.ok) return sendJson(res, g.code, { error: g.error })
          const was = lockConflict
          const ok = await writeLock()
          if (!ok) {
            if (!lockConflict) lockConflict = was // 接管失败仍保持原只读状态
            return sendJson(res, 500, { error: `接管失败：${lockError ?? '锁文件写不进去'}`, lock: lockConflict ? { conflict: true, pid: lockConflict.pid, at: lockConflict.at, note: lockNote() } : { conflict: false } })
          }
          lockConflict = null
          await log('queue:lock:takeover', { from: was?.pid ?? null, to: process.pid })
          sendJson(res, 200, { ok: true, lock: { conflict: false }, tookFrom: was?.pid ?? null, rev: storeRev })
        } },

      // 面板取数据：只有激活时才读宿主会话摘要，关闭状态一次都不读。
      // 滤掉三样：归档的、进回收站的（excludedIds）、空白会话（blank）；手动隐藏的另发到 hidden，给【已隐藏】浮层。
      { kind: 'exact', path: '/api/queue-relay/queue', handler: async (req, res) => {
          const body = await readJson(req).catch(() => ({}))
          const hasCredential = Boolean(body && (body.panelId || body.token))
          const auth = verifyPanel(body)
          if (hasCredential && !auth.ok) return sendJson(res, auth.code, { error: auth.error })
          if (auth.ok) touchPanel(auth.panel)
          // 无凭证只回「面板是否开着 / 读了几次」这种脱敏状态：关闭后看门狗诊断仍能用，
          // 但拿不到 items、drafts、sessions、数据目录这些内容。带错凭证则直接 403。
          if (!auth.ok) {
            return sendJson(res, 200, {
              active, panels: panels.size, rev: storeRev, stateCalls,
              autoOn: store.autoOn, concurrency: store.concurrency, maxConcurrency: MAX_CONCURRENCY,
              maxText: MAX_TEXT, items: [], sessions: [], hidden: [], dead: [], running: [],
              ignoredCount: 0, drafts: {}, listAt: 0,
              lock: lockConflict ? { conflict: true } : lockError ? { conflict: false, error: true } : { conflict: false },
              status: { wired: statusWired, events: statusEvents, tickMs: TICK_MS, staleMs: STALE_MS },
              sanitized: true,
            })
          }
          const out = {
            active, autoOn: store.autoOn, concurrency: store.concurrency, maxConcurrency: MAX_CONCURRENCY,
            items: store.items, sessions: [], hidden: [], dead: [], running: [],
            ignoredCount: store.ignored.length, drafts: store.drafts, stateCalls,
            // rev：面板用它丢掉比自己本地旧的快照；panels：几个面板挂着；maxText：输入上限（面板当场拦住）
            rev: storeRev, panels: panels.size, maxText: MAX_TEXT, listAt: 0,
            // lock：同一份队列数据是不是被别的 DSH 实例占着（占着 = 这里只读，写一律 409）
            lock: lockConflict ? { conflict: true, pid: lockConflict.pid, at: lockConflict.at, note: lockNote() } : lockError ? { conflict: false, error: true, note: lockProblem() } : { conflict: false },
            // 数据落在哪 / 迁移情况 / 状态事件是否听上了：出问题时面板上能看到，不用翻日志
            data: dataNote,
            status: { wired: statusWired, events: statusEvents, tickMs: TICK_MS, staleMs: STALE_MS },
          }
          if (active && queueController) {
            stateCalls++
            const s = signal()
            try {
              const value = await queueController.list({}, s.signal)
              const exclude = await excludedIds(registryOf())
              const split = splitRows(value?.items ?? [], exclude, store.ignored)
              out.sessions = split.kept
              out.hidden = split.hidden
              // 此刻正在执行的会话（含用户手动发消息的）：面板把它标成「首位 · 等它跑完」，并显示占了几路
              out.running = [...mergeRunning(value?.items ?? [], eventRunning, now(), STALE_MS)]
              // 队列条目里目标会话已经不在了的那些：面板标出来、禁掉「投」，但不偷偷删用户写的条目
              const liveIds = new Set((value?.items ?? []).filter((r) => r && typeof r.sessionId === 'string').map((r) => r.sessionId))
              out.dead = deadItemIds(store.items, exclude, liveIds)
              out.listAt = now()
              // 滤掉了多少：面板不显示，出问题时日志和 /queue 里能看到（host = 宿主 list 原始行数）
              out.filtered = { host: (value?.items ?? []).length, archived: excludedCache.archived, trashed: excludedCache.trashed, dropped: split.dropped, blank: split.blank, note: excludedCache.note }
            } catch (error) {
              out.listError = String(error?.message ?? error)
            } finally {
              s.done()
            }
          }
          sendJson(res, 200, out)
        } },

      // 模型目录：面板每行的下拉用它。只在面板激活时读，读一次缓存 5 分钟。
      { kind: 'exact', path: '/api/queue-relay/models', handler: async (req, res) => {
          if (!active) return sendJson(res, 409, { error: '面板未激活（本页没开着）' })
          const auth = await panelAuth(req)
          if (!auth.ok) return sendJson(res, auth.code, { error: auth.error })
          if (modelsCache.at && now() - modelsCache.at < MODELS_TTL_MS) return sendJson(res, 200, modelsCache.value)
          const ctl = modelCtl()
          if (!ctl || typeof ctl.catalog !== 'function') return sendJson(res, 503, { error: '宿主模型服务未就绪' })
          try {
            const c = await ctl.catalog()
            const groups = (Array.isArray(c?.groups) ? c.groups : [])
              .map((g) => ({
                id: typeof g?.id === 'string' ? g.id : null,
                name: typeof g?.name === 'string' ? g.name : (g?.id ?? 'provider'),
                models: (Array.isArray(g?.models) ? g.models : [])
                  .filter((m) => typeof m?.id === 'string')
                  .map((m) => ({ id: m.id, name: typeof m.name === 'string' ? m.name : m.id, badge: typeof m.badge === 'string' ? m.badge : null })),
              }))
              .filter((g) => g.models.length > 0)
            // routable：宿主认为能路由的 provider 名单。groups 里没有的（例如官方通道在某些 profile 下），
            // 面板没法列出它的模型，但排查时看得见，不至于以为「模型丢了」。
            const value = {
              groups,
              defaultModel: fmtModel(c?.default) ?? null,
              routable: Array.isArray(c?.routableProviders) ? c.routableProviders : [],
              failures: Array.isArray(c?.failures) ? c.failures.length : 0,
            }
            modelsCache = { at: now(), value }
            await log('model:catalog', { groups: groups.length, models: groups.reduce((n, g) => n + g.models.length, 0) })
            sendJson(res, 200, value)
          } catch (error) {
            await log('model:catalog:error', { message: String(error?.message ?? error) })
            sendJson(res, 500, { error: String(error?.message ?? error) })
          }
        } },

      // 列表里直接切模型：走官方 sessionController.selectModel({sessionId, provider, model})。
      // 官方语义是「先显式 resume 这个会话，再后台把默认模型也存上」——所以切一次会唤醒该会话、
      // 并连带改掉「新会话默认模型」（用户 2026-12-19 知情选择）。日志只记模型名，不记消息正文。
      { kind: 'exact', path: '/api/queue-relay/model', handler: async (req, res) => {
          if (!active) return sendJson(res, 409, { error: '面板未激活（本页没开着）' })
          if (!queueController || typeof queueController.selectModel !== 'function') return sendJson(res, 503, { error: '宿主没有 selectModel 这个方法' })
          const g = await guarded(req)
          if (!g.ok) return sendJson(res, g.code, { error: g.error })
          const body = g.body
          const sessionId = String(body?.sessionId ?? '')
          const provider = String(body?.provider ?? '')
          const model = String(body?.model ?? '')
          if (!sessionId || !provider || !model) return sendJson(res, 400, { error: 'sessionId / provider / model 都要有' })
          const effort = typeof body?.reasoningEffort === 'string' && body.reasoningEffort ? body.reasoningEffort : null
          const t0 = now()
          try {
            const v = await queueController.selectModel({ sessionId, provider, model, ...(effort ? { reasoningEffort: effort } : {}) })
            await log('session:model', { sessionId, provider, model, ms: now() - t0 })
            sendJson(res, 200, { ok: true, rev: storeRev, selected: fmtModel(v?.selection ?? v) ?? `${provider} / ${model}` })
          } catch (error) {
            await log('session:model:error', { sessionId, provider, model, message: String(error?.message ?? error) })
            sendJson(res, 502, { error: String(error?.message ?? error) })
          }
        } },

      // 草稿落盘：面板输入框的内容存进 queue.json，切走/重启都在。空文本 = 删掉该会话的草稿。
      // 日志只记字数，不把内容写进日志文件。
      { kind: 'exact', path: '/api/queue-relay/draft', handler: async (req, res) => {
          const g = await guarded(req)
          if (!g.ok) return sendJson(res, g.code, { error: g.error })
          const body = g.body
          const sessionId = String(body?.sessionId ?? '')
          if (!sessionId) return sendJson(res, 400, { error: 'sessionId 不能为空' })
          const raw = String(body?.text ?? '')
          // 超长不再静默截断（修整体审查 B4）：截了用户以为整段存住了，其实尾巴已经没了
          if (raw.length > MAX_TEXT) {
            return sendJson(res, 400, { error: `草稿太长：${raw.length} 字，上限 ${MAX_TEXT} 字（内容留在输入框里，没存）` })
          }
          const seq = Number(body?.draftSeq)
          const hasSeq = Number.isFinite(seq) && seq > 0
          if (hasSeq && seq < (lastDraftSeq.get(sessionId) ?? 0)) {
            // 同一份草稿的旧请求晚到了：直接回成功但不改写，避免把用户刚敲的新内容顶掉。
            const chars = (store.drafts[sessionId] ?? '').length
            await log('panel:draft:stale', { sessionId, chars })
            return sendJson(res, 200, { ok: true, rev: storeRev, chars, saveError: null, stale: true })
          }
          if (hasSeq) lastDraftSeq.set(sessionId, seq)
          const text = raw.trim()
          if (text) store.drafts[sessionId] = text
          else delete store.drafts[sessionId]
          const saveError = await persist()
          await log('panel:draft', { sessionId, chars: text.length })
          sendJson(res, 200, { ok: !saveError, rev: storeRev, chars: text.length, saveError })
        } },

      // 点会话行时按需读「上次做到哪」。只在面板激活时允许；日志只记耗时不记内容。
      { kind: 'exact', path: '/api/queue-relay/peek', handler: async (req, res) => {
          if (!active) return sendJson(res, 409, { error: '面板未激活（本页没开着）' })
          // 这条会把会话正文回给调用方，所以也必须验面板令牌（修 A4）
          const g = await guarded(req)
          if (!g.ok) return sendJson(res, g.code, { error: g.error })
          const body = g.body
          const sessionId = String(body?.sessionId ?? '')
          if (!sessionId) return sendJson(res, 400, { error: 'sessionId 不能为空' })
          const q = sessionQuery()
          if (!q || typeof q.readSurface !== 'function') {
            await log('peek:unavailable', { sessionId })
            return sendJson(res, 503, { error: '宿主会话读取服务（sessionQuery.readSurface）不可用' })
          }
          stateCalls++
          const out = await peekSession(q, sessionId)
          await log('peek:read', { sessionId, ms: out.ms ?? null, events: out.events ?? null, steps: out.steps ?? null, error: out.error ?? null })
          sendJson(res, out.ok ? 200 : 500, out)
        } },

      // 面板挂载：记一格面板，回一个只在内存里的令牌（面板把它存 ref，之后每个写请求都带上）。
      // 同一个 panelId 再 open（刷新，或被看门狗判掉之后重连）沿用原令牌，并把它记回来。
      { kind: 'exact', path: '/api/queue-relay/open', handler: async (req, res) => {
          const body = await readJson(req).catch(() => ({}))
          const pid = String(body?.panelId ?? '')
          if (!pid) return sendJson(res, 400, { error: 'panelId 不能为空' })
          const existed = panels.has(pid)
          if (!existed && panels.size >= PANELS_CAP) return sendJson(res, 429, { error: `面板格数已达上限 ${PANELS_CAP}，先关掉不用的面板` })
          const token = issueToken(pid)
          panels.set(pid, { token, beat: now() })
          lastBeat = now()
          startSweep()
          syncActive(existed ? 'open-reopen' : 'open')
          sendJson(res, 200, { active, token, panels: panels.size, reopened: existed, rev: storeRev })
        } },

      // 心跳。被看门狗判掉过的面板，下一次心跳会把自己记回来 = 引擎重新跑起来。
      // 窗口最小化/被遮挡时 Chromium 把定时器拖到几十秒一次，短暂停摆不可避免，
      // 但不再需要把面板切走再切回来才能恢复（修 A1 的「僵尸面板」那半边）。
      { kind: 'exact', path: '/api/queue-relay/keepalive', handler: async (req, res) => {
          const body = await readJson(req).catch(() => ({}))
          const pid = String(body?.panelId ?? '')
          const token = String(body?.token ?? '')
          const p = panels.get(pid)
          if (!p) {
            // 掉线过的面板要记回来，必须拿得出宿主当初发给它的那张令牌；自己编的不认。
            const iss = issued.get(pid)
            if (!pid || !iss) return sendJson(res, 403, { error: '这个面板没在宿主这儿登记过，重开面板即可恢复' })
            if (!token) return sendJson(res, 403, { error: '面板令牌丢了，重开面板即可恢复' })
            if (token !== iss.token) return sendJson(res, 403, { error: '面板令牌不符' })
            iss.at = now()
            panels.set(pid, { token, beat: now() })
            lastBeat = now()
            startSweep()
            await log('engine:revive', { panelId: pid, panels: panels.size })
            syncActive('keepalive-reopen')
            return sendJson(res, 200, { active, revived: true, panels: panels.size, token })
          }
          if (!token || token !== p.token) return sendJson(res, 403, { error: '面板令牌不符' })
          p.beat = now()
          lastBeat = p.beat
          sendJson(res, 200, { active, panels: panels.size })
        } },

      // 只注销自己那一格：别的窗口还开着面板时引擎继续跑（修 A1 的「被你关掉」那半边）。
      { kind: 'exact', path: '/api/queue-relay/close', handler: async (req, res) => {
          const body = await readJson(req).catch(() => ({}))
          const pid = String(body?.panelId ?? '')
          if (!pid) return sendJson(res, 400, { error: 'panelId 不能为空' })
          const token = String(body?.token ?? '')
          const p = panels.get(pid)
          const iss = issued.get(pid)
          // 认得出令牌才关得掉：不然猜到 panelId 就能把别人窗口里开着的面板踢下线。
          if (p) {
            if (token !== p.token) return sendJson(res, 403, { error: '面板令牌不符' })
          } else if (iss) {
            // 面板已被看门狗判掉，但 issued 里还留着身份：只有原令牌才能作废它。
            if (token !== iss.token) return sendJson(res, 403, { error: '面板令牌不符' })
          } else {
            return sendJson(res, 200, { active, panels: panels.size })
          }
          const had = panels.delete(pid)
          issued.delete(pid) // 这一格身份作废：想再写就得重新 open 领新令牌
          syncActive('close')
          await log('engine:panel-close', { panelId: pid, had, left: panels.size })
          sendJson(res, 200, { active, panels: panels.size })
        } },

      { kind: 'exact', path: '/api/queue-relay/enqueue', handler: async (req, res) => {
          const g = await guarded(req)
          if (!g.ok) return sendJson(res, g.code, { error: g.error })
          const body = g.body
          const sessionId = String(body?.sessionId ?? '')
          const raw = String(body?.text ?? '')
          const text = raw.trim()
          if (!sessionId || !text) return sendJson(res, 400, { error: 'sessionId 与 text 都不能为空' })
          // 超长明确拒绝，不再静默截断（修整体审查 B4）
          if (raw.length > MAX_TEXT) {
            return sendJson(res, 400, { error: `太长：${raw.length} 字，上限 ${MAX_TEXT} 字（拆成两条排入）` })
          }
          // 目标会话已经归档/进回收站：当场说清楚，别排进去了等它失败（修整体审查 B2）
          const exclude = await excludedIds(registryOf())
          if (exclude.has(sessionId)) return sendJson(res, 409, { error: '这个会话已经归档或进了回收站，排进去也投不出去' })
          // 不存在的目标不要排进来：否则 tick 每轮都要为一个永远找不到的会话报错。
          if (!queueController || typeof queueController.list !== 'function') {
            return sendJson(res, 503, { error: '宿主会话服务未就绪，没排入' })
          }
          const ls = signal()
          try {
            const value = await queueController.list({}, ls.signal)
            const exists = (value?.items ?? []).some((r) => r && r.sessionId === sessionId)
            if (!exists) return sendJson(res, 404, { error: '目标会话不存在（可能已删除或不在当前工作区），没排入' })
          } catch (error) {
            const message = String(error?.message ?? error)
            await log('queue:enqueue:target-check-error', { sessionId, message })
            return sendJson(res, 502, { error: `查目标会话失败，没排入：${message}` })
          } finally { ls.done() }
          const clientTimeZone = validTimeZone(body?.clientTimeZone)
          // 条目总数上限（修 C5）：先自动清最早的「跑完」的腾地方；腾不出来就明确拒绝，
          // 绝不悄悄丢用户还没跑的东西。
          if (store.items.length >= MAX_ITEMS) {
            const trimmed = trimFinished(store.items, MAX_ITEMS - 1)
            if (trimmed > 0) await log('queue:auto-prune', { trimmed, cap: MAX_ITEMS })
            if (store.items.length >= MAX_ITEMS) {
              return sendJson(res, 409, { error: `条目已到上限 ${MAX_ITEMS} 条（清掉「跑完」的也腾不出地方），先清理或手动删几条` })
            }
          }
          const item = { id: newId('q'), sessionId, text, state: 'pending', createdAt: now(), ...(clientTimeZone ? { clientTimeZone } : {}) }
          store.items.push(item)
          const enqSeq = Number(body?.draftSeq)
          if (Number.isFinite(enqSeq) && enqSeq > 0) {
            // 排入清掉草稿时立一道序号墙：排入前发出、排入后才到的旧草稿请求会被挡掉。
            lastDraftSeq.set(sessionId, Math.max(lastDraftSeq.get(sessionId) ?? 0, enqSeq))
          }
          delete store.drafts[sessionId] // 已排入的草稿不再留着
          const saveError = await persist()
          await log('queue:enqueue', { id: item.id, sessionId, chars: text.length })
          sendJson(res, saveError ? 500 : 200, {
            ok: !saveError, item, items: store.items, rev: storeRev, saveError,
            error: saveError ? `已记下但落盘失败（重启会丢）：${saveError}` : undefined,
          })
        } },

      { kind: 'exact', path: '/api/queue-relay/update', handler: async (req, res) => {
          const g = await guarded(req)
          if (!g.ok) return sendJson(res, g.code, { error: g.error })
          const body = g.body
          const item = store.items.find((it) => it.id === String(body?.id ?? ''))
          if (!item) return sendJson(res, 404, { error: '条目不存在' })
          // 先把正文修改验完再动存储，避免「正文已经改了、换位失败」这种半截写入。
          let nextText = null
          if (typeof body?.text === 'string') {
            if (!EDITABLE_STATES.has(item.state)) {
              const why = (item.state === 'sending' || item.state === 'sent')
                ? '这条正在执行，不能改正文'
                : (item.state === 'unknown' ? '这条不确定是否已投出，不能改正文' : '这条已经结束，不能改正文')
              return sendJson(res, 409, { error: why })
            }
            const t = body.text.trim()
            if (!t) return sendJson(res, 400, { error: '条目正文不能改成空' })
            if (body.text.length > MAX_TEXT) return sendJson(res, 400, { error: `太长：${body.text.length} 字，上限 ${MAX_TEXT} 字` })
            nextText = t
          }
          // ↑↓ 只在「还没排完」的条目之间换，跑完/失败的不参与（修 B3：以前跟邻居换，
          // 邻居多半是 done 条目，而显示又按正在跑的重排过，点了像没反应）。
          let moved = null
          if (body?.move === 'up' || body?.move === 'down') {
            if (!MOVABLE_STATES.has(item.state)) return sendJson(res, 409, { error: '这条已经排完了，不用挪' })
            moved = movePair(store.items, item.id, body.move)
            if (!moved) {
              return sendJson(res, 409, { error: `${body.move === 'up' ? '前面' : '后面'}没有还在排的条目可换（跑完 / 失败的不参与换位）` })
            }
            await log('queue:move', { id: item.id, dir: body.move, from: moved.from, to: moved.to })
          }
          if (nextText !== null) {
            const before = item.text
            item.text = nextText
            if (before !== nextText) await log('queue:edit', { id: item.id, sessionId: item.sessionId, chars: nextText.length })
          }
          const saveError = await persist()
          sendJson(res, saveError ? 500 : 200, {
            ok: !saveError, items: store.items, moved, rev: storeRev, saveError,
            error: saveError ? `已改但落盘失败（重启会丢）：${saveError}` : undefined,
          })
        } },

      { kind: 'exact', path: '/api/queue-relay/remove', handler: async (req, res) => {
          const g = await guarded(req)
          if (!g.ok) return sendJson(res, g.code, { error: g.error })
          const body = g.body
          const id = String(body?.id ?? '')
          const before = store.items.length
          store.items = store.items.filter((it) => it.id !== id)
          const saveError = await persist()
          await log('queue:remove', { id, dropped: before !== store.items.length })
          sendJson(res, saveError ? 500 : 200, {
            ok: !saveError, items: store.items, rev: storeRev, saveError,
            error: saveError ? `已删但落盘失败（重启可能还在）：${saveError}` : undefined,
          })
        } },

      // 「不确定有没有投进去」的条目：人看一眼对方会话，确认跑完了就按这个收尾（修 A3）。
      // 插件自己绝不把 unknown 当跑完或当没投过——只有人按才算。
      { kind: 'exact', path: '/api/queue-relay/confirm', handler: async (req, res) => {
          const g = await guarded(req)
          if (!g.ok) return sendJson(res, g.code, { error: g.error })
          const body = g.body
          const item = store.items.find((it) => it.id === String(body?.id ?? ''))
          if (!item) return sendJson(res, 404, { error: '条目不存在' })
          if (item.state === 'sending') return sendJson(res, 409, { error: '这条正在投，等它落地再确认' })
          const from = item.state
          item.state = 'done'
          item.doneAt = now()
          item.note = '你确认它跑完了'
          const saveError = await persist()
          await log('queue:confirm', { id: item.id, sessionId: item.sessionId, from })
          sendJson(res, saveError ? 500 : 200, {
            ok: !saveError, item, items: store.items, rev: storeRev, saveError,
            error: saveError ? `已确认但落盘失败（重启会回到旧状态）：${saveError}` : undefined,
          })
        } },

      // 按「清理」才做的收尾（修 C5）：跑完的条目、目标会话已归档 / 进回收站的条目、
      // 以及这些会话留下的草稿和隐藏记录一起清掉。还在排 / 正在投 / 不确定 / 失败的不动。
      { kind: 'exact', path: '/api/queue-relay/prune', handler: async (req, res) => {
          const g = await guarded(req)
          if (!g.ok) return sendJson(res, g.code, { error: g.error })
          const gone = await excludedIds(registryOf())
          const goneHas = (sid) => gone.size > 0 && gone.has(sid)
          const before = store.items.length
          const dropped = { done: 0, gone: 0 }
          const kept = []
          for (const it of store.items) {
            if (!ALIVE_STATES.has(it.state) && it.state !== 'failed') { dropped.done++; continue }
            if (goneHas(it.sessionId) && it.state !== 'pending' && it.state !== 'sending' && it.state !== 'unknown') { dropped.gone++; continue }
            kept.push(it)
          }
          const trimmed = trimFinished(kept, MAX_ITEMS)
          store.items = kept
          const draftsGone = Object.keys(store.drafts).filter(goneHas)
          for (const sid of draftsGone) delete store.drafts[sid]
          const ignoredBefore = store.ignored.length
          store.ignored = store.ignored.filter((sid) => !goneHas(sid))
          const ignoredGone = ignoredBefore - store.ignored.length
          const saveError = await persist()
          await log('queue:prune', { ...dropped, trimmed, items: `${before}→${store.items.length}`, drafts: draftsGone.length, ignored: ignoredGone })
          sendJson(res, saveError ? 500 : 200, {
            ok: !saveError, dropped, trimmed, drafts: draftsGone.length, ignored: ignoredGone,
            before, after: store.items.length, cap: MAX_ITEMS, rev: storeRev, saveError,
            error: saveError ? `已清理但落盘失败（重启会回来）：${saveError}` : undefined,
          })
        } },

      { kind: 'exact', path: '/api/queue-relay/auto', handler: async (req, res) => {
          const g = await guarded(req)
          if (!g.ok) return sendJson(res, g.code, { error: g.error })
          const body = g.body
          store.autoOn = body?.on === true
          const saveError = await persist()
          await log('queue:auto', { on: store.autoOn, active })
          sendJson(res, saveError ? 500 : 200, { ok: !saveError, autoOn: store.autoOn, rev: storeRev, saveError })
        } },

      // 并发路数（用户 2026-12-19：Xpark 双机串联后支持 2–4 路）。只影响自动接力同时投几条；
      // 手动点「投」不受它限制。脏值一律钳到 1..4，落盘保留。
      { kind: 'exact', path: '/api/queue-relay/concurrency', handler: async (req, res) => {
          const g = await guarded(req)
          if (!g.ok) return sendJson(res, g.code, { error: g.error })
          const body = g.body
          store.concurrency = clampConcurrency(body?.n)
          const saveError = await persist()
          await log('queue:concurrency', { n: store.concurrency, active })
          sendJson(res, saveError ? 500 : 200, {
            ok: !saveError, concurrency: store.concurrency, maxConcurrency: MAX_CONCURRENCY, rev: storeRev, saveError,
          })
        } },

      // 只用于自证客户端半跑没跑（面板装载那一刻打一次），不参与任何调度。
      // 有面板开着时要求有效令牌，避免任意同登录态脚本往日志里灌内容；面板没开时允许装载探针，
      // 但 note 限长且去掉换行（不写任意长/多行日志）。
      { kind: 'exact', path: '/api/queue-relay/ping', handler: async (req, res) => {
          const body = await readJson(req).catch(() => ({}))
          const hasCredential = Boolean(body && (body.panelId || body.token))
          const auth = verifyPanel(body)
          if (hasCredential) {
            if (!auth.ok) return sendJson(res, auth.code, { error: auth.error })
            touchPanel(auth.panel)
          } else if (active) {
            return sendJson(res, 403, { error: '面板已激活，ping 需要有效的面板令牌' })
          }
          const note = String(body?.note ?? '').replace(/[\r\n\t]+/g, ' ').slice(0, 300)
          await log('client:ping', { note })
          sendJson(res, 200, { ok: true })
        } },

      // 在同一目录下开一个空白会话（接力时「下一步另起一炉」是真需求）。
      // 必须带 cwd：SessionCreateRequest 不带 cwd 建出来的会话没有工作区归属，侧栏根本不显示。
      { kind: 'exact', path: '/api/queue-relay/new', handler: async (req, res) => {
          if (!queueController) return sendJson(res, 503, { error: '宿主会话服务未就绪' })
          const g = await guarded(req)
          if (!g.ok) return sendJson(res, g.code, { error: g.error })
          const body = g.body
          const src = String(body?.sessionId ?? '')
          if (!src) return sendJson(res, 400, { error: '必须带 sessionId：新会话要沿用它的工作目录' })
          try {
            let cwd
            const s = signal()
            try {
              const v = await queueController.list({}, s.signal)
              cwd = (v?.items ?? []).find((r) => r.sessionId === src)?.cwd
            } finally { s.done() }
            if (!cwd) return sendJson(res, 400, { error: '找不到那个会话的目录，不敢凭空建会话' })
            const v = await queueController.create({ cwd })
            await log('session:create', { sessionId: v?.sessionId ?? null, cwd: cwd ?? null })
            sendJson(res, 200, { ok: true, sessionId: v?.sessionId ?? null, cwd: cwd ?? null })
          } catch (error) {
            await log('session:create:error', { message: String(error?.message ?? error) })
            sendJson(res, 500, { error: String(error?.message ?? error) })
          }
        } },

      // 面板本地隐藏/恢复某个会话行（只改自己的 queue.json，不碰宿主数据）。
      { kind: 'exact', path: '/api/queue-relay/ignore', handler: async (req, res) => {
          const g = await guarded(req)
          if (!g.ok) return sendJson(res, g.code, { error: g.error })
          const body = g.body
          const sessionId = String(body?.sessionId ?? '')
          if (body?.all === true) {
            store.ignored = []
          } else {
            if (!sessionId) return sendJson(res, 400, { error: '缺少 sessionId' })
            if (body?.on === false) store.ignored = store.ignored.filter((x) => x !== sessionId)
            else if (!store.ignored.includes(sessionId)) store.ignored.push(sessionId)
          }
          const saveError = await persist()
          await log('session:ignore', { sessionId: body?.all === true ? '(cleared)' : sessionId, ignored: store.ignored.length })
          sendJson(res, saveError ? 500 : 200, {
            ok: !saveError, ignored: store.ignored.length, rev: storeRev, saveError,
            error: saveError ? `已改但落盘失败（重启会回到旧状态）：${saveError}` : undefined,
          })
        } },

      // 手动投一条：不看冷却、不看 idle，只走官方 mode:'queue'（对方忙就进它自己队列）。
      { kind: 'exact', path: '/api/queue-relay/send', handler: async (req, res) => {
          const g = await guarded(req)
          if (!g.ok) return sendJson(res, g.code, { error: g.error })
          const body = g.body
          const item = store.items.find((it) => it.id === String(body?.id ?? ''))
          if (!item) return sendJson(res, 404, { error: '条目不存在' })
          // 正在投 / 已投出 / 已跑完的条目不能再点一次：那就是把同一条指令投两遍（修 A3）。
          if (item.state === 'sending' || sendingItems.has(item.id)) return sendJson(res, 409, { error: '这条正在投，先等一下（要重投「不确定」的条目，先看清对方会话里有没有）' })
          if (item.state === 'sent') return sendJson(res, 409, { error: '这条已经投出（还在等跑完），不能重复投；先确认或等它结束' })
          if (item.state === 'done') return sendJson(res, 409, { error: '这条已经跑完，不能重复投；要再发请新排一条' })
          if (!queueController) return sendJson(res, 503, { error: 'sessionController 不可用' })
          const ok = await deliver(queueController, item, 'manual')
          // 失败必须把原因回给面板（修 A2：以前 502 里只有个空 body，界面只会「刷新一下」）
          sendJson(res, ok ? 200 : 502, {
            ok, item, items: store.items, rev: storeRev,
            error: ok ? undefined : (item.note ?? '投递失败（原因看插件日志）'),
          })
        } },
    ]

    const disposers = routes.map((route) => webServer.register({
      ...route,
      handler: async (req, res, ...rest) => {
        await ready // 初始化完成前不开放任何读写/激活入口
        return route.handler(req, res, ...rest)
      },
    }))
    void log('plugin:routes', { paths: routes.map((r) => r.path) })

    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* 卸载失败忽略 */
        }
      }
      active = false
      panels.clear() // 插件被卸载：面板记账一律作废，路由已经没了，留着只会让下次装载误判
      issued.clear()
      stopEngine()
      queueController = null
      void log('plugin:disposed', {})
    }
  })
}
