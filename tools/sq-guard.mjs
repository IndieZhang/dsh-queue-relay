// 面板令牌 / 防护协议实测（2026-12-20，整体审查三批改动的端到端证据）。
// 不点 UI、不发真消息、不调模型：只开一格自己的测试面板，把宿主的路由协议逐条打断看它怎么答。
//
// 跑法（先起 lab：DSH_QR_DATA=D:/sq-test/sqdata-p1 dsh queue-lab --port 14800 --no-open）：
//   node tools/sq-guard.mjs "http://127.0.0.1:14800/?token=<TOKEN>"
// 可选 SQ_LOG=<插件日志绝对路径>：跑完把引擎开关/换位日志打印出来当证据。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { BOOT, CLOSE, CLOSE_WITH, BEAT_WITH, P, PS, RAW, FAKE, SNAP, SNAP_ANON } from './sq-panel.mjs'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PORT = 14885
const url = process.argv[2]
if (!url) { console.log('need url'); process.exit(2) }

const profile = 'D:\\sq-test\\chrome-profile-guard'
fs.mkdirSync(profile, { recursive: true })
const chrome = spawn(CHROME, ['--headless=new', '--no-proxy-server', '--disable-gpu', '--hide-scrollbars',
  '--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`,
  `--remote-debugging-port=${PORT}`, '--window-size=1600,1000', 'about:blank'], { stdio: 'ignore' })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
process.on('exit', () => { try { chrome.kill('SIGKILL') } catch {} }) // 中途抛错也不留 headless Chrome
async function target() {
  for (let i = 0; i < 40; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      const p = list.find((t) => t.type === 'page')
      if (p?.webSocketDebuggerUrl) return p
    } catch {}
    await sleep(250)
  }
  throw new Error('CDP not ready')
}
const { webSocketDebuggerUrl } = await target()
const ws = new WebSocket(webSocketDebuggerUrl)
await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j) })
let mid = 0
const pend = new Map()
const send = (method, params = {}) => new Promise((res, rej) => {
  const id = ++mid; pend.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params }))
})
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); return }
})
await send('Runtime.enable'); await send('Page.enable')
await send('Page.navigate', { url })
const ev = async (e) => {
  const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) return 'THROWN: ' + (r.exceptionDetails.exception?.description ?? '').slice(0, 300)
  return typeof r.result?.value === 'string' ? r.result.value : JSON.stringify(r.result?.value ?? null)
}
const R = (s) => { try { return JSON.parse(s) } catch { return { __parse: String(s).slice(0, 200) } } }

let pass = 0
let fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name, extra ? ':: ' + extra : '') }
  else { fail++; console.log('FAIL', name, extra ? ':: ' + extra : '') }
}

await sleep(4500)

// ── 1. 开一格测试面板：激活引擎 + 领令牌 ────────────────────────────────
const boot = R(await ev(BOOT('sqguard')))
ok('开面板：200、active=true、面板计数≥1、拿到令牌',
  boot.status === 200 && boot.active === true && boot.panels >= 1 && boot.haveToken === true,
  JSON.stringify(boot))

const snap0 = R(await ev(SNAP('{active:j.active,panels:j.panels,rev:j.rev,maxText:j.maxText,listAt:j.listAt,stateCalls:j.stateCalls}')))
ok('快照带上 rev / panels / maxText / listAt（面板靠它们排序与显示时长）',
  snap0.active === true && snap0.panels >= 1 && Number.isFinite(snap0.rev) && snap0.maxText === 20000 && snap0.listAt > 0,
  JSON.stringify(snap0))

// ── 2. 没令牌的写操作一律 403（面板没开就不许改队列）─────────────────────
const noAuth = R(await ev(RAW('/api/queue-relay/enqueue', { sessionId: 'whatever', text: '没令牌也想排？' })))
ok('不带 panelId/token 排入 → 403 说清「没有开着的面板」',
  noAuth.status === 403 && /没有开着的面板/.test(noAuth.j?.error ?? ''),
  JSON.stringify(noAuth))
const noAuth2 = R(await ev(RAW('/api/queue-relay/auto', { on: true })))
ok('不带令牌开自动 → 403（自动开关也是写操作）',
  noAuth2.status === 403, JSON.stringify(noAuth2))
