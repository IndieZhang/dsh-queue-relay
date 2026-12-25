/**
 * dsh-session-queue — 浏览器半（队列面板）
 *
 * 注册方式照 dsh-skill-hub：两条 slots 注册 = 左侧栏一个图标 + 一个 main 面板。
 *   ctx.slots.inject("main", ...)               面板本体（点图标后占据主区）
 *   ctx.slots.inject("sidebar.panellist", ...)   左侧栏图标
 *
 * 资源纪律（用户 2026-12-18 明确要求）：面板挂载才 open + 起定时器，卸载立刻 close；
 * 面板不在的时候宿主半没有任何定时器、不读会话。
 * 入口必须是 window.__ModuleLoader__.load({id, factory})，裸 ESM 不会被执行。
 *
 * 2026-12-19 整体审查后的界面侧铁律：
 *  ① 任何写操作的失败都必须看得见（红色/橙色的 note + 输入框内容不丢），
 *    不能再「先清草稿再刷新」；
 *  ② 每个面板实例一份 panelId + 宿主发的令牌，写请求都带上；宿主把这一格判掉后
 *    下一次心跳自动记回来，界面也会显示「引擎已恢复」而不是停在空列表；
 *  ③ 快照带序号（rev），比本地旧的直接丢掉，3 秒轮询不会把你刚点下的开关/并发/模型顶回去。
 */
