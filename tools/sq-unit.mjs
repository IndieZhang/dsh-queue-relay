// 纯函数自测：过滤规则（归档 / 回收站 / 空白 / 手动隐藏）+ 模型列选择。
// 不连宿主、不写任何数据：喂真回收站目录名 + 合成行，直接断言。
// 用法: node sq-unit.mjs
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { promises as fs } from 'node:fs'

// Works in both layouts: workspace (../queue/index.js) and a repo whose root is the package.
const PKG_ROOT = await fs.access(path.resolve(import.meta.dirname, '..', 'queue', 'index.js'))
  .then(() => path.resolve(import.meta.dirname, '..', 'queue'), () => path.resolve(import.meta.dirname, '..'))
const PLUGIN = path.join(PKG_ROOT, 'index.js')
const TRASH = process.env.SQ_TRASH_DIR || 'D:/AI-Data/DSH-Data/home/session-trash'
const { testables } = await import(pathToFileURL(PLUGIN).href)
const { trashIdsOf, splitRows, modelSelOf, fmtModel, deadItemIds, runningIdsOf, planDispatch, clampConcurrency, movePair, MOVABLE_STATES, EDITABLE_STATES, trimFinished, ALIVE_STATES, mergeRunning, num, pidAlive, validTimeZone, timeZoneOf, isMissingSessionError, isAbortError } = testables