const regPid = R(await ev('JSON.stringify({pid:(window.__SQTOOL||{}).panelId||"",tok:(window.__SQTOOL||{}).token||""})'))
const fakePanel = R(await ev(FAKE('/api/queue-relay/remove', { id: 'nope' })))
ok('panelId 没登记 → 403', fakePanel.status === 403 && /没有开着的面板/.test(fakePanel.j?.error ?? ''), JSON.stringify(fakePanel))
const wrongTok = R(await ev(FAKE('/api/queue-relay/remove', { id: 'nope' }, regPid.pid, 'wrong-token')))
ok('panelId 登记了但令牌不符 → 403「面板令牌不符」',
  wrongTok.status === 403 && /令牌不符/.test(wrongTok.j?.error ?? ''), JSON.stringify(wrongTok))

// ── 3. 无令牌快照只回脱敏状态（不再直接给会话正文）────────────────────
const freeRead = R(await ev(SNAP_ANON('{sanitized:j.sanitized,n:(j.sessions||[]).length,items:(j.items||[]).length,drafts:Object.keys(j.drafts||{}).length,hasData:!!j.data,rev:j.rev}')))
ok('无令牌快照只给脱敏状态（active/rev 在，sessions/items/drafts/data 全为空）',
  freeRead.sanitized === true && freeRead.n === 0 && freeRead.items === 0 && freeRead.drafts === 0 && !freeRead.hasData && Number.isFinite(freeRead.rev),
  JSON.stringify(freeRead))

const revAfterFails = R(await ev(SNAP('j.rev')))
ok('被挡掉的写操作不递增 rev（403 不记账）', revAfterFails === snap0.rev, `${snap0.rev} → ${revAfterFails}`)

// ── 4. 超长明确拒绝，不再静默截断 ──────────────────────────────────────
const longEnq = R(await ev(PS('/api/queue-relay/enqueue', { sessionId: 'sq-guard-target', text: '长'.repeat(20001) })))
ok('排入 2 万零 1 字 → 400「太长…拆成两条排入」',
  longEnq.status === 400 && /太长/.test(longEnq.j?.error ?? '') && longEnq.j?.ok !== true,
  `status=${longEnq.status} err=${(longEnq.j?.error ?? '').slice(0, 60)}`)
const longDraft = R(await ev(PS('/api/queue-relay/draft', { sessionId: 'sq-guard-target', text: '长'.repeat(20001) })))
ok('存超长草稿 → 400「草稿太长…内容留在输入框里」',
  longDraft.status === 400 && /草稿太长/.test(longDraft.j?.error ?? ''), `status=${longDraft.status}`)
const emptyEnq = R(await ev(PS('/api/queue-relay/enqueue', { sessionId: 'sq-guard-target', text: '   ' })))
ok('排空白 → 400 而不是排进一条空条目', emptyEnq.status === 400, JSON.stringify(emptyEnq.j))

// ── 5. 正常排入 / rev 递增 / saveError 透出 ────────────────────────────
const sid = R(await ev(SNAP('(j.sessions||[])[0]?.sessionId||null')))
console.log('用现有会话排入（不发真消息）：', sid)
const e1 = R(await ev(P('/api/queue-relay/enqueue', { sessionId: sid, text: 'SQTEST-guard A（不会发出，只测协议）' })))
const e2 = R(await ev(P('/api/queue-relay/enqueue', { sessionId: sid, text: 'SQTEST-guard B（不会发出，只测协议）' })))
ok('排入两条：ok=true、items 带上、saveError=null、rev 比之前大 2',
  e1.ok === true && e2.ok === true && e1.saveError === null && e2.item?.state === 'pending' &&
  e2.rev === snap0.rev + 2, `rev ${snap0.rev} → ${e2.rev}，items=${(e2.items ?? []).length}`)
const idA = e1.item.id
const idB = e2.item.id

// ── 6. ↑↓ 换位：只跟「还在排」的换，换不动要说原因 ─────────────────────
const mvDown = R(await ev(PS('/api/queue-relay/update', { id: idB, move: 'down' })))
ok('最后一条点「下」→ 409 说「后面没有还在排的条目可换」',
  mvDown.status === 409 && /后面没有还在排的条目/.test(mvDown.j?.error ?? ''), `status=${mvDown.status} err=${(mvDown.j?.error ?? '').slice(0, 50)}`)