window.__ModuleLoader__.load({
  id: 'dsh-queue-relay',
  factory: (require) => {
    const exports = {}
    const React = require('react')

    const name = 'dsh-queue-relay'
    // slots / locale 是客户端服务，必须显式注入；漏了 ctx.slots 就是 undefined
    const inject = ['slots', 'locale']
    const KEY = 'queue-relay'
    const NS = 'queue-relay'
    // UI 词典：key 是中文原文（也是 zh 语言的显示文本），EN 是对应英文；缺词时回落到 key（中文）。
    const EN = {
      "待投": "Queued",
      "投出中": "Sending",
      "已投": "Sent",
      "跑完": "Done",
      "失败": "Failed",
      "不确定": "Uncertain",
      "面板渲染出错：": "Panel render error: ",
      "刷新失败：{err}": "Refresh failed: {err}",
      "宿主读会话失败：{err}": "Host failed to list sessions: {err}",
      "面板没能激活：{err}": "Panel could not activate: {err}",
      "操作": "Operation",
      "{label}失败：{err}": "{label} failed: {err}",
      "宿主没有说明": "the host gave no reason",
      "清理": "Clean up",
      "清掉了：跑完 {done} 条、会话已没的 {gone} 条、草稿 {drafts} 份、隐藏记录 {ignored} 条（队列剩 {after} 条）": "Cleared: {done} finished, {gone} orphaned, {drafts} drafts, {ignored} hidden records ({after} left in queue)",
      "草稿没存住：{err}": "Draft was not saved: {err}",
      "草稿已存但落盘失败（重启会丢）：{err}": "Draft kept in memory but not saved to disk (lost on restart): {err}",
      "已存但落盘失败（重启会丢）：{err}": "Saved in memory but not to disk (lost on restart): {err}",
      "没记录": "no record",
      "刚刚": "just now",
      "{n} 分钟前": "{n} min ago",
      "{n} 小时前": "{n} h ago",
      "{n} 天前": "{n} d ago",
      "（无标题 {id}）": "(untitled {id})",
      "读取没有返回": "read returned nothing",
      "草稿已存": "Draft saved",
      "草稿已清空": "Draft cleared",
      "这条是空的，先写内容": "This one is empty — write something first",
      "超出上限 {max} 字（现在 {n} 字）：拆成两条排入": "Over the {max}-character limit (now {n}): split it into two queued prompts",
      "正在排入…": "Enqueuing…",
      "排入失败：{err}": "Enqueue failed: {err}",
      "已排入队列": "Added to the queue",
      "会话队列": "Queue Relay",
      "宿主读取 {calls} 次 · 面板 {panels} 格": "Host reads: {calls} · Panels: {panels}",
      " · 自动恢复 {n} 次": " · Auto-revived {n}",
      " · 列表读于 {time}": " · List read {time}",
      "还没读": "not yet",
      "已激活": "Active",
      "未激活": "Inactive",
      "开": "on",
      "关": "off",
      "自动接力": "Auto relay",
      "并发": "Concurrency",
      "{state} · 自动接力 {on} · 并发 {cap}": "{state} · Auto relay {on} · Concurrency {cap}",
      "引擎没在跑 — 点「刷新」立刻恢复": "Engine is not running — click Refresh to bring it back now",
      "关闭自动接力": "Stop auto relay",
      "开启自动接力": "Start auto relay",
      "自动接力同时最多跑几路（Xpark 双机串联后 2–4 路）。选 1 就是严格串行：有会话在跑就不投，等它做完再按列表顺序。手动「投」不受限制。": "How many sessions auto relay may run at once (2–4 for dual DGX Spark nodes). Pick 1 for strict serial: nothing is sent while a session is running; after it finishes the next item is sent in list order. Manual Send is not throttled.",
      "设并发": "set concurrency",
      "并发已设为 {n} 路": "Concurrency set to {n}",
      "{n} 路": "{n}×",
      "刷新": "Refresh",
      "已隐藏": "Hidden",
      "接力只在「会话队列」开着的时候才跑": "Relay runs only while Queue Relay is open",
      "运行中": "Running",
      "空闲": "Idle",
      "有草稿": "draft",
      "已排队": "queued",
      "点一下：看上一次问答、写下一条指令": "Click to see the last exchange and write the next instruction",
      "（空白会话）": "(blank session)",
      "模型未知": "model unknown",
      "模型目录还没到手": "Model list not loaded yet",
      "{model}（当前）": "{model} (current)",
      "{model}（上一个）": "{model} (previous)",
      "当前 {model}。换一个会唤醒这个会话，并连带改掉「新会话默认模型」": "Current: {model}. Switching wakes this session and also changes the default model for new sessions.",
      "这个会话还没选过模型；选一个就是给它指定模型（会唤醒它）": "No model chosen for this session yet; picking one assigns it (and wakes the session).",
      "正在切到 {provider} / {model}…": "Switching to {provider} / {model}…",
      "切模型": "switch model",
      "已切到 {model}": "Switched to {model}",
      "隐藏": "Hide",
      "隐藏会话": "hide session",
      "会话列表要到 3 秒内自动出现（激活后宿主才去读）": "The session list should appear within about 3 seconds (the host reads it after activation).",
      "接管队列数据": "take over queue data",
      "已接管：这份队列数据现在归这个实例写": "Taken over: this instance can now write the queue data",
      "另一个 DSH 实例占着同一份队列数据：这里只能看，不能改": "Another DSH instance holds the same queue data: this view is read-only.",
      "接管": "Take over",
      "确认只有这一个实例在用（那边其实已经关掉了，或那个进程号是别的程序）→ 把锁抢过来，这边恢复可写": "Confirm only this instance uses the queue (the other side is closed, or that PID is another program) → take the lock and restore writes here.",
      "队列数据：{dir}": "Queue data: {dir}",
      "（官方 data 目录）": " (official data directory)",
      "，已从旧位置搬来 {bytes} 字节": ", migrated {bytes} bytes from the old location",
      "；旧文件更新，已另存 {file}": "; the old file was newer and was saved as {file}",
      "队列 {n} 条 — 并发上限 {cap} 路": "Queue: {n} item(s) — concurrency cap {cap}",
      " — 正在执行 {running}/{cap}：{names}": " — running {running}/{cap}: {names}",
      "，等它跑完再按列表投": ", waiting for it to finish before sending in list order",
      "清掉 {n} 条已结束 / 会话已没的条目，连同这些会话留下的草稿和隐藏记录；还在排、正在投、不确定的不动": "Remove {n} finished/orphaned item(s) plus drafts and hidden records left by those sessions; queued, sending and uncertain items are left alone.",
      "没有可清理的条目（只有「跑完」的、和会话已归档/进回收站的才算），条目上限 300 条": "Nothing to clean up (only finished items and items whose sessions were archived/trashed count); item cap: 300.",
      "还没有条目": "No items yet",
      "这个会话已经归档或进了回收站，投不出去了（条目可以「删」掉）": "This session is archived or in the trash, so the item cannot be sent (you can delete it).",
      "不确定这条投没投出去：重投可能重复投递。确认后点「已收到」，或直接删掉": "Unclear whether this item was delivered: resending may duplicate it. Check the session, then click Received, or delete the item.",
      "首位 · 等它跑完": "First · waiting for it to finish",
      "{title}（会话已没了）": "{title} (session is gone)",
      "投": "Send",
      "投递": "send",
      "已收到": "Received",
      "确认跑完": "confirm done",
      "看过了，对方会话里确实收到 / 跑完了，这条收尾": "After checking that the target session received it / finished it, close this item.",
      "重投": "Resend",
      "不确定有没有投出去：重投可能投两遍，先去看一眼对方会话": "Unclear whether it was delivered: resending may send it twice. Check the target session first.",
      "上移": "move up",
      "下移": "move down",
      "删": "Delete",
      "删除": "delete",
      "上轮{reason}": "Last turn: {reason}",
      "完成": "completed",
      "被中止": "aborted",
      "被拦住": "blocked",
      "报错": "error",
      "输出超长": "max tokens",
      "被中断": "interrupted",
      "分叉": "forked",
      "结束": "ended",
      "最后动静 {time}": "Last activity {time}",
      "面上共": "Surface total:",
      "这一段做了": "This stretch:",
      "{scope} {steps} 步工具{actions}": "{scope} {steps} tool step(s){actions}",
      "（最后用了 {actions}）": " (last: {actions})",
      "、": ", ",
      "这一段没调工具": "No tool calls in this stretch",
      "读取 {ms}ms / 面上 {events} 条事件": "Read {ms} ms / {events} surface event(s)",
      "重读": "Reload",
      "+新会话": "New session",
      "建会话": "create session",
      "已在同一目录建好一个空白会话（{id}）": "Created a blank session in the same folder ({id})",
      "隐藏此会话": "Hide this session",
      "关闭 ✕": "Close ✕",
      "正在读这个会话的最后几轮…": "Reading the last turns of this session…",
      "读不到：{err}": "Read failed: {err}",
      "上次说的（这段被压缩过，只剩摘要）": "You said earlier (this part was compacted; summary only)",
      "你上次说的": "You said",
      " · 共 {n} 字，已截": " · {n} chars total, truncated",
      "它最后回的": "Its last reply",
      " · 共 {n} 字，下面是尾部": " · {n} chars total, showing the tail below",
      "展开全文（最多 4000 字）": "Show full text (max 4,000 chars)",
      "展开全文": "Show full text",
      "已经显示到能给的全部（4000 字），剩下的宿主没送过来": "Showing everything available (4,000 chars); the rest was not sent by the host.",
      "这个会话还没有问答记录": "This session has no Q&A records yet.",
      "{who}（{time}{trunc}）": "{who} ({time}{trunc})",
      "{who}（{time}{model}{tail}）": "{who} ({time}{model}{tail})",
      " — 读取于 {time}": " — read at {time}",
      "下一步指令 — 「排入队列」等它空了投；「存草稿」只保存不投；Esc 关闭": "Next instruction — Enqueue sends it when the session is idle; Save draft only saves; Esc closes",
      "排入队列": "Enqueue",
      "存草稿": "Save draft",
      "编辑": "Edit",
      "编辑队列内容": "Edit queued item",
      "只改还没投出的条目；正在执行或已结束的不能改": "Only items that have not been sent yet can be edited; running or finished items cannot be changed.",
      "改这条已排入的内容（还没投出）": "Edit the text of this queued item (not sent yet)",
      "保存": "Save",
      "保存中…": "Saving…",
      "已保存": "Saved",
      "保存失败": "Save failed",
      "只有待投的条目可以编辑": "Only queued items can be edited",
      "这条已经不在队列里了": "This item is no longer in the queue",
      "这条正在执行，不能改正文": "This item is currently running, so its text cannot be edited",
      "这条不确定是否已投出，不能改正文": "It is unclear whether this item was already delivered, so its text cannot be edited",
      "这条已经结束，不能改正文": "This item has already finished, so its text cannot be edited",
      "条目正文不能改成空": "The item text cannot be empty",
      "取消": "Cancel",
      "超了 {n} 字（上限 {max}）— 拆成两条排入": "{n} characters over the limit ({max}) — split it into two queued prompts",
      "已隐藏的会话": "Hidden sessions",
      "{n} 个": "{n}",
      "没有手动隐藏过的会话": "No manually hidden sessions",
      "显示": "Show",
      "显示会话": "show session",
      "另有 {n} 条隐藏记录对应的会话已经不在宿主列表里了（被删或归档）": "{n} hidden record(s) refer to sessions no longer in the host list (deleted or archived).",
      "请求没到宿主：{msg}": "Request did not reach the host: {msg}",
    }
    const ZH = Object.fromEntries(Object.keys(EN).map((k) => [k, k]))
    const dicts = { zh: ZH, en: EN }
    let boundT = null
    /** 取当前语言文本：key 是中文原文；缺词回落到中文。占位符 {name} 自己替换。 */
    const tr = (key, params) => {
      let s = key
      if (boundT) {
        try {
          const o = boundT(key)
          if (typeof o === 'string' && o) s = o
        } catch { /* locale 服务异常时用原文 */ }
      }
      if (!params) return s
      return s.replace(/\{(\w+)\}/g, (_, n) => (params[n] === undefined ? '' : String(params[n])))
    }
    const rawH = React.createElement
    // createElement 守卫：对象一旦当子节点就在「创建那一刻」抛，并把元素名和对象原文打出来。
    // 若崩的是 shell 自己的渲染，这里不会命中，报错仍是 React #31 —— 两条路都能定性。
    const badChild = (c) => {
      if (c == null || typeof c === 'boolean' || typeof c === 'string' || typeof c === 'number') return null
      if (Array.isArray(c)) return c.map(badChild).find(Boolean) ?? null
      if (typeof c === 'object' && (c.$$typeof || c.nodeType)) return null
      return typeof c === 'object' ? c : null
    }
    const h = (type, props, ...children) => {
      for (const c of children) {
        const bad = badChild(c)
        if (bad) {
          const label = typeof type === 'string' ? type : (type?.name ?? String(type))
          let json = ''
          try { json = JSON.stringify(bad) } catch { json = String(bad) }
          throw new Error(`SQ-BADCHILD <${label}> keys=[${Object.keys(bad).join(',')}] ${String(json).slice(0, 240)}`)
        }
      }
      return rawH(type, props, ...children)
    }

    const CLIENT_TIME_ZONE = (() => {
      try { return Intl.DateTimeFormat().resolvedOptions().timeZone || '' } catch { return '' }
    })()
    const KEEPALIVE_MS = 10_000 // 宿主 25s 收不到就把这一格面板判掉（判掉后下一次心跳会自己回来）
    const REFRESH_MS = 3_000
    // 自适应轮询（修 T3.2）：队列里没事在动就 9s 拉一次快照，有事才回到 3s。
    // 「谁在跑」这件事宿主改听官方 api-session/status 事件，不额外查宿主；这里省的是空转请求。
    const IDLE_REFRESH_MS = 9_000

    /**
     * 所有请求走这里，一律回 {ok, status, error, data}（修整体审查 A2）。
     * 以前失败压成 null、也不看 res.ok：宿主回 400/403/500 和「请求根本没发出去」在调用方看来一模一样，
     * 于是界面照样清草稿、照样刷新当成功。现在调用方必须自己判断 ok。
     */
    async function api(path, body) {
      try {
        const res = await fetch(path, {
          method: body ? 'POST' : 'GET',
          headers: body ? { 'content-type': 'application/json' } : undefined,
          body: body ? JSON.stringify(body) : undefined,
          credentials: 'same-origin',
        })
        let data = null
        try { data = await res.json() } catch { /* 不是 json：当空处理，别把 fetch 的解析错当成功 */ }
        if (!res.ok) {
          const error = String(data?.error ?? `HTTP ${res.status}`)
          console.warn(`[sq] ${path} 失败:`, error)
          return { ok: false, status: res.status, error, data }
        }
        return { ok: true, status: res.status, error: null, data }
      } catch (error) {
        const msg = String(error?.message ?? error)
        console.warn(`[sq] ${path} 没到宿主:`, msg)
        return { ok: false, status: 0, error: tr('请求没到宿主：{msg}', { msg }), data: null }
      }
    }

    // /ping 在面板激活时要求令牌；面板开过就把 window.__sqPanel 里的身份带上（没有就留空，宿主会按未激活/403 处理）。
    const panelPingBody = (body) => {
      const p = (typeof window !== 'undefined' && window.__sqPanel) || null
      return { ...(body ?? {}), ...(p && p.panelId && p.token ? { panelId: p.panelId, token: p.token } : {}) }
    }
    const ping = (body) => api('/api/queue-relay/ping', panelPingBody(body))

    const btn = (text, onClick, tone, disabled, tip) =>
      h('button', {
        onClick,
        disabled: disabled === true || undefined,
        title: typeof tip === 'string' && tip ? tip : undefined,
        style: {
          font: 'inherit', fontSize: 12, padding: '2px 8px', borderRadius: 5,
          whiteSpace: 'nowrap',
          cursor: disabled ? 'not-allowed' : 'pointer',
          opacity: disabled ? 0.4 : 1,
          background: tone === 'warn' ? 'rgba(255,130,0,.16)' : 'color-mix(in srgb, currentColor 7%, transparent)',
          color: 'inherit', border: '1px solid color-mix(in srgb, currentColor 22%, transparent)',
        },
      }, text)

    const STATE_LABEL = { pending: '待投', sending: '投出中', sent: '已投', done: '跑完', failed: '失败', unknown: '不确定' }
    /** 只有这些状态参与 ↑↓ 换位（跟宿主 MOVABLE_STATES 同一套）。 */
    const MOVABLE = new Set(['pending', 'sent', 'unknown'])
    // 警告色要跟主题走：截图自检发现浅底下 #FF8200 对比不够（发飘），浅底换深橙、深底保留品牌橙。
    const WARN = (() => {
      try { return window.matchMedia?.('(prefers-color-scheme: dark)').matches === false ? '#B35400' : '#FF8200' }
      catch { return '#FF8200' }
    })()
    // 状态列固定在同一列宽（会话行 / 队列行共用），颜色块按状态取值；用现有品牌/告警色，文字仍随主题。
    const IDLE_COLOR = 'color-mix(in srgb, currentColor 40%, transparent)'
    const STATE_COLOR = {
      pending: '#5b6cf0',
      sending: '#f0a93b',
      sent: WARN,
      done: '#3fbf7f',
      failed: '#d64545',
      unknown: WARN,
    }
    const STATE_WIDTH = 78
    const stateBlock = (label, color, attrs) => h('span', {
      ...(attrs ?? {}),
      style: {
        flex: `0 0 ${STATE_WIDTH}px`, minWidth: 0, display: 'inline-flex', alignItems: 'center', gap: 5,
        fontSize: 11, lineHeight: 1.2, overflow: 'hidden',
      },
    },
      h('span', {
        'aria-hidden': 'true',
        'data-state-bar': '1',
        style: { flex: '0 0 8px', alignSelf: 'stretch', minHeight: 12, borderRadius: 3, background: color },
      }),
      h('span', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label),
    )

    // 保险：任何不是字符串/数字的值都不许直接进 React 子节点（上一次就是 {provider, model} 对象炸的）。
    const txt = (v) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')

    // 渲染崩溃探针：把错误原文送回宿主日志，省得每次让用户开 DevTools。
    class Boundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = {}
      }
      static getDerivedStateFromError(error) {
        return { err: String(error?.message ?? error) }
      }
      componentDidCatch(error, info) {
        void ping({
          note: `render-crash: ${error?.message ?? error} :: stack: ${String(error?.stack ?? '').replace(/\n/g, ' | ').slice(0, 900)} :: tree: ${String(info?.componentStack ?? '').slice(0, 400)}`,
        })
      }
      render() {
        if (this.state.err) {
          return h('div', { style: { padding: 16, color: '#FF8200', fontSize: 13 } }, tr('面板渲染出错：'), this.state.err)
        }
        return this.props.children
      }
    }

    function Panel() {
      const [snap, setSnap] = React.useState({ items: [], sessions: [], autoOn: false })
      const [draft, setDraft] = React.useState({})
      const [note, setNote] = React.useState('')
      // 提示的语气：'' 普通 / 'warn' 出事了（必须看得见，修整体审查 A2）
      const [tone, setTone] = React.useState('')
      // 模型下拉的选项：宿主 modelController.catalog()。一次面板会话只取一次（宿主侧再缓存 5 分钟）。
      const [models, setModels] = React.useState(null)
      // 【已隐藏】浮窗（用户 2026-12-19）：不再一个按钮把隐藏的全部放回来，改成逐条显示。
      const [hiddenOpen, setHiddenOpen] = React.useState(false)
      // 队列条目编辑浮层：只允许改「待投」的条目；正在执行/已结束的由界面和宿主双重拦截。
      const [edit, setEdit] = React.useState(null)
      // 草稿落盘（用户 2026-12-18：切出面板不能再丢已写的内容）。
      // 脏值先进 ref：停手 500ms 存一次；面板卸载时把还没存的直接 flush 给宿主。
      const dirty = React.useRef({})
      const timers = React.useRef({})
      const seeded = React.useRef(false)

      // —— 面板身份（修 A1 / A4）——
      // 一次挂载一份 panelId；/open 换回一个只活在宿主内存里的令牌，之后每个写请求都带上。
      // 窗口最小化被浏览器节流 → 宿主看门狗把这一格判掉 → 下一次心跳自动记回来（宿主 revive），
      // 不用再「把面板切走再切回来」才能恢复。
      const panelId = React.useMemo(
        () => `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
        [],
      )
      const panelToken = React.useRef('')
      const withPanel = (body) => ({ ...(body ?? {}), panelId, token: panelToken.current })
      // 草稿写入代数：请求回来时只认自己这一代，旧请求的成功/失败都不能覆盖或复活更新的输入。
      const draftSeq = React.useRef(new Map()).current
      const nextDraftGen = (sessionId) => {
        const n = (draftSeq.get(sessionId) || 0) + 1
        draftSeq.set(sessionId, n)
        return n
      }
      // 发给宿主的写盘序号：按发送时刻单调递增，旧请求晚到也不能把新草稿盖回去。
      const draftWire = React.useRef(0)
      const nextDraftWireSeq = () => {
        const n = Math.max(Date.now() * 1000, (draftWire.current || 0) + 1)
        draftWire.current = n
        return n
      }
      // —— 快照序号（修 B1）——
      // 3 秒一次的轮询是在写操作之前发出的，回来得晚就会把刚点下的并发/开关顶回旧值。
      // 宿主每次落盘 rev+1 并回给面板；比本地旧的快照直接丢，写操作在途时也只补别的字段。
      const seenRev = React.useRef(0)
      const writing = React.useRef(0)
      /** 下一次自动拉快照的间隔：refresh 每次按「有没有事在动」调它（修 T3.2）。 */
      const pullDelay = React.useRef(REFRESH_MS)
      // 刚切完、宿主 list 还没反映出来的模型：先用本地值显示，快照追上来就对齐
      const localModel = React.useRef(new Map()).current
      const [listError, setListError] = React.useState('') // 读会话失败 ≠ 没有会话（修 B5）
      const [listAt, setListAt] = React.useState(0)
      const [revived, setRevived] = React.useState(0) // 被看门狗判掉后又自己回来的次数
      const [maxText, setMaxText] = React.useState(20_000)
      const modelsFetched = React.useRef(false)
      // 本次面板开着期间的「上一次用的模型」：切错了能直接切回来。
      // 目录里没有的 provider（某些 profile 下官方通道不进 groups）切走以后就点不回来了，这条兜住。
      const prevModel = React.useRef(new Map()).current

      /** 界面提示：warn 语气带颜色，不能只靠一行灰字。 */
      const say = (text, t = '') => { setNote(text); setTone(t) }

      const loadModels = React.useCallback(async () => {
        if (modelsFetched.current) return
        modelsFetched.current = true
        const r = await api('/api/queue-relay/models', withPanel())
        const v = r.data
        if (r.ok && Array.isArray(v?.groups) && v.groups.length) setModels(v)
        else modelsFetched.current = false // 失败就下次刷新再试，不反复敲宿主
      }, [])

      /**
       * 拉一份快照。失败和「没有会话」是两件事，必须分开显示（修 B5）：
       * 读失败时保留上一次成功拿到的列表，只在顶上写「刷新失败」，不能刷成空列表让用户以为会话没了。
       */
      const refresh = React.useCallback(async () => {
        const r = await api('/api/queue-relay/queue', withPanel())
        if (!r.ok) {
          setListError(tr('刷新失败：{err}', { err: r.error }))
          return
        }
        const value = r.data ?? {}
        const rev = Number(value.rev ?? 0)
        if (rev && rev < seenRev.current) return // 比本地这份旧：丢掉（修 B1）
        seenRev.current = Math.max(seenRev.current, rev)
        if (typeof value.maxText === 'number' && value.maxText > 0) setMaxText(value.maxText)
        if (value.listAt) setListAt(value.listAt)
        if (value.listError) setListError(tr('宿主读会话失败：{err}', { err: value.listError }))
        else setListError('')
        if (writing.current > 0) {
          // 写操作在途：这份快照可能是写之前读的，并发/开关/条目用本地刚写下的，别的字段照采
          setSnap((prev) => ({ ...prev, ...value, concurrency: prev.concurrency, autoOn: prev.autoOn, items: prev.items }))
        } else {
          setSnap(value)
        }
        // 只在第一次拿到数据时用宿主存的草稿填回输入框，之后不覆盖正在打的字。
        if (!seeded.current && value.drafts) {
          seeded.current = true
          setDraft((d) => ({ ...value.drafts, ...d }))
        }
        if (value.active) void loadModels()
        // 有事在跑 / 有得投 → 回到 3s；闲下来 → 9s。写操作在途时一律快档。
        const busyNow = writing.current > 0
          || (Array.isArray(value.running) && value.running.length > 0)
          || (Array.isArray(value.items) && value.items.some((it) => it
            && (it.state === 'sending' || it.state === 'sent' || (it.state === 'pending' && value.autoOn))))
        pullDelay.current = busyNow ? REFRESH_MS : IDLE_REFRESH_MS
      }, [loadModels])

      /** 激活这一格面板：换回内存令牌。初次挂载、令牌失效（宿主重启）、或宿主说不活跃时都走它。 */
      const openPanel = React.useCallback(async () => {
        const r = await api('/api/queue-relay/open', { panelId })
        if (r.ok && r.data?.token) {
          panelToken.current = r.data.token
          window.__sqPanel = { panelId, token: r.data.token, at: Date.now() } // 排查用：DevTools 里能看见
        } else if (!r.ok) {
          say(tr('面板没能激活：{err}', { err: r.error }), 'warn')
        }
        return r
      }, [panelId])

      /** 一次心跳。宿主 revive 过我们就刷新一次；宿主说「不活跃」就当场要求重新激活。 */
      const beat = React.useCallback(async () => {
        const r = await api('/api/queue-relay/keepalive', withPanel())
        if (!r.ok) {
          if (r.status === 403) void openPanel() // 令牌不符（宿主重启过）：换一个新的，下一拍就正常
          return
        }
        if (r.data?.revived) { setRevived((n) => n + 1); void refresh() }
        if (r.data?.active === false) void openPanel()
      }, [panelId, openPanel, refresh])

      React.useEffect(() => {
        let live = true
        void (async () => {
          await openPanel() // 面板打开 = 激活（并且领一份写操作要用的令牌）
          await refresh()
        })()
        const keep = setInterval(() => {
          if (live) void beat()
        }, KEEPALIVE_MS)
        // 拉快照改成自排定时（修 T3.2）：间隔按上一次快照的忙闲现调，不用固定 3s 空转。
        let pullTimer = 0
        const schedulePull = () => {
          pullTimer = setTimeout(async () => {
            if (!live) return
            await refresh()
            if (live) schedulePull()
          }, pullDelay.current)
        }
        schedulePull()
        // 把还没落盘的草稿冲出去（keepalive 标志保证页面切走也发得出去）
        const flushDrafts = () => {
          for (const t of Object.values(timers.current)) clearTimeout(t)
          timers.current = {}
          const entries = Object.entries(dirty.current)
          for (const [sid, text] of entries) {
            nextDraftGen(sid) // 已发出的旧请求回调全部作废，避免卸载后又把旧文本复活
            void fetch('/api/queue-relay/draft', {
              method: 'POST', credentials: 'same-origin', keepalive: true,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId: sid, text, panelId, token: panelToken.current, draftSeq: nextDraftWireSeq() }),
            })
          }
          dirty.current = {}
        }
        // 关标签页/刷新：先冲草稿，再注销这一格面板（修 B6：以前 pagehide 只 close，尾巴草稿丢了）
        const bye = () => {
          flushDrafts()
          void fetch('/api/queue-relay/close', {
            method: 'POST', credentials: 'same-origin', keepalive: true,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ panelId, token: panelToken.current }),
          })
        }
        window.addEventListener('pagehide', bye)
        // 从最小化/后台切回前台：立刻补一次心跳，别等下一个 10s 周期（浏览器节流期间宿主可能已经判掉我们）
        const onVis = () => { if (live && document.visibilityState === 'visible') void beat() }
        document.addEventListener('visibilitychange', onVis)
        return () => {
          live = false
          clearInterval(keep)
          clearTimeout(pullTimer)
          window.removeEventListener('pagehide', bye)
          document.removeEventListener('visibilitychange', onVis)
          flushDrafts() // 卸载前把没来得及落盘的草稿冲出去
          bye() // 面板卸载也立刻停摆（宿主只注销这一格，别的窗口还开着就不停）
        }
      }, [panelId, openPanel, beat, refresh])

      /**
       * 所有写操作走这里（修 A2）：失败必须回给调用方并显示出来；
       * 成功就记下宿主回的 rev，之后的旧快照一律丢掉。
       */
      const act = async (path, body, label) => {
        writing.current++
        const r = await api(path, withPanel(body))
        try {
          const d = r.data ?? {}
          if (typeof d.rev === 'number') seenRev.current = Math.max(seenRev.current, d.rev)
          if (!r.ok) {
            const why = tr(r.error ?? d.error ?? d.saveError ?? tr('宿主没有说明'))
            say(tr('{label}失败：{err}', { label: tr(label ?? '操作'), err: why }), 'warn')
          }
        } finally {
          writing.current--
        }
        await refresh()
        return r
      }

      /**
       * 「清理」（修 C5）：跑完的条目、会话已归档/进回收站的条目，连同这些会话留下的
       * 草稿和隐藏记录一起清掉。还在排 / 正在投 / 不确定 / 失败的条目一条不动。
       * 清完把清了多少说清楚，别让用户猜。
       */
      const prune = async () => {
        const r = await act('/api/queue-relay/prune', {}, '清理')
        if (r.ok && r.data) {
          const d = r.data
          say(tr('清掉了：跑完 {done} 条、会话已没的 {gone} 条、草稿 {drafts} 份、隐藏记录 {ignored} 条（队列剩 {after} 条）', {
            done: d.dropped?.done ?? 0,
            gone: d.dropped?.gone ?? 0,
            drafts: d.drafts ?? 0,
            ignored: d.ignored ?? 0,
            after: d.after ?? '?',
          }))
        }
      }

      const openEdit = (it) => setEdit({
        id: it.id, sessionId: it.sessionId, text: String(it.text ?? ''), error: '', saving: false,
      })
      const closeEdit = () => setEdit((cur) => (cur?.saving ? cur : null))
      const saveEdit = async () => {
        if (!edit || edit.saving) return
        const t = edit.text.trim()
        if (!t) {
          setEdit((cur) => (cur ? { ...cur, error: tr('这条是空的，先写内容') } : cur))
          return
        }
        const live = (snap.items ?? []).find((it) => it.id === edit.id)
        if (!live) {
          setEdit((cur) => (cur ? { ...cur, error: tr('这条已经不在队列里了') } : cur))
          return
        }
        if (live.state !== 'pending') {
          setEdit((cur) => (cur ? { ...cur, error: tr('只有待投的条目可以编辑') } : cur))
          return
        }
        setEdit((cur) => (cur ? { ...cur, error: '', saving: true } : cur))
        const r = await act('/api/queue-relay/update', { id: edit.id, text: t }, '保存内容')
        if (r.ok) {
          setEdit(null)
          say(tr('已保存'))
        } else {
          setEdit((cur) => (cur ? { ...cur, saving: false, error: tr(r.error || tr('保存失败')) } : cur))
        }
      }

      const saveDraft = (sessionId, text) => {
        dirty.current[sessionId] = text
        const gen = nextDraftGen(sessionId)
        clearTimeout(timers.current[sessionId])
        timers.current[sessionId] = setTimeout(() => {
          delete timers.current[sessionId]
          void api('/api/queue-relay/draft', withPanel({ sessionId, text, draftSeq: nextDraftWireSeq() })).then((r) => {
            // 已有更新输入/保存操作接手时，旧请求的成功/失败都直接作废（修草稿竞态：不能删掉新输入）。
            if (draftSeq.get(sessionId) !== gen) return
            // 存住了才算「干净」；没存住要说出来，而且把这条重新记脏，下一次防抖 / 关页还会再试，
            // 用户写的字不能因为一次请求失败就悄悄丢掉（修 A2/B4）。
            if (r.ok && !r.data?.saveError) {
              if (dirty.current[sessionId] === text) delete dirty.current[sessionId]
              return
            }
            if (!r.ok) say(tr('草稿没存住：{err}', { err: r.error }), 'warn')
            else if (r.data?.saveError) say(tr('草稿已存但落盘失败（重启会丢）：{err}', { err: r.data.saveError }), 'warn')
            if (dirty.current[sessionId] === undefined) dirty.current[sessionId] = text
          })
        }, 500)
      }

      // B 方案浮层（用户 2026-12-19）：列表只留「会话名 + 处理状态」，
      // 点会话行 → 浮层显示上一次问答 + 写下一条指令（排入 / 存草稿 / 取消）。
      // 只在点那一次读宿主，不预取、不轮询（宿主侧也只允许面板激活时读）。
      const [peek, setPeek] = React.useState(null) // {sid,title,loading,data,error,at}
      const [full, setFull] = React.useState(false)
      const peekCache = React.useRef(new Map())
      const inputRef = React.useRef(null)

      const relTime = (t) => {
        const n = Number(t)
        if (!Number.isFinite(n) || n <= 0) return tr('没记录')
        const d = Date.now() - n
        if (d < 60_000) return tr('刚刚')
        if (d < 3_600_000) return tr('{n} 分钟前', { n: Math.floor(d / 60_000) })
        if (d < 86_400_000) return tr('{n} 小时前', { n: Math.floor(d / 3_600_000) })
        if (d < 7 * 86_400_000) return tr('{n} 天前', { n: Math.floor(d / 86_400_000) })
        const dt = new Date(n)
        return `${dt.getMonth() + 1}-${dt.getDate()}`
      }

      const openPeek = async (s, force) => {
        const hit = peekCache.current.get(s.sessionId)
        const fresh = hit && !force && Date.now() - hit.at < 20_000
        setFull(false)
        setPeek({
          sid: s.sessionId,
          title: s.title ?? tr('（无标题 {id}）', { id: String(s.sessionId).slice(0, 8) }),
          loading: !fresh,
          data: fresh ? hit.data : null,
          error: fresh ? hit.error : null,
          at: fresh ? hit.at : 0,
        })
        if (fresh) return
        const r = await api('/api/queue-relay/peek', withPanel({ sessionId: s.sessionId }))
        const d = r.data
        const ok = r.ok && d?.ok
        const why = r.error ?? d?.error ?? tr('读取没有返回')
        peekCache.current.set(s.sessionId, { at: Date.now(), data: ok ? d : null, error: ok ? null : why })
        setPeek((p) => (p && p.sid === s.sessionId
          ? { ...p, loading: false, data: ok ? d : null, error: ok ? null : why }
          : p))
      }

      const closePeek = () => setPeek(null)

      // 打开浮层就把光标放进输入框（用户要的是「点进去就能写」）
      React.useEffect(() => {
        if (peek?.sid && inputRef.current) inputRef.current.focus()
      }, [peek?.sid])

      const flushDraft = (sessionId) => {
        clearTimeout(timers.current[sessionId])
        delete timers.current[sessionId]
        delete dirty.current[sessionId]
        return nextDraftGen(sessionId) // 作废这一格在途的旧保存回调
      }

      const saveNow = (sessionId) => {
        const text = String(draft[sessionId] ?? '')
        const gen = flushDraft(sessionId)
        void api('/api/queue-relay/draft', withPanel({ sessionId, text, draftSeq: nextDraftWireSeq() })).then((r) => {
          // 用户在保存期间又改了字：旧请求结果不能关浮层，也不能覆盖新草稿。
          if (draftSeq.get(sessionId) !== gen) return
          if (!r.ok || r.data?.saveError) {
            // 没存住就不关浮层，并把这条重新记脏，关页时还会再冲一次。
            if (dirty.current[sessionId] === undefined) dirty.current[sessionId] = text
          }
          if (!r.ok) return say(tr('草稿没存住：{err}', { err: r.error }), 'warn')
          if (r.data?.saveError) return say(tr('已存但落盘失败（重启会丢）：{err}', { err: r.data.saveError }), 'warn')
          say(text.trim() ? tr('草稿已存') : tr('草稿已清空'))
          closePeek()
        })
      }

      const enqueueFrom = async (sessionId) => {
        const text = String(draft[sessionId] ?? '').trim()
        if (!text) return say(tr('这条是空的，先写内容'), 'warn')
        if (text.length > maxText) return say(tr('超出上限 {max} 字（现在 {n} 字）：拆成两条排入', { max: maxText, n: text.length }), 'warn')
        say(tr('正在排入…'))
        const r = await api('/api/queue-relay/enqueue', withPanel({ sessionId, text, clientTimeZone: CLIENT_TIME_ZONE, draftSeq: nextDraftWireSeq() }))
        if (!r.ok) {
          // 宿主没收下：输入框里的字一个字都不清、浮层不关（修 A2/B6「失败也照样清空」）。
          // 定时器要停掉，但脏值留着——面板关掉时还是会把它冲给宿主；同时作废在途的旧草稿保存。
          flushDraft(sessionId)
          dirty.current[sessionId] = text
          return say(tr('排入失败：{err}', { err: r.error ?? r.data?.error ?? tr('宿主没有说明') }), 'warn')
        }
        const d = r.data ?? {}
        if (typeof d.rev === 'number') seenRev.current = Math.max(seenRev.current, d.rev)
        if (Array.isArray(d.items)) setSnap((prev) => ({ ...prev, items: d.items }))
        flushDraft(sessionId) // 确认收下了才清草稿，别让旧草稿又冒回来
        setDraft((prev) => ({ ...prev, [sessionId]: '' }))
        say(tr('已排入队列'))
        closePeek()
        await refresh()
      }

      const sessions = snap.sessions ?? []
      const hiddenRows = snap.hidden ?? []
      // 队列条目里目标会话已归档/进回收站的那些（宿主那边已经不在了）：标出来、禁掉「投」
      const deadIds = new Set(snap.dead ?? [])
      // 并发路数（用户 2026-12-19：Xpark 双机串联支持 2–4 路）；执行侧同一个数在管。
      const cap = Math.min(4, Math.max(1, Number(snap.concurrency ?? 1) || 1))
      // 此刻正在执行的会话（含用户自己手动发消息的）。它的待投条目在界面上置顶并标「首位 · 等它跑完」，
      // 但 items 里你手写的顺序一个字不动（用户 2026-12-19 定：只界面置顶，不改持久顺序）。
      const runningIds = new Set(snap.running ?? [])
      const items = snap.items ?? []
      const isPrio = (it) => it.state === 'pending' && runningIds.has(it.sessionId)
      const shownItems = [...items.filter(isPrio), ...items.filter((it) => !isPrio(it))]
      const titleOf = (id) => [...sessions, ...hiddenRows].find((s) => s.sessionId === id)?.title ?? id.slice(0, 14)

      // 顶栏：一行放标题、状态、开关
      // 一行放不下就整体换行（实测 CSS 视口 420 时不换行会把「已隐藏」按钮压成两行高、文字被劈开）
      const header = h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, rowGap: 6, flexWrap: 'wrap', marginBottom: 10 } },
        h('b', { style: { fontSize: 15 } }, tr('会话队列')),
        // 顶栏只留「人要看的一行」；诊断数字（宿主读取次数 / 面板数 / 自动恢复次数 / 上次刷新）
        // 收进 hover 的 title：出问题时鼠标停一下就能看到，不占常驻视觉（用户定的：面板要紧凑）。
        h('span', {
          'data-sq-status': '1',
          style: { fontSize: 12, opacity: 0.7 },
          title: tr('宿主读取 {calls} 次 · 面板 {panels} 格', { calls: snap.stateCalls ?? 0, panels: snap.panels ?? 0 })
            + (revived ? tr(' · 自动恢复 {n} 次', { n: revived }) : '')
            + tr(' · 列表读于 {time}', { time: listAt ? relTime(listAt) : tr('还没读') }),
        }, tr('{state} · 自动接力 {on} · 并发 {cap}', {
          state: tr(snap.active ? '已激活' : '未激活'),
          on: tr(snap.autoOn ? '开' : '关'),
          cap,
        })),
        // 面板明明开着、宿主却说没在跑：这一条必须显眼，不能只当普通状态文字
        snap.active === false ? h('span', { 'data-sq-down': '1', style: { fontSize: 12, color: WARN } }, tr('引擎没在跑 — 点「刷新」立刻恢复')) : null,
        btn(tr(snap.autoOn ? '关闭自动接力' : '开启自动接力'), () => act('/api/queue-relay/auto', { on: !snap.autoOn }), snap.autoOn ? 'warn' : undefined),
        // 并发上限：自动接力同时最多跑几路。1 = 有会话在做就等它做完，再按列表顺序往下投。
        // 手动点「投」不受这个限制（那是你明确要投的）。
        h('select', {
          className: 'sq-sel',
          'data-concurrency': '1',
          style: { flex: '0 0 auto', width: 62, maxWidth: 62 },
          title: tr('自动接力同时最多跑几路（Xpark 双机串联后 2–4 路）。选 1 就是严格串行：有会话在跑就不投，等它做完再按列表顺序。手动「投」不受限制。'),
          value: String(cap),
          onChange: async (e) => {
            e.stopPropagation()
            const n = Number(e.target.value)
            const r = await act('/api/queue-relay/concurrency', { n }, '设并发')
            if (r.ok) say(tr('并发已设为 {n} 路', { n: r.data?.concurrency ?? n }))
          },
        }, [1, 2, 3, 4].map((n) => h('option', { key: n, value: String(n) }, tr('{n} 路', { n })))),
        // 「刷新」顺带补一次心跳：宿主那边被看门狗判掉时，这一下就能把引擎叫回来
        btn(tr('刷新'), () => { void beat(); void refresh() }),
        // 空白会话没有开关了（一律不显示）；隐藏的会话进【已隐藏】浮窗逐条处理。
        // 数字只报「现在还能点回来的」那几个：store.ignored 里可能留着已被删/归档的会话，那些不开进来（浮窗里另有一行说明）。
        btn(`${tr('已隐藏')}${hiddenRows.length > 0 ? ` ${hiddenRows.length}` : ''}`, () => {
          say('')
          setHiddenOpen(true)
        }),
        note ? h('span', { 'data-sq-note': '1', style: { fontSize: 12, opacity: tone === 'warn' ? 0.95 : 0.6, color: tone === 'warn' ? WARN : undefined } }, note) : null,
      )

      // 只留这一句硬规则（用户 2026-12-19：别的话都删掉）
      const hint = h('div', { style: { fontSize: 11, opacity: 0.55, marginBottom: 8 } },
        h('b', null, tr('接力只在「会话队列」开着的时候才跑')))

      // 会话行（用户 2026-12-19 定 B）：只留「会话名 + 处理状态」，输入框搬进浮层。
      // 会话列表吃掉除队列区以外的全部高度（用户 2026-12-18：不要只占上半屏）。
      // 每行尾部：模型（有目录就是个下拉，直接切）+ 隐藏按钮。
      const MODEL_SEP = '::'
      const modelOptions = (models?.groups ?? []).flatMap((g) => (g.models ?? []).map((m) => ({
        value: `${g.id ?? g.name}${MODEL_SEP}${m.id}`,
        provider: g.id ?? g.name,
        model: m.id,
        // 行内下拉只有 ~200px 宽：「组名 / 模型名」会被截断看不全。
        // 只有一个组时组名是废话，直接省掉；多组时才带上组名做区分。
        label: (models?.groups?.length ?? 0) > 1 ? `${g.name} / ${m.name}` : m.name,
      })))
      const modelCell = (s) => {
        // 刚切完的模型先用本地这份：宿主 list 里的 modelSelection 不一定这一拍就反映出来，
        // 否则下拉会跳回旧值，看着像切失败了（修 B1 的模型那一半）。
        const ov = localModel.get(s.sessionId)
        const provider = ov?.provider ?? s.modelProvider
        const modelId = ov?.model ?? s.modelId
        const cur = modelId && provider ? `${provider}${MODEL_SEP}${modelId}` : ''
        const shown = ov ? `${ov.provider} / ${ov.model}` : (s.model ?? tr('模型未知'))
        if (!modelOptions.length) {
          // 目录还没到手（或宿主不给）：先只显示当前模型名，别空着
          return h('span', { style: { fontSize: 11, opacity: 0.55, flex: '0 1 150px', minWidth: 60, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: tr('模型目录还没到手') }, shown)
        }
        const opts = modelOptions.slice()
        if (cur && !opts.some((o) => o.value === cur)) {
          opts.unshift({ value: cur, provider, model: modelId, label: tr('{model}（当前）', { model: modelId || shown }) })
        }
        const prev = prevModel.get(s.sessionId)
        const sep = prev ? prev.indexOf(MODEL_SEP) : -1
        if (prev && sep > 0 && prev !== cur && !opts.some((o) => o.value === prev)) {
          const i = opts.findIndex((o) => o.value === cur)
          opts.splice(i < 0 ? 0 : i + 1, 0, {
            value: prev,
            provider: prev.slice(0, sep),
            model: prev.slice(sep + MODEL_SEP.length),
            label: tr('{model}（上一个）', { model: prev.slice(sep + MODEL_SEP.length) }),
          })
        }
        return h('select', {
          className: 'sq-sel',
          'data-model-for': s.sessionId,
          value: cur,
          title: cur
            ? tr('当前 {model}。换一个会唤醒这个会话，并连带改掉「新会话默认模型」', { model: shown })
            : tr('这个会话还没选过模型；选一个就是给它指定模型（会唤醒它）'),
          onClick: (e) => e.stopPropagation(),
          onChange: async (e) => {
            e.stopPropagation()
            const v = String(e.target.value ?? '')
            const at = v.indexOf(MODEL_SEP)
            if (at <= 0) return
            const provider = v.slice(0, at)
            const model = v.slice(at + MODEL_SEP.length)
            if (!provider || !model || v === cur) return
            prevModel.set(s.sessionId, cur)
            say(tr('正在切到 {provider} / {model}…', { provider, model }))
            const r = await act('/api/queue-relay/model', { sessionId: s.sessionId, provider, model }, '切模型')
            if (r.ok) {
              localModel.set(s.sessionId, { provider, model })
              say(tr('已切到 {model}', { model: r.data?.selected ?? `${provider} / ${model}` }))
            }
            await refresh()
          },
        }, opts.map((o) => h('option', { key: o.value, value: o.value }, o.label)))
      }

      const rows = h('div', { 'data-sessions-region': '1', style: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', border: '1px solid color-mix(in srgb, currentColor 14%, transparent)', borderRadius: 8, padding: 8 } },
        // 读失败和「没有会话」分开显示（修 B5）：失败时保留上一次那份列表，只在顶上写原因
        listError ? h('div', { 'data-list-error': '1', style: { fontSize: 12, color: WARN, padding: '2px 6px 6px' } }, listError) : null,
        sessions.length === 0 && !listError ? h('div', { style: { fontSize: 12, opacity: 0.6, padding: 6 } }, tr('会话列表要到 3 秒内自动出现（激活后宿主才去读）')) : null,
        sessions.map((s) => {
          const queued = (snap.items ?? []).some((it) => (it.state === 'pending' || it.state === 'sent') && it.sessionId === s.sessionId)
          const hasDraft = String(draft[s.sessionId] ?? '').trim() !== ''
          const open = peek?.sid === s.sessionId
          const bits = []
          if (hasDraft) bits.push(tr('有草稿'))
          if (queued) bits.push(tr('已排队'))
          return h('div', {
            key: s.sessionId,
            'data-sid': s.sessionId,
            'data-peek': open ? 'open' : 'closed',
            className: open ? 'sq-row sq-open' : 'sq-row',
            onClick: () => void openPeek(s),
            title: tr('点一下：看上一次问答、写下一条指令'),
            // 宽度会随窗口缩（0 1 Xpx + minWidth），不写死 0 0 就不横向溢出（用户：页面不跟窗口大小变）
            style: { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 2px', cursor: 'pointer', borderBottom: '1px solid color-mix(in srgb, currentColor 10%, transparent)' },
          },
            stateBlock(tr(s.running ? '运行中' : '空闲'), s.running ? WARN : IDLE_COLOR, {
              'data-session-state': s.running ? 'running' : 'idle',
            }),
            h('span', { style: { fontSize: 13, flex: '0 1 230px', minWidth: 70, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: txt(s.cwd) }, s.title ?? (s.blank ? tr('（空白会话）') : tr('（无标题 {id}）', { id: s.sessionId.slice(0, 8) }))),
            h('span', { style: { fontSize: 11, opacity: 0.6, flex: '0 0 auto', whiteSpace: 'nowrap' } }, bits.join(' — ')),
            modelCell(s),
            btn(tr('隐藏'), (e) => {
              e.stopPropagation()
              void act('/api/queue-relay/ignore', { sessionId: s.sessionId }, '隐藏会话')
            }),
          )
        }),
      )

      // 队列区：状态 + 上下移 + 投 + 删
      /** 接管（修 T3.4）：确认这份队列数据其实只有自己在用，就把别的实例留下的锁抢过来。 */
      const takeover = async () => {
        const r = await act('/api/queue-relay/lock/takeover', {}, '接管队列数据')
        if (r.ok) say(tr('已接管：这份队列数据现在归这个实例写'), '')
      }
      const lock = snap?.lock
      const sqData = snap?.data
      const cleanable = items.filter((it) => it.state === 'done'
        || (deadIds.has(it.id) && it.state !== 'pending' && it.state !== 'sending' && it.state !== 'unknown')).length
      // 队列区高度上限按面板自身算（%）而不是按视口（vh）：面板嵌在 DSH 主区里，
      // 面板高 ≠ 窗口高（实测 700x900 时面板只有 852 高、窗口有顶栏；1500x520 时面板只有 520），vh 会算歪。
      // 用户 2026-12-24：已排入的内容放到页面上方（会话列表之前）。
      const queue = h('div', { 'data-queue-region': '1', style: { marginBottom: 10, flex: '0 0 auto', maxHeight: '38%', overflowY: 'auto' } },
        // 锁冲突横幅（修 T3.4）：同一份数据被另一个 DSH 实例占着时，这里只读，写一律被宿主挡下；
        // 要恢复可写就点「接管」——只有面板上点得动，外部脚本替用户做不了这个决定。
        (lock?.conflict || lock?.error) ? h('div', {
          style: {
            display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, padding: '5px 8px', borderRadius: 6,
            background: 'rgba(255,130,0,.14)', border: `1px solid color-mix(in srgb, ${WARN} 45%, transparent)`,
          },
        },
          h('span', { style: { flex: '1 1 auto', minWidth: 0, fontSize: 12, color: WARN } },
            txt(lock.note) || tr('另一个 DSH 实例占着同一份队列数据：这里只能看，不能改')),
          lock?.conflict ? btn(tr('接管'), () => void takeover(), 'warn', false,
            tr('确认只有这一个实例在用（那边其实已经关掉了，或那个进程号是别的程序）→ 把锁抢过来，这边恢复可写')) : null) : null,
        h('div', { style: { fontSize: 13, marginBottom: 6, display: 'flex', alignItems: 'center', gap: 8 } },
          h('span', {
            style: { flex: '1 1 auto', minWidth: 0 },
            title: sqData?.dir ? tr('队列数据：{dir}', { dir: sqData.dir })
              + (sqData.helper ? tr('（官方 data 目录）') : '')
              + (sqData.migrated ? tr('，已从旧位置搬来 {bytes} 字节', { bytes: sqData.migrated }) : '')
              + (sqData.conflict ? tr('；旧文件更新，已另存 {file}', { file: sqData.conflict }) : '') : undefined,
          },
            tr('队列 {n} 条 — 并发上限 {cap} 路', { n: items.length, cap })
              + (runningIds.size === 0 ? ''
                : tr(' — 正在执行 {running}/{cap}：{names}', {
                  running: Math.min(runningIds.size, cap), cap, names: [...runningIds].map((id) => titleOf(id)).join(tr('、')),
                }) + (cap === 1 ? tr('，等它跑完再按列表投') : ''))),
          // 「清理」（修 C5）：跑完的、会话已归档/进回收站的条目和它们的草稿/隐藏记录一起清；
          // 还在排 / 正在投 / 不确定 / 失败的一条都不动。条目到 300 上限时排新的会先自动清一批。
          btn(tr('清理'), () => void prune(), cleanable > 0 ? 'warn' : '', cleanable === 0,
            cleanable > 0
              ? tr('清掉 {n} 条已结束 / 会话已没的条目，连同这些会话留下的草稿和隐藏记录；还在排、正在投、不确定的不动', { n: cleanable })
              : tr('没有可清理的条目（只有「跑完」的、和会话已归档/进回收站的才算），条目上限 300 条')),
        ),
        items.length === 0 ? h('div', { style: { fontSize: 12, opacity: 0.6 } }, tr('还没有条目')) : null,
        shownItems.map((it) => h('div', {
          key: it.id,
          'data-qid': it.id,
          'data-sid': it.sessionId,
          'data-state': it.state,
          'data-dead': deadIds.has(it.id) ? '1' : undefined,
          'data-prio': isPrio(it) ? '1' : undefined,
          title: deadIds.has(it.id)
            ? tr('这个会话已经归档或进了回收站，投不出去了（条目可以「删」掉）')
            : (it.state === 'unknown' ? tr('不确定这条投没投出去：重投可能重复投递。确认后点「已收到」，或直接删掉') : (it.note ?? undefined)),
          style: { display: 'flex', alignItems: 'center', gap: 8, padding: '3px 2px', borderBottom: '1px solid color-mix(in srgb, currentColor 10%, transparent)' },
        },
          stateBlock(tr(STATE_LABEL[it.state] ?? it.state), STATE_COLOR[it.state] ?? IDLE_COLOR, {
            'data-qstate': it.state,
            title: it.note ?? undefined,
          }),
          // 它那个会话正在跑：这条排到最前，写清在等什么（不改你写的顺序）
          isPrio(it) ? h('span', { 'data-prio-tag': '1', style: { fontSize: 11, flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.75 } }, tr('首位 · 等它跑完')) : null,
          h('span', { style: { fontSize: 12, flex: '0 1 150px', minWidth: 56, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, deadIds.has(it.id) ? tr('{title}（会话已没了）', { title: titleOf(it.sessionId) }) : titleOf(it.sessionId)),
          h('span', { style: { fontSize: 12, opacity: 0.8, flex: '1 1 0%', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: it.text }, it.text),
          deadIds.has(it.id) || it.state === 'unknown' ? null
            : (it.state === 'pending' ? btn(tr('投'), () => act('/api/queue-relay/send', { id: it.id }, '投递')) : null),
          it.state === 'pending' ? btn(tr('编辑'), () => openEdit(it), undefined, false, tr('改这条已排入的内容（还没投出）')) : null,
          // 「不确定」只有人能定（修 A3）：看清对方会话后「已收到」收尾；
          // 确实没投进去才点「重投」——插件自己绝不自动重投这种条目。
          it.state === 'unknown' ? btn(tr('已收到'), () => act('/api/queue-relay/confirm', { id: it.id }, '确认跑完'), tr('看过了，对方会话里确实收到 / 跑完了，这条收尾')) : null,
          it.state === 'unknown' ? btn(tr('重投'), () => act('/api/queue-relay/send', { id: it.id }, '重投'), tr('不确定有没有投出去：重投可能投两遍，先去看一眼对方会话')) : null,
          // 只有还在排的条目给 ↑↓（跑完/失败的不参与换位，点了也是白点 —— 修 B3）
          MOVABLE.has(it.state) ? btn('↑', () => act('/api/queue-relay/update', { id: it.id, move: 'up' }, '上移'), undefined, deadIds.has(it.id)) : null,
          MOVABLE.has(it.state) ? btn('↓', () => act('/api/queue-relay/update', { id: it.id, move: 'down' }, '下移'), undefined, deadIds.has(it.id)) : null,
          btn(tr('删'), () => act('/api/queue-relay/remove', { id: it.id }, '删除')),
        )),
      )

      // 行是可点的，给个 hover/选中底色（内联样式做不了 :hover，所以注入一小段 CSS）
      const css = h('style', null,
        '.sq-row:hover{background:color-mix(in srgb, currentColor 8%, transparent)}'
        + '.sq-open{background:color-mix(in srgb, currentColor 13%, transparent)}'
        // 下拉在暗色面板里要自己上色，否则 Windows 给白底黑字
        // 下拉框以前写死 #14161a：浅色主题下每条会话后面变成一条黑杠（截图自检发现的）
        + '.sq-sel{font:inherit;font-size:11px;flex:0 1 165px;min-width:0;max-width:215px;padding:1px 4px;border-radius:5px;cursor:pointer;background:color-mix(in srgb, currentColor 6%, transparent);color:inherit;border:1px solid color-mix(in srgb, currentColor 22%, transparent)}'
        + '.sq-sel option{background:Canvas;color:CanvasText}')

      // 浮层（B 方案）：上一次问答只读回显 + 下一条指令；排入 / 存草稿 / 取消，Esc 或点遮罩关闭
      // 排版照微信（用户 2026-12-19）：我说的靠右、DSH 回的靠左，小标签跟着气泡那一侧。
      const d = peek?.data
      const block = (side, ...kids) => h('div', { 'data-bubble': side, style: { display: 'flex', flexDirection: 'column', alignItems: side === 'me' ? 'flex-end' : 'flex-start' } }, ...kids)
      const lab = (side, t) => h('div', { 'data-bubble-lab': side, style: { fontSize: 11, opacity: 0.55, margin: '8px 0 3px', textAlign: side === 'me' ? 'right' : 'left' } }, t)
      // 状态行放在 header 下面固定（不跟着正文滚），一眼看到「上轮怎么停的、做了多少步、这次读了多久」
      const statusLine = (d) => (d ? h('div', {
        'data-peek-status': '1',
        style: { fontSize: 11.5, opacity: 0.72, margin: '2px 0 6px', flex: '0 0 auto' },
      }, [
        d.end ? tr('上轮{reason}', { reason: tr(d.end.reasonCn) }) : null,
        (d.answer?.at ?? d.end?.at ?? d.question?.at) ? tr('最后动静 {time}', { time: relTime(d.answer?.at ?? d.end?.at ?? d.question?.at) }) : null,
        d.steps ? tr('{scope} {steps} 步工具{actions}', {
          scope: tr(d.whole ? '面上共' : '这一段做了'),
          steps: d.steps,
          actions: (d.actions ?? []).length ? tr('（最后用了 {actions}）', { actions: d.actions.join(tr('、')) }) : '',
        }) : tr('这一段没调工具'),
        typeof d.ms === 'number' ? tr('读取 {ms}ms / 面上 {events} 条事件', { ms: d.ms, events: d.events }) : null,
      ].filter(Boolean).join(' — ')) : null)
      const box = (side, t) => h('div', {
        'data-bubble-box': side,
        style: {
          whiteSpace: 'pre-wrap', wordBreak: 'break-word', padding: '6px 8px', borderRadius: 8, maxWidth: '86%',
          background: side === 'me' ? 'rgba(96,152,255,.16)' : 'color-mix(in srgb, currentColor 6%, transparent)',
          border: `1px solid ${side === 'me' ? 'rgba(96,152,255,.40)' : 'color-mix(in srgb, currentColor 14%, transparent)'}`,
        },
      }, t)

      // 输入长度（修 B4）：上限由宿主快照里的 maxText 给，面板自己也要挡，
      // 否则用户写一大段贴进去、点「排入」才发现被拒，字还差点没了。
      const peekText = String(draft[peek?.sid ?? ''] ?? '')
      const overLimit = peekText.length > maxText
      const nearLimit = !overLimit && peekText.length > maxText * 0.8

      const peekBlock = peek ? h('div', {
        'data-peek-open': '1',
        onKeyDown: (e) => { if (e.key === 'Escape') closePeek() },
        onClick: (e) => { if (e.target === e.currentTarget) closePeek() },
        style: { position: 'absolute', inset: 0, background: 'rgba(0,0,0,.55)', padding: 12, boxSizing: 'border-box', display: 'flex', zIndex: 50 },
      },
        h('div', {
          style: {
            // 同「已隐藏」浮层：不给 minWidth:0，窄窗口下这张卡片会被内容顶住不缩（实测 420px 视口时超窗 47px）
            flex: '1 1 auto', minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', background: 'color-mix(in srgb, Canvas 96%, currentColor)',
            border: '1px solid color-mix(in srgb, currentColor 24%, transparent)', borderRadius: 10,
            padding: '10px 12px', boxSizing: 'border-box',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 } },
            h('b', { style: { fontSize: 14, flex: '0 1 auto', minWidth: 60, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, txt(peek.title)),
            h('span', { style: { fontSize: 11, opacity: 0.6, flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              tr([...sessions, ...hiddenRows].find((s) => s.sessionId === peek.sid)?.running ? '运行中' : '空闲')
              + (peek.at ? tr(' — 读取于 {time}', { time: new Date(peek.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) }) : '')),
            h('span', { style: { flex: '1 1 auto' } }),
            btn(tr('重读'), () => void openPeek({ sessionId: peek.sid, title: peek.title }, true), 'primary'),
            btn(tr('+新会话'), async () => {
              const r = await act('/api/queue-relay/new', { sessionId: peek.sid }, '建会话')
              if (r.ok) say(tr('已在同一目录建好一个空白会话（{id}）', { id: r.data?.sessionId ?? '' }))
              await refresh()
            }),
            btn(tr('隐藏此会话'), async () => {
              const r = await act('/api/queue-relay/ignore', { sessionId: peek.sid }, '隐藏会话')
              if (r.ok) closePeek() // 没成功就别关：让用户看得见是没藏成还是出错了
              await refresh()
            }),
            btn(tr('关闭 ✕'), () => closePeek()),
          ),
          statusLine(d),
          h('div', { style: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', fontSize: 12.5, lineHeight: 1.55 } },
            peek.loading ? h('div', { style: { opacity: 0.6, padding: '6px 0' } }, tr('正在读这个会话的最后几轮…')) : null,
            peek.error ? h('div', { 'data-peek-error': '1', style: { color: WARN, padding: '6px 0' } }, tr('读不到：{err}', { err: peek.error })) : null,
            d?.question ? block('me',
              lab('me', tr('{who}（{time}{trunc}）', {
                who: tr(d.question.from === 'checkpoint' ? '上次说的（这段被压缩过，只剩摘要）' : '你上次说的'),
                time: relTime(d.question.at),
                trunc: d.question.chars > d.question.text.length ? tr(' · 共 {n} 字，已截', { n: d.question.chars }) : '',
              })),
              box('me', d.question.text)) : null,
            d?.answer ? block('dsh',
              lab('dsh', tr('{who}（{time}{model}{tail}）', {
                who: tr('它最后回的'),
                time: relTime(d.answer.at),
                model: d.answer.model ? ` · ${d.answer.model}` : '',
                tail: d.answer.chars > d.answer.tail.length ? tr(' · 共 {n} 字，下面是尾部', { n: d.answer.chars }) : '',
              })),
              box('dsh', full ? d.answer.text : d.answer.tail),
              d.answer.chars > d.answer.tail.length
                ? h('div', { style: { marginTop: 4 } }, btn(tr(d.answer.textCapped ? '展开全文（最多 4000 字）' : '展开全文'), () => setFull(!full)))
                : null,
              // 展开全文也只到 4000 字：这一句必须说出来，否则用户以为看到的是全文（修 B7）
              (full && d.answer.textCapped) ? h('div', { 'data-capped': '1', style: { fontSize: 11, opacity: 0.6, marginTop: 3 } },
                tr('已经显示到能给的全部（4000 字），剩下的宿主没送过来')) : null) : null,
            (d && !d.question && !d.answer) ? h('div', { style: { opacity: 0.6, padding: '6px 0' } }, tr('这个会话还没有问答记录')) : null,
          ),
          h('div', { style: { flex: '0 0 auto', marginTop: 8 } },
            h('textarea', {
              ref: inputRef,
              rows: 3,
              maxLength: maxText, // 打字/粘贴都挡在宿主同一道门槛前
              value: draft[peek.sid] ?? '',
              placeholder: tr('下一步指令 — 「排入队列」等它空了投；「存草稿」只保存不投；Esc 关闭'),
              onChange: (e) => {
                const v = e.target.value
                setDraft({ ...draft, [peek.sid]: v })
                saveDraft(peek.sid, v)
              },
              style: {
                width: '100%', boxSizing: 'border-box', resize: 'vertical', font: 'inherit', fontSize: 12.5,
                padding: '6px 8px', borderRadius: 6, background: 'color-mix(in srgb, currentColor 6%, transparent)',
                color: 'inherit', border: '1px solid color-mix(in srgb, currentColor 22%, transparent)',
              },
            }),
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 } },
              btn(tr('排入队列'), () => void enqueueFrom(peek.sid), 'warn', overLimit),
              btn(tr('存草稿'), () => saveNow(peek.sid)),
              btn(tr('取消'), () => closePeek()),
              (nearLimit || overLimit) ? h('span', {
                'data-char-count': '1',
                style: { fontSize: 11, opacity: overLimit ? 1 : 0.6, color: overLimit ? WARN : undefined },
              }, overLimit
                ? tr('超了 {n} 字（上限 {max}）— 拆成两条排入', { n: peekText.length - maxText, max: maxText })
                : `${peekText.length}/${maxText}`) : null,
              note ? h('span', { 'data-sq-note': '2', style: { fontSize: 12, opacity: tone === 'warn' ? 0.95 : 0.6, color: tone === 'warn' ? WARN : undefined } }, note) : null,
            ),
          ),
        ),
      ) : null

      // 队列条目编辑浮层：只打开「待投」条目；保存走宿主 update，失败时保留输入并显示原因。
      const editBlock = edit ? h('div', {
        'data-edit-open': '1',
        onKeyDown: (e) => { if (e.key === 'Escape') closeEdit() },
        onClick: (e) => { if (e.target === e.currentTarget) closeEdit() },
        style: {
          position: 'absolute', inset: 0, background: 'rgba(0,0,0,.55)', padding: 12, boxSizing: 'border-box',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 55,
        },
      },
        h('div', {
          style: {
            width: '100%', maxWidth: 720, maxHeight: '100%', minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column',
            background: 'color-mix(in srgb, Canvas 96%, currentColor)',
            border: '1px solid color-mix(in srgb, currentColor 24%, transparent)', borderRadius: 10,
            padding: '10px 12px', boxSizing: 'border-box',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 } },
            h('b', { style: { fontSize: 14, flex: '0 1 auto', minWidth: 60, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, tr('编辑队列内容')),
            h('span', { style: { fontSize: 11, opacity: 0.6, flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, txt(titleOf(edit.sessionId))),
            h('span', { style: { flex: '1 1 auto' } }),
            btn(tr('关闭 ✕'), closeEdit),
          ),
          h('div', { style: { fontSize: 11, opacity: 0.6, marginBottom: 6, flex: '0 0 auto' } },
            tr('只改还没投出的条目；正在执行或已结束的不能改')),
          h('textarea', {
            'data-edit-text': '1',
            autoFocus: true,
            rows: 8,
            maxLength: maxText,
            value: edit.text,
            onChange: (e) => {
              const v = e.target.value
              setEdit((cur) => (cur ? { ...cur, text: v, error: '' } : cur))
            },
            style: {
              width: '100%', boxSizing: 'border-box', resize: 'vertical', font: 'inherit', fontSize: 12.5,
              minHeight: 120, maxHeight: '50vh', padding: '6px 8px', borderRadius: 6,
              background: 'color-mix(in srgb, currentColor 6%, transparent)', color: 'inherit',
              border: '1px solid color-mix(in srgb, currentColor 22%, transparent)',
            },
          }),
          edit.error ? h('div', {
            'data-edit-error': '1',
            style: { fontSize: 11.5, color: WARN, marginTop: 6, flex: '0 0 auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
          }, edit.error) : null,
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' } },
            btn(edit.saving ? tr('保存中…') : tr('保存'), () => void saveEdit(), undefined, edit.saving || !edit.text.trim()),
            btn(tr('取消'), closeEdit, undefined, edit.saving === true),
            h('span', { 'data-edit-count': '1', style: { fontSize: 11, opacity: 0.55, marginLeft: 'auto' } }, `${edit.text.length}/${maxText}`),
          ),
        ),
      ) : null

      // 【已隐藏】浮窗（用户 2026-12-19）：只列手动隐藏过的会话，每行一个【显示】。
      // 归档的、进回收站的、空白的会话不在这里——它们根本不该出现在面板里，所以也没有「恢复」的说法。
      React.useEffect(() => {
        if (!hiddenOpen) return
        const onKey = (e) => { if (e.key === 'Escape') setHiddenOpen(false) }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [hiddenOpen])
      const hiddenBlock = hiddenOpen ? h('div', {
        'data-hidden-open': '1',
        onClick: (e) => { if (e.target === e.currentTarget) setHiddenOpen(false) },
        onKeyDown: (e) => { if (e.key === 'Escape') setHiddenOpen(false) },
        style: { position: 'absolute', inset: 0, background: 'rgba(0,0,0,.55)', padding: 12, boxSizing: 'border-box', display: 'flex', zIndex: 60 },
      },
        h('div', {
          style: {
            // minWidth:0 是必需的（实测）：flex 子项默认 min-width:auto 顶在内容的 min-content 上，
            // 而这一行的会话名/状态串都 white-space:nowrap、再加模型下拉，把卡片顶死在 618px。
            // 结果窗口一窄（CSS 视口 <570，含副屏 175% 缩放）卡片就不跟着缩：420px 视口时超出去 210px，
            // 「显示」按钮整个掉到窗口外——看不见也点不到。放开这一条，卡片立刻贴回面板宽（420→396）。
            flex: '1 1 auto', minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', background: 'color-mix(in srgb, Canvas 96%, currentColor)',
            border: '1px solid color-mix(in srgb, currentColor 24%, transparent)', borderRadius: 10,
            padding: '10px 12px', boxSizing: 'border-box',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 } },
            h('b', { style: { fontSize: 14 } }, tr('已隐藏的会话')),
            h('span', { style: { fontSize: 11, opacity: 0.6 } }, tr('{n} 个', { n: hiddenRows.length })),
            h('span', { style: { flex: '1 1 auto' } }),
            btn(tr('关闭 ✕'), () => setHiddenOpen(false)),
          ),
          h('div', { style: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto' } },
            hiddenRows.length === 0 ? h('div', { style: { fontSize: 12, opacity: 0.6, padding: 6 } }, tr('没有手动隐藏过的会话')) : null,
            hiddenRows.map((s) => h('div', {
              key: s.sessionId,
              'data-hidden': s.sessionId,
              // 窄窗口时优先让「状态串」和「模型下拉」让位，会话名最后才截断；「显示」按钮永远保住（不缩）
              style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, padding: '4px 2px', borderBottom: '1px solid color-mix(in srgb, currentColor 10%, transparent)' },
            },
              stateBlock(tr(s.running ? '运行中' : '空闲'), s.running ? WARN : IDLE_COLOR, {
                'data-session-state': s.running ? 'running' : 'idle',
              }),
              h('span', { style: { fontSize: 13, flex: '0 1 230px', minWidth: 56, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: txt(s.cwd) }, s.title ?? tr('（无标题 {id}）', { id: s.sessionId.slice(0, 8) })),
              h('span', { style: { flex: '1 1 auto', minWidth: 0 } }),
              modelCell(s),
              btn(tr('显示'), () => void act('/api/queue-relay/ignore', { sessionId: s.sessionId, on: false }, '显示会话')),
            )),
            (snap.ignoredCount ?? 0) > hiddenRows.length
              ? h('div', { style: { fontSize: 11, opacity: 0.55, padding: 6 } }, tr('另有 {n} 条隐藏记录对应的会话已经不在宿主列表里了（被删或归档）', { n: (snap.ignoredCount ?? 0) - hiddenRows.length }))
              : null,
          ),
        ),
      ) : null

      return h('div', {
        style: { position: 'relative', padding: '12px 14px', color: 'inherit', height: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', minHeight: 0 },
      }, css, header, hint, queue, rows, peekBlock, editBlock, hiddenBlock)
    }

    function Icon() {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4 },
        h('rect', { x: 1.5, y: 2.5, width: 13, height: 3, rx: 1 }),
        h('rect', { x: 1.5, y: 6.5, width: 13, height: 3, rx: 1 }),
        h('path', { d: 'M4 12.5h8' }),
      )
    }

    function apply(ctx) {
      // 页面级错误探针：只活 8 秒、最多 3 条，不参与任何调度。
      let pings = 0
      const report = (note) => {
        if (pings++ < 3) void ping({ note })
      }
      const onErr = (ev) => report(`window-error: ${ev?.message} @ ${ev?.filename}:${ev?.lineno}:${ev?.colno}`)
      const onRej = (ev) => report(`unhandled: ${ev?.reason?.message ?? ev?.reason}`)
      window.addEventListener('error', onErr)
      window.addEventListener('unhandledrejection', onRej)
      setTimeout(() => {
        window.removeEventListener('error', onErr)
        window.removeEventListener('unhandledrejection', onRej)
      }, 8_000)

      try {
        if (!ctx.slots) throw new Error('ctx.slots 不存在（inject 没生效）')
        // 先注册词典再挂 slot：Panel 的 tr() 用到 boundT；locale 服务按当前语言取词。
        ctx.effect(() => ctx.locale.register(NS, dicts), 'sq: locale')
        try { boundT = ctx.locale.bind(NS) } catch { boundT = null }
        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: KEY,
          inject: () => ({}),
        }, () => h(Boundary, null, h(Panel, {})))), 'sq: main panel')

        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: KEY,
          order: 30,
          label: () => tr('会话队列'),
        }, Icon)), 'sq: sidebar entry')
        // 自证：页面一装载就在宿主日志留一行，不用开 DevTools 也能判断客户端跑没跑
        void ping({ note: 'registered' })
      } catch (error) {
        console.warn('[sq] 面板注册失败:', error?.message ?? error)
        void ping({ note: `register-failed: ${error?.message ?? error}` })
      }
    }

    exports.name = name
    exports.inject = inject
    exports.apply = apply
    return exports
  },
})
