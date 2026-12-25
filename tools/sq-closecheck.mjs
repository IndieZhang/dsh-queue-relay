// 面板开着 → 切走 → 宿主读取是否真的冻住（headless Chrome + CDP，不抢前台）。
// 用法: node sq-closecheck.mjs "http://127.0.0.1:14800/?token=<TOKEN>"
// 只看数字：active / sessions 数 / stateCalls（宿主读取次数，插件自己记的）。
import { spawn } from 'node:child_process'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PORT = 14880
const PROFILE = 'D:/sq-test/chrome-profile-verify'
const argv = process.argv.slice(2)
const url = argv[0]
if (!url) { console.log('need url'); process.exit(2) }

const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, '--no-first-run', '--window-size=1500,900', 'about:blank'], { stdio: 'ignore' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let ws
for (let i = 0; i < 30; i++) {
  await sleep(500)
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
    const page = list.find((t) => t.type === 'page')
    if (page) { ws = new WebSocket(page.webSocketDebuggerUrl); break }
  } catch {}
}
if (!ws) { console.log('连不上 Chrome，可能没起来'); chrome.kill(); process.exit(2) }
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })

let id = 0
const pending = new Map()
ws.onmessage = (e) => {
  const m = JSON.parse(e.data)
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
}
const send = (method, params = {}) => new Promise((r) => { const n = ++id; pending.set(n, (m) => r(m.result ?? m)); ws.send(JSON.stringify({ id: n, method, params })) })
await send('Runtime.enable')

const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) return 'EXC ' + JSON.stringify(r.exceptionDetails).slice(0, 300)
  return typeof r.result?.value === 'string' ? r.result.value : JSON.stringify(r.result?.value ?? null)
}
const J = async (expr) => { const s = await ev(expr); try { return JSON.parse(s) } catch { return { _raw: s } } }
const clickByText = (text) => ev(`(()=>{const els=[...document.querySelectorAll('*')].filter(e=>e.childElementCount<=2&&e.textContent&&e.textContent.trim()===${JSON.stringify(text)});const el=els[els.length-1];if(!el)return 'NOT FOUND';el.click();return 'clicked '+el.tagName})()`)

await send('Page.navigate', { url })
await sleep(4000)

// 面板开着时带 window.__sqPanel 的令牌拿完整快照；令牌过期/面板已关时退回无凭证脱敏快照。
const snap = () => J(`(async()=>{const p=window.__sqPanel||window.__SQTOOL||{};` +
  `const body=(p.panelId&&p.token)?{panelId:p.panelId,token:p.token}:null;` +
  `let r=await fetch('/api/queue-relay/queue',body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{});` +
  `if(r.status===403)r=await fetch('/api/queue-relay/queue');` +
  `const j=await r.json();return JSON.stringify({active:j.active,n:(j.sessions??[]).length,calls:j.stateCalls,ids:(j.sessions??[]).map(s=>s.sessionId)})})()`)

console.log('--- 刚进应用、还没点开面板 ---')
const first = await snap()
console.log('  ', JSON.stringify({ ...first, ids: undefined }))

console.log('\n--- 点开「会话队列」 ---')
console.log('  ', await clickByText('会话队列'))
await sleep(9000)
const open = await snap()
console.log('   开着:', JSON.stringify({ ...open, ids: undefined }))

console.log('\n--- 切走（点「插件」，面板卸载） ---')
console.log('  ', await clickByText('插件'))
await sleep(4000)
const closed = await snap()
console.log('   刚切走:', JSON.stringify({ ...closed, ids: undefined }))
await sleep(10000)
const later = await snap()
console.log('   10 秒后:', JSON.stringify({ ...later, ids: undefined }))

let fails = 0
const ok = (label, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${label}${extra ? ' :: ' + extra : ''}`); if (!cond) fails++ }
ok('没开面板时 active=false、不返宿主会话', first.active === false && first.n === 0, `active=${first.active} sessions=${first.n}`)
ok('点开以后 active=true 且有会话', open.active === true && open.n > 0, `active=${open.active} sessions=${open.n}`)
ok('开着的时候在读宿主（calls 比没开时多）', typeof open.calls === 'number' && open.calls > (first.calls ?? 0), `没开 ${first.calls} → 开着 ${open.calls}`)
ok('切走以后 active=false', closed.active === false, JSON.stringify(closed.active))
ok('切走以后不返回宿主会话', (closed.n ?? -1) === 0, `sessions=${closed.n}`)
ok('切走以后宿主读取次数冻住', typeof later.calls === 'number' && later.calls === closed.calls, `切走 ${closed.calls} → 10 秒后 ${later.calls}`)

ws.close(); chrome.kill(); await sleep(400)
console.log(`\n== ${fails === 0 ? '全部通过' : fails + ' 条失败'} ==`)
process.exit(fails ? 1 : 0)