const mvUp = R(await ev(P('/api/queue-relay/update', { id: idB, move: 'up' })))
const orderNow = (mvUp.items ?? []).map((i) => i.id).join(',')
const posA = orderNow.split(',').indexOf(idA)
const posB = orderNow.split(',').indexOf(idB)
ok('B 点上「上」跟 A 对调：moved 带 from/to，存储顺序真的变了',
  mvUp.ok === true && mvUp.moved && mvUp.moved.from > mvUp.moved.to && posA >= 0 && posB >= 0 && posB < posA,
  `moved=${JSON.stringify(mvUp.moved)} 顺序=${orderNow}`)
const mvUp2 = R(await ev(PS('/api/queue-relay/update', { id: idB, move: 'up' })))
ok('已经在最前再点「上」→ 409，不是静默没反应', mvUp2.status === 409, JSON.stringify(mvUp2.j))
const badText = R(await ev(PS('/api/queue-relay/update', { id: idA, text: '  ' })))
ok('把条目正文改成空 → 400（不能悄悄变成空条目）', badText.status === 400, JSON.stringify(badText.j))
const mvGone = R(await ev(PS('/api/queue-relay/update', { id: 'not-an-item', move: 'up' })))
ok('换一条不存在的 → 404', mvGone.status === 404, JSON.stringify(mvGone.j))

// ── 7. 草稿 / 并发钳位 / 自动开关 ─────────────────────────────────────
const draft = R(await ev(PS('/api/queue-relay/draft', { sessionId: sid, text: 'SQTEST-guard 草稿' })))
ok('存草稿：ok=true、带 rev', draft.status === 200 && draft.j?.ok === true && Number.isFinite(draft.j?.rev), JSON.stringify(draft.j))
const conc99 = R(await ev(PS('/api/queue-relay/concurrency', { n: 99 })))
ok('并发填 99 → 钳到上限 4 并落盘', conc99.j?.concurrency === 4 && conc99.j?.maxConcurrency === 4, JSON.stringify(conc99.j))
const conc0 = R(await ev(PS('/api/queue-relay/concurrency', { n: 'abc' })))
ok('并发填脏值 → 钳回 1，不炸', conc0.j?.concurrency === 1, JSON.stringify(conc0.j))
const autoOn = R(await ev(PS('/api/queue-relay/auto', { on: true })))
const autoOff = R(await ev(PS('/api/queue-relay/auto', { on: false })))
ok('自动开关往返：ok=true、autoOn 跟着变', autoOn.j?.autoOn === true && autoOff.j?.autoOn === false, JSON.stringify(autoOff.j))
const peek = R(await ev(PS('/api/queue-relay/peek', { sessionId: sid })))
ok('peek 认令牌（不是 403），答案带上 textCapped（截断要看得见）',
  peek.status !== 403 && (peek.j?.answer ? typeof peek.j.answer.textCapped === 'boolean' : peek.j?.ok === true),
  `status=${peek.status} answer=${JSON.stringify(peek.j?.answer ?? null).slice(0, 110)}`)

// ── 8. 模型目录只在面板激活时可读 ─────────────────────────────────────
const modelsOpen = R(await ev(PS('/api/queue-relay/models')))
ok('面板开着时带令牌 /models 可取（不是一句「未激活」）', modelsOpen.status === 200, JSON.stringify(modelsOpen).slice(0, 200))
const modelsNoTok = R(await ev(RAW('/api/queue-relay/models', {})))
ok('面板开着时 /models 无令牌 → 403（模型目录也要令牌）', modelsNoTok.status === 403, JSON.stringify(modelsNoTok).slice(0, 200))

// ── 9. 「确认跑完」/「清理」（修 A3 / C5）───────────────────────────────
const confirmNoTok = R(await ev(RAW('/api/queue-relay/confirm', { id: idA })))
ok('不带令牌的 /confirm → 403（不能让外部脚本替用户收尾）', confirmNoTok.status === 403, JSON.stringify(confirmNoTok.j))
const pruneNoTok = R(await ev(FAKE('/api/queue-relay/prune', {})))
ok('假令牌 /prune → 403，条目一条都没少', pruneNoTok.status === 403, JSON.stringify(pruneNoTok.j))
const confirm404 = R(await ev(PS('/api/queue-relay/confirm', { id: 'q-nope-nope' })))
ok('确认一条不存在的条目 → 404', confirm404.status === 404, JSON.stringify(confirm404.j))
const cA = R(await ev(P('/api/queue-relay/confirm', { id: idA })))
ok('「已收到」把条目收成 done（带 from 记账）',
  cA.ok === true && cA.item?.state === 'done', `state=${cA.item?.state}`)