let fails = 0
const ok = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${label}${extra ? ' :: ' + extra : ''}`)
  if (!cond) fails++
}

// 1) 回收站目录名 → 会话 id：有真实 DSH 回收站就用真目录，干净检出也能用合成清单跑
let names
try {
  names = await fs.readdir(TRASH)
} catch {
  names = [
    '20260101T000000Z-session-11111111-1111-4111-8111-111111111111',
    '20260102T000000Z-22222222-2222-4222-8222-222222222222',
  ]
}
const ids = trashIdsOf(names)
ok('回收站清单读到了', ids.length > 0, `${names.length} 个目录 → ${ids.length} 个 id`)
const prefixed = names.filter((n) => /^\d{8}T\d{6}Z-session-/.test(n))
const bare = names.filter((n) => /^\d{8}T\d{6}Z-[0-9a-f-]{36}$/.test(n))
const strip = (n) => n.replace(/^\d{8}T\d{6}Z-/, '')
ok('session- 前缀的：去掉时间戳前缀就是会话 id', prefixed.length > 0 && ids.includes(strip(prefixed[0])), `例 ${prefixed[0]} → ${strip(prefixed[0])}`)
if (bare.length) ok('裸 uuid 的：同样取出来', ids.includes(strip(bare[0])), `例 ${bare[0]} → ${strip(bare[0])}`)
ok('不会把时间戳留在 id 里', !ids.some((id) => /^\d{8}T/.test(id)))

// 2) 过滤规则：归档 / 回收站 / 空白 / 手动隐藏 / 正常
const archivedId = 'session-aaaaaaaa-0000-4000-8000-000000000001'
const trashedId = strip(prefixed[0]) // 宿主 list 里的那一行是会话 id，不是目录名
const blankId = 'session-cccccccc-0000-4000-8000-000000000003'
const ignoredId = 'session-dddddddd-0000-4000-8000-000000000004'
const normalId = 'session-eeeeeeee-0000-4000-8000-000000000005'
const blankIgnoredId = 'session-ffffffff-0000-4000-8000-000000000006'
const row = (sessionId, extra = {}) => ({
  sessionId,
  running: false,
  blank: false,
  updatedAt: 1,
  projections: { values: { title: sessionId.slice(-4), modelSelection: { lastUsed: { provider: 'p1', model: 'm1' } } } },
  ...extra,
})
const hostRows = [
  row(archivedId),
  row(trashedId), // 内存里没清干净的「幽灵行」：文件已搬进回收站，list 里还在
  row(blankId, { blank: true }),
  row(ignoredId),
  row(normalId),
  row(blankIgnoredId, { blank: true }), // 既空白又手动隐藏过：按空白算，别进【已隐藏】（点了「显示」也不会冒出来）
  { sessionId: 12345 }, // 脏数据不能炸面板
]
const exclude = new Set([archivedId, ...ids])
const split = splitRows(hostRows, exclude, [ignoredId, blankIgnoredId])
ok('归档会话不出现在任何一侧', !split.kept.some((r) => r.sessionId === archivedId) && !split.hidden.some((r) => r.sessionId === archivedId))
ok('回收站幽灵行被滤掉（不进【已隐藏】，也不进列表）',
  !split.kept.some((r) => r.sessionId === trashedId) && !split.hidden.some((r) => r.sessionId === trashedId), `trashed=${trashedId}`)
ok('空白会话不进列表也不进【已隐藏】', !split.kept.some((r) => r.sessionId === blankId) && !split.hidden.some((r) => r.sessionId === blankId), `blank=${split.blank}`)
ok('手动隐藏的进【已隐藏】，空白+隐藏只算空白', split.hidden.length === 1 && split.hidden[0].sessionId === ignoredId, `hidden=${split.hidden.map((r) => r.sessionId.slice(-1))} blank=${split.blank}`)
ok('空白计数把两种空白都算上', split.blank === 2, `blank=${split.blank}`)
ok('正常会话留在列表', split.kept.length === 1 && split.kept[0].sessionId === normalId)
ok('脏行被跳过而不是抛异常', split.kept.length + split.hidden.length === 2, `dropped=${split.dropped}`)

// 3) 模型列：next 优先于 lastUsed（切完立刻能看到新模型）
const sel = modelSelOf({ projections: { values: { modelSelection: { lastUsed: { provider: 'p1', model: 'm1' }, next: { provider: 'p2', model: 'm2', reasoningEffort: 'high' } } } } })
ok('modelSelection.next 优先', sel?.model === 'm2' && sel?.provider === 'p2', JSON.stringify(sel))
ok('fmtModel 输出文本', fmtModel(sel) === 'p2 / m2', fmtModel(sel))
ok('没有 next 时退回 lastUsed', modelSelOf({ projections: { values: { modelSelection: { lastUsed: { provider: 'p1', model: 'm1' } } } } })?.model === 'm1')
ok('全没有时不炸', fmtModel(modelSelOf({ projections: { values: {} } })) === null)

// 4) 队列条目：目标会话已归档/进回收站的要挑出来（但只是标记，不删条目）
const dead = deadItemIds([{ id: 'q1', sessionId: trashedId }, { id: 'q2', sessionId: normalId }, { id: 'q3', sessionId: archivedId }], new Set([archivedId, ...ids]))
ok('目标没了的条目被挑出来，正常那条不动', JSON.stringify(dead) === JSON.stringify(['q1', 'q3']), JSON.stringify(dead))
ok('exclude 拿不到时不炸也不误伤', deadItemIds([{ id: 'q1', sessionId: normalId }], null).length === 0 && deadItemIds(null, new Set()).length === 0)
const deadByLive = deadItemIds(
  [{ id: 'q1', sessionId: 'gone-session' }, { id: 'q2', sessionId: normalId }],
  new Set(),
  new Set([normalId]),
)
ok('宿主 list 里找不到的目标也算 dead（有 liveIds 时）', JSON.stringify(deadByLive) === JSON.stringify(['q1']), JSON.stringify(deadByLive))

// 5) 并发：钳位、正在执行的会话、以及「这一轮该投哪几条」
ok('并发钳到 1..4（脏值回落 1）',
  clampConcurrency(0) === 1 && clampConcurrency(9) === 4 && clampConcurrency('3') === 3
  && clampConcurrency(undefined) === 1 && clampConcurrency(null) === 1 && clampConcurrency(2.7) === 2,
  [0, 9, '3', undefined, null, 2.7].map(clampConcurrency).join(','))
ok('list 行只认 running === true',
  JSON.stringify(runningIdsOf([{ sessionId: 'a', running: true }, { sessionId: 'b', running: false }, { sessionId: 'c' }, null])) === JSON.stringify(['a']))

const T = 1_000_000_000_000
const COOL = 60_000
const mk = (id, sessionId, state = 'pending') => ({ id, sessionId, text: '做事', state })
const free = (...sids) => new Map(sids.map((s) => [s, true]))
const old = (...sids) => new Map(sids.map((s) => [s, T - COOL - 1]))

// 用户定①：并发 1 = 严格串行，别的会话在跑（哪怕跟队列无关）就一条都不投
ok('并发 1：有会话在跑就不投',
  planDispatch({ items: [mk('i1', 'A')], idle: free('A'), idleSince: old('A'), busy: new Set(['Z']), cap: 1, at: T, cooldownMs: COOL }).length === 0)
ok('并发 1：没人跑、A 空闲够 60s → 投',
  planDispatch({ items: [mk('i1', 'A')], idle: free('A'), idleSince: old('A'), busy: new Set(), cap: 1, at: T, cooldownMs: COOL }).map((x) => x.id).join() === 'i1')
ok('空闲还没满 60s 不投',
  planDispatch({ items: [mk('i1', 'A')], idle: free('A'), idleSince: new Map([['A', T - 5_000]]), busy: new Set(), cap: 1, at: T, cooldownMs: COOL }).length === 0)
ok('空闲时刻还没观察到（第一轮）不投',
  planDispatch({ items: [mk('i1', 'A')], idle: free('A'), idleSince: new Map(), busy: new Set(), cap: 2, at: T, cooldownMs: COOL }).length === 0)
ok('并发 2：已占 1 路就只补 1 条',
  planDispatch({ items: [mk('i1', 'A'), mk('i2', 'B')], idle: free('A', 'B'), idleSince: old('A', 'B'), busy: new Set(['Z']), cap: 2, at: T, cooldownMs: COOL }).map((x) => x.id).join() === 'i1')
ok('并发 3：按 items 原顺序投，同一会话不连投两条',
  planDispatch({ items: [mk('i1', 'A'), mk('i2', 'B'), mk('i3', 'A'), mk('i4', 'C')], idle: free('A', 'B', 'C'), idleSince: old('A', 'B', 'C'), busy: new Set(), cap: 3, at: T, cooldownMs: COOL }).map((x) => x.id).join() === 'i1,i2,i4')
ok('目标会话不空闲就跳过它看后面',
  planDispatch({ items: [mk('i1', 'A'), mk('i2', 'B')], idle: new Map([['A', false], ['B', true]]), idleSince: old('B'), busy: new Set(), cap: 2, at: T, cooldownMs: COOL }).map((x) => x.id).join() === 'i2')
ok('脏输入不炸（items 缺失 / busy 给数组）',
  planDispatch({ cap: 4, at: T, cooldownMs: COOL }).length === 0
  && planDispatch({ items: [mk('i1', 'A')], idle: free('A'), idleSince: old('A'), busy: ['Z'], cap: 2, at: T, cooldownMs: COOL }).length === 1
  && planDispatch({ items: [mk('i1', 'A')], idle: free('A'), idleSince: old('A'), busy: ['A'], cap: 2, at: T, cooldownMs: COOL }).length === 0)

// 6) ↑↓ 换位（修 B3）：只在「还没排完」的条目之间换，跑完/失败的不参与；其余条目顺序不动
const seq = (...st) => st.map((s, i) => ({ id: `m${i}`, state: s }))
const idSeq = (a) => a.map((x) => x.id).join(',')
const mv = (arr, id, dir) => { const r = movePair(arr, id, dir); return [idSeq(arr), r] }
{
  const [out, r] = mv(seq('pending', 'done', 'pending'), 'm0', 'down')
  ok('向下换会跳过跑完的条目（跟它换的是 m2，不是 done）', out === 'm2,m1,m0' && r && r.from === 0 && r.to === 2, `${out} :: ${JSON.stringify(r)}`)
}
{
  const [out, r] = mv(seq('done', 'pending', 'failed', 'sent'), 'm3', 'up')
  ok('向上换也跳过 done/failed（跟还在排的 m1 对调，其余位置不动）', out === 'm0,m3,m2,m1' && r.from === 3 && r.to === 1, `${out} :: ${JSON.stringify(r)}`)
}
{
  const [out, r] = mv(seq('pending', 'done', 'failed'), 'm0', 'down')
  ok('后面没有还在排的回 null（面板要显示原因，不能静默没反应）', out === 'm0,m1,m2' && r === null, out)
}
{
  const [out, r] = mv(seq('pending', 'pending'), 'm0', 'up')
  ok('已经在最前，向上回 null 且顺序不动', out === 'm0,m1' && r === null, out)
}
ok('unknown 也算「还在排」（可以挪），done/failed 不参与',
  MOVABLE_STATES.has('unknown') && MOVABLE_STATES.has('pending') && MOVABLE_STATES.has('sent')
  && !MOVABLE_STATES.has('done') && !MOVABLE_STATES.has('failed'))
ok('正文编辑只给待投（pending）条目',
  EDITABLE_STATES.size === 1 && EDITABLE_STATES.has('pending'))
{
  const [out, r] = mv(seq('pending', 'unknown', 'pending'), 'm2', 'up')
  ok('unknown 条目可换位', out === 'm0,m2,m1' && r !== null, out)
}
{
  const a = seq('pending', 'pending')
  const r = movePair(a, 'm1', 'sideways')
  ok('dir 只认 down，其它一律当 up（脏值不炸）', r !== null && r.from === 1 && r.to === 0, JSON.stringify(r))
}
ok('脏输入不炸（items 非数组 / id 找不到）',
  movePair(null, 'x', 'up') === null && movePair([], 'x', 'up') === null && movePair(seq('pending'), 'nope', 'up') === null)

// ── 条目上限清理（修 C5）：只砍已结束的旧条目，活条目一条不动 ──
{
  const items = [
    { id: 'a', state: 'done' }, { id: 'b', state: 'failed' }, { id: 'c', state: 'pending' },
    { id: 'd', state: 'done' }, { id: 'e', state: 'sending' }, { id: 'f', state: 'unknown' },
    { id: 'g', state: 'sent' }, { id: 'h', state: 'done' },
  ]
  const dropped = trimFinished(items, 2)
  ok('上限清理砍掉最早的已结束条目，留最新 2 条',
    dropped === 2 && items.map((i) => i.id).join('') === 'cdefgh', `${dropped} / ${items.map((i) => i.id).join('')}`)
}
{
  const items = [{ id: 'p', state: 'pending' }, { id: 's', state: 'sending' }, { id: 'u', state: 'unknown' }, { id: 'x', state: 'sent' }]
  ok('还在排 / 正在投 / 不确定 / 投出去没判完的一条都不砍',
    trimFinished(items, 0) === 0 && items.length === 4, items.map((i) => i.state).join(','))
  ok('活状态集合就是这四个', ALIVE_STATES.size === 4 && ['pending', 'sending', 'unknown', 'sent'].every((s) => ALIVE_STATES.has(s)))
}
{
  const items = [{ id: 'a', state: 'done' }, { id: 'b', state: 'done' }]
  ok('没超上限就一条不砍', trimFinished(items, 5) === 0 && items.length === 2)
}
ok('上限清理脏输入不炸（非数组 / 空 / 缺 state）',
  trimFinished(null, 5) === 0 && trimFinished([], 0) === 0 && trimFinished([{ id: 'x' }], 0) === 1)

// ── 修 T3.2：running = 宿主 list ∪ 官方 status 事件（事件有时比 list 新）
{
  const t = 1_000_000
  const events = new Map([['b', t - 1000], ['c', t - 99_000], ['', t]])
  const set = mergeRunning([{ sessionId: 'a', running: true }, { sessionId: 'z', running: false }], events, t, 25_000)
  ok('running 合并：list 说在跑的 + 事件里没过期都要，过期的和空 id 不要',
    [...set].sort().join(',') === 'a,b', [...set].sort().join(','))
  const dirty = mergeRunning(undefined, 'not-a-map', t, 1000)
  ok('running 合并脏输入不炸（rows 非数组 / events 不是 Map）', dirty instanceof Set && dirty.size === 0, `size=${dirty.size}`)
}
// ── 修 T3.1：配置钳位（脏值退回默认，0 是合法值）
ok('配置取数钳位：非数字回默认、超界夹边界、0 保留（冷却可以是 0）',
  num('abc', 1, 10, 5) === 5 && num(999, 1, 10, 5) === 10 && num(-5, 1, 10, 5) === 1 && num(0, 0, 60_000, 60_000) === 0)
ok('进程探活：自己活着、不存在的 pid 死了',
  pidAlive(process.pid) === true && pidAlive(2_147_483_647) === false && pidAlive(0) === false)
ok('时区校验：合法 IANA 时区通过，非法/空值回 null',
  validTimeZone('UTC') === 'UTC' && validTimeZone('Asia/Shanghai') === 'Asia/Shanghai'
  && validTimeZone('Not/AZone') === null && validTimeZone('') === null && validTimeZone(null) === null)
ok('条目时区优先用客户端的合法值，否则退回宿主时区（不再写死上海）',
  timeZoneOf({ clientTimeZone: 'Asia/Tokyo' }) === 'Asia/Tokyo'
  && timeZoneOf({ clientTimeZone: 'Not/AZone' }) === timeZoneOf({})
  && timeZoneOf({}) === timeZoneOf({}))
ok('缺会话错误识别：not found / 不存在算，普通网络错不算',
  isMissingSessionError(new Error('session not found')) === true
  && isMissingSessionError(new Error('会话不存在')) === true
  && isMissingSessionError(new Error('network down')) === false
  && isMissingSessionError(null) === false)
ok('abort 错误识别：AbortError / ABORT_ERR 算，普通错不算',
  isAbortError({ name: 'AbortError' }) === true && isAbortError({ code: 'ABORT_ERR' }) === true
  && isAbortError(new Error('boom')) === false && isAbortError(null) === false)

// ── 客户端 i18n 自检：EN 词典可解析、无重复 key、tr('...') 字面量全覆盖、占位符一致
{
  const client = await fs.readFile(path.join(PKG_ROOT, 'client.js'), 'utf8')
  const body = client.match(/const EN = \{([\s\S]*?)\n    \}/)?.[1] ?? ''
  const re = /^      ("(?:\\.|[^"\\])*")\s*:\s*("(?:\\.|[^"\\])*"),?\s*$/gm
  const map = new Map()
  const dup = []
  for (const m of body.matchAll(re)) {
    const k = JSON.parse(m[1])
    const v = JSON.parse(m[2])
    if (map.has(k)) dup.push(k)
    map.set(k, v)
  }
  ok('EN 词典可解析、无重复 key', map.size >= 150 && dup.length === 0, `keys=${map.size} dup=${dup.length}`)
  const keys = [...client.matchAll(/\btr\('((?:[^'\\]|\\.)*)'/g)].map((m) => m[1].replace(/\\(.)/g, '$1'))
  const missing = [...new Set(keys.filter((k) => !map.has(k)))]
  ok('所有 tr(字面量) 都有英文译文', missing.length === 0, `used=${new Set(keys).size} missing=${missing.slice(0, 3).join('|')}`)
  const ph = (t) => (t.match(/\{\w+\}/g) ?? []).sort().join(',')
  const bad = [...map].filter(([k, v]) => ph(k) !== ph(v))
  ok('中英占位符一致', bad.length === 0, `bad=${bad.slice(0, 2).map(([k]) => k).join('|')}`)
  const untranslated = [...map].filter(([, v]) => /[\u3400-\u9fff]/.test(v))
  ok('英文译文里没有残留中文', untranslated.length === 0, `left=${untranslated.length}`)
}

console.log(fails === 0 ? '\n== 全部通过 ==' : `\n== ${fails} 条失败 ==`)
process.exit(fails ? 1 : 0)