const cAgain = R(await ev(P('/api/queue-relay/confirm', { id: idA })))
ok('再点一次「已收到」不报错、状态还是 done（幂等）',
  cAgain.ok === true && cAgain.item?.state === 'done', `status=${cAgain.status}`)
const beforePrune = (R(await ev(SNAP('j.items'))).length ?? 0)
const pr = R(await ev(P('/api/queue-relay/prune', {})))
ok('清理：done 条目被清掉，还在排的 idB 一条不动',
  pr.ok === true && pr.dropped?.done >= 1 && (pr.after ?? 0) < beforePrune &&
  (R(await ev(SNAP('j.items'))).some((i) => i.id === idB)),
  `before=${beforePrune} after=${pr.after} dropped=${JSON.stringify(pr.dropped)}`)
const prAgain = R(await ev(P('/api/queue-relay/prune', {})))
ok('再清一次：没得清也回 ok，条目数不变（幂等）',
  prAgain.ok === true && prAgain.dropped?.done === 0 && prAgain.after === pr.after,
  `after=${prAgain.after} dropped=${JSON.stringify(prAgain.dropped)}`)
const capNote = R(await ev(SNAP('j.items.length')))
ok('清理后队列只剩排着的（≤2 条）', capNote <= 2, `items=${capNote}`)

// ── 9b. 收尾删条目，清干净 ─────────────────────────────────────────────
const rm1 = R(await ev(P('/api/queue-relay/remove', { id: idA })))
const rm2 = R(await ev(P('/api/queue-relay/remove', { id: idB })))
ok('删掉两条测试条目：items 里没有它们了',
  (rm2.items ?? []).every((i) => i.id !== idA && i.id !== idB), `items=${(rm2.items ?? []).length}`)

// ── 10. 关面板：引擎停摆 → 写操作全 403 → 模型目录 409 ──────────────────
const closed = R(await ev(CLOSE))
ok('关面板：active=false、面板计数回 0', closed.status === 200 && closed.active === false && closed.panels === 0, JSON.stringify(closed))
const afterClose = R(await ev(PS('/api/queue-relay/enqueue', { sessionId: sid, text: '面板关了还想排' })))
ok('面板关掉后排入 → 403（关着就不许改）', afterClose.status === 403, JSON.stringify(afterClose))
const selfAssert = R(await ev(BEAT_WITH('attacker-panel', 'attacker-token')))
ok('自己编一对 panelId+token 想混进来 → 403，引擎也不会被叫醒',
  selfAssert.status === 403 && selfAssert.j?.active !== true, JSON.stringify(selfAssert.j))
const stillClosed = R(await ev(SNAP('{active:j.active,panels:j.panels}')))
ok('被拒的假面板没有把面板计数加上去', stillClosed.active === false && stillClosed.panels === 0, JSON.stringify(stillClosed))
const modelsClosed = R(await ev(PS('/api/queue-relay/models')))
ok('面板关掉时 /models → 409（不去读宿主模型服务）', modelsClosed.status === 409, JSON.stringify(modelsClosed))

// ── 11. 僵尸面板：被看门狗判掉 → 下一次心跳自己记回来（不用切走再切回）───
const zombie = 'sqguard-zombie'
const zOpen = R(await ev(`(async()=>{const r=await fetch('/api/queue-relay/open',{method:'POST',headers:{'content-type':'application/json'},` +
  `body:JSON.stringify({panelId:${JSON.stringify(zombie)}})});const j=await r.json();` +
  `window.__SQZ={panelId:${JSON.stringify(zombie)},token:j.token};` +
  `return JSON.stringify({status:r.status,active:j.active,panels:j.panels,sameTokenAsOther:j.token===${JSON.stringify(regPid.tok)}})})()`))
ok('再开一格面板（故意不发心跳）：panels=1、active=true、每格令牌各不相同',
  zOpen.status === 200 && zOpen.active === true && zOpen.panels === 1 && zOpen.sameTokenAsOther === false, JSON.stringify(zOpen))
console.log('… 故意不发心跳，等看门狗判掉（上限 45 秒）')
let stale = {}
const staleT0 = Date.now()
for (;;) {
  stale = R(await ev(SNAP('{active:j.active,panels:j.panels}')))
  if (stale.active === false && stale.panels === 0) break
  if (Date.now() - staleT0 > 45000) break
  await sleep(3000)
}
ok(`心跳断供 ${((Date.now() - staleT0) / 1000).toFixed(0)} 秒 → 看门狗判掉，引擎自己停摆`,
  stale.active === false && stale.panels === 0, JSON.stringify(stale))
const zPid = R(await ev('JSON.stringify(window.__SQZ||{})'))
const revive = R(await ev(BEAT_WITH(zombie, zPid.token)))
ok('僵尸面板下一次心跳（原 panelId+token）→ 自己记回来，active 回 true',
  revive.status === 200 && revive.j?.revived === true && revive.j?.active === true, JSON.stringify(revive.j))
const wrongBeat = R(await ev(BEAT_WITH(zombie, 'wrong')))
ok('真 panelId 配错令牌的心跳 → 403，不会把引擎点亮', wrongBeat.status === 403, JSON.stringify(wrongBeat.j))
const badRevive = R(await ev(BEAT_WITH('ghost-panel', 'ghost-token')))
ok('陌生 panelId 的心跳 → 403「没在宿主这儿登记过」',
  badRevive.status === 403 && /登记过|重开面板/.test(badRevive.j?.error ?? ''), JSON.stringify(badRevive.j))
const wrongClose = R(await ev(CLOSE_WITH(zombie, 'wrong')))
ok('猜得到 panelId 但令牌不对 → 关不掉别人的面板', wrongClose.status === 403, JSON.stringify(wrongClose))
const closed2 = R(await ev(CLOSE_WITH(zombie, zPid.token)))
ok('用对的令牌关掉这格：active=false、计数回 0', closed2.active === false && closed2.panels === 0, JSON.stringify(closed2))
const reopen = R(await ev(`(async()=>{const r=await fetch('/api/queue-relay/open',{method:'POST',headers:{'content-type':'application/json'},` +
  `body:JSON.stringify({panelId:${JSON.stringify(zombie)}})});const j=await r.json();` +
  `window.__SQZ={panelId:${JSON.stringify(zombie)},token:j.token};` +
  `return JSON.stringify({status:r.status,sameToken:j.token===${JSON.stringify(zPid.token)},active:j.active,panels:j.panels})})()`))
ok('关过的 panelId 重新 open：发的是新令牌（旧身份真的作废）',
  reopen.status === 200 && reopen.sameToken === false && reopen.active === true, JSON.stringify(reopen))
const reopenBeat = R(await ev(BEAT_WITH(zombie, zPid.token)))
ok('旧令牌在重新 open 之后不再好用 → 403', reopenBeat.status === 403, JSON.stringify(reopenBeat.j))
const z2 = R(await ev('JSON.stringify(window.__SQZ||{})'))
const closed3 = R(await ev(CLOSE_WITH(zombie, z2.token)))
ok('收尾关掉最后一格：active=false', closed3.active === false && closed3.panels === 0, JSON.stringify(closed3))

// ── 12. 关闭零占用：22 秒内宿主读取次数冻住 ─────────────────────────────
const idleA = R(await ev(SNAP('j.stateCalls')))
await sleep(22000)
const idleB = R(await ev(SNAP('j.stateCalls')))
ok('面板关掉 22 秒：宿主会话读取次数完全不动（关闭零占用）',
  idleA === idleB, `stateCalls ${idleA} → ${idleB}`)

console.log(`\n== 协议实测：${pass} 通过 / ${fail} 失败 ==`)

if (process.env.SQ_LOG && fs.existsSync(process.env.SQ_LOG)) {
  const lines = fs.readFileSync(process.env.SQ_LOG, 'utf8').split('\n').filter(Boolean)
  const want = /engine:|queue:move|plugin:load/
  console.log('\n-- 插件日志里的引擎开关 / 换位轨迹 --')
  for (const l of lines) {
    const o = JSON.parse(l)
    if (want.test(o.kind)) console.log(o.iso, o.kind, JSON.stringify(o).replace(/^\{[^}]*"kind"/, '"kind"').slice(0, 160))
  }
}
ws.close()
chrome.kill('SIGKILL')
process.exit(fail ? 1 : 0)
