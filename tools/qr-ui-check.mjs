// Queue Relay panel responsive/i18n/theme check (headless Chrome + CDP).
// Usage: node qr-ui-check.mjs <lab URL with token> [en|zh]
// Env: SQ_CHROME_PROFILE, SQ_CHROME_LANG, SQ_UI_SHOT_PREFIX, SQ_UI_PORT (default 14880).
// Asserts no horizontal page/panel overflow at 1500/980/700/560/420 px, DPR 1.75,
// key controls inside the viewport, expected localized labels, and no console errors.
import { spawn } from 'node:child_process'
import fs from 'node:fs'

const CHROME = process.env.SQ_CHROME_EXE || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PORT = Number(process.env.SQ_UI_PORT || 14880)
const url = process.argv[2]
const lang = process.argv[3] || 'en'
const profile = process.env.SQ_CHROME_PROFILE || `D:\\sq-test\\chrome-profile-ui-${lang}`
const shotPrefix = process.env.SQ_UI_SHOT_PREFIX || ''
if (!url) { console.log('usage: node qr-ui-check.mjs <lab URL with token> [en|zh]'); process.exit(2) }

fs.mkdirSync(profile, { recursive: true })
const langArgs = process.env.SQ_CHROME_LANG ? [`--lang=${process.env.SQ_CHROME_LANG}`] : []
const chrome = spawn(CHROME, [
  '--headless=new', '--no-proxy-server', '--disable-gpu', '--hide-scrollbars',
  '--no-first-run', '--no-default-browser-check', ...langArgs,
  `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`,
  '--window-size=1600,1000', 'about:blank',
], { stdio: 'ignore' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
process.on('exit', () => { try { chrome.kill('SIGKILL') } catch {} })

const target = await (async () => {
  for (let i = 0; i < 80; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      const page = list.find((t) => t.type === 'page')
      if (page?.webSocketDebuggerUrl) return page
    } catch {}
    await sleep(250)
  }
  throw new Error('CDP endpoint not ready')
})()
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j) })
let mid = 0
const pend = new Map()
const logs = []
const send = (method, params = {}) => new Promise((res, rej) => {
  const id = ++mid; pend.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params }))
})
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pend.has(m.id)) {
    const p = pend.get(m.id); pend.delete(m.id)
    m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result)
    return
  }
  if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) {
    logs.push(`[console.${m.params.type}] ` + m.params.args.map((a) => a.value ?? a.description ?? a.type).join(' ').slice(0, 300))
  } else if (m.method === 'Log.entryAdded' && ['error', 'warning'].includes(m.params.entry.level)) {
    logs.push(`[log.${m.params.entry.level}] ${String(m.params.entry.text).slice(0, 300)}`)
  } else if (m.method === 'Runtime.exceptionThrown') {
    logs.push('[exception] ' + (m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text ?? '').slice(0, 600))
  }
})
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error('page eval failed: ' + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? ''))
  return typeof r.result?.value === 'string' ? r.result.value : JSON.stringify(r.result?.value ?? null)
}
await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable')
await send('Page.navigate', { url })
await sleep(5500)

// Dismiss onboarding overlays if present (Preview Notice / sign-in dialog).
await evalJs(`(async()=>{
  const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
  for (const t of ["Continue", "继续"]) {
    const el=[...document.querySelectorAll("button")].find(b=>(b.textContent||"").trim()===t);
    if (el) { el.click(); await sleep(500); break }
  }
  for (let i=0;i<3;i++) {
    const dlgs=[...document.querySelectorAll('[role="dialog"]')];
    if (!dlgs.length) break;
    let closed=false;
    for (const d of dlgs) {
      const b=[...d.querySelectorAll("button")].find(b=>/close|关闭/i.test(b.getAttribute("aria-label")||"") || /^[✕×xX]$/.test((b.textContent||"").trim()));
      if (b) { b.click(); closed=true; break }
    }
    if (!closed) document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
    await sleep(400);
  }
})()`)

const labels = lang === 'zh'
  ? { tab: '会话队列', refresh: '刷新', auto: ['开启自动接力', '关闭自动接力'], clean: '清理' }
  : { tab: 'Queue Relay', refresh: 'Refresh', auto: ['Start auto relay', 'Stop auto relay'], clean: 'Clean up' }

// Open the Queue Relay panel if it is not already visible.
if ((await evalJs('!!document.querySelector("[data-sq-status]")')) !== 'true') {
  const clicked = await evalJs(`(()=>{const b=[...document.querySelectorAll("button")].find(x=>x.getAttribute("aria-label")===${JSON.stringify(labels.tab)}) || [...document.querySelectorAll("button")].find(x=>(x.textContent||"").trim()===${JSON.stringify(labels.tab)});if(!b)return false;b.click();return true})()`)
  if (!clicked) throw new Error('Queue Relay sidebar button not found')
  await sleep(3500)
}
// Wait until session rows render (host list arrives after activation).
await evalJs(`(async()=>{for(let i=0;i<25;i++){if(document.querySelector("[data-session-state]"))return i;await new Promise(r=>setTimeout(r,400))}return -1})()`)

const measure = `(()=>{
  const status=document.querySelector("[data-sq-status]");
  if (!status) return JSON.stringify({error:"panel not mounted"});
  let root=status;
  while (root && root.parentElement && !/height:\\s*100%/.test(root.getAttribute("style")||"")) root=root.parentElement;
  const inRoot=[...root.querySelectorAll("button,select")];
  const findBtn=(labels)=>inRoot.find(b=>labels.includes((b.textContent||"").trim()));
  const refresh=findBtn(${JSON.stringify([labels.refresh])});
  const auto=findBtn(${JSON.stringify(labels.auto)});
  const clean=findBtn(${JSON.stringify([labels.clean])});
  const select=root.querySelector("select");
  const qRegion=root.querySelector("[data-queue-region]");
  const sRegion=root.querySelector("[data-sessions-region]");
  const lefts=(sel) => [...root.querySelectorAll(sel)].map(el=>Math.round(el.getBoundingClientRect().left));
  const sessionRows=[...root.querySelectorAll(".sq-row[data-sid]")];
  const relTimeRe=/(?:just now|\\d+\\s*(?:min|h|d) ago|\\d+\\s*(?:分钟前|小时前|天前))/i;
  const pendingRows=[...root.querySelectorAll("[data-qid]")].filter(row=>row.getAttribute("data-state")==="pending");
  const otherRows=[...root.querySelectorAll("[data-qid]")].filter(row=>row.getAttribute("data-state")!=="pending");
  const editBtnName=/^(编辑|Edit)$/;
  const hasEdit=(row)=>[...row.querySelectorAll("button")].some(b=>editBtnName.test((b.textContent||"").trim()));
  const bars=[...root.querySelectorAll("[data-state-bar]")].map(el=>getComputedStyle(el).backgroundColor);
  const place=(el)=>el?(()=>{const r=el.getBoundingClientRect();return {text:(el.textContent||"").trim(), left:Math.round(r.left), right:Math.round(r.right), top:Math.round(r.top), bottom:Math.round(r.bottom), inX:r.left>=-1&&r.right<=innerWidth+1, inView:r.left>=-1&&r.right<=innerWidth+1&&r.top>=-1&&r.bottom<=innerHeight+1}})():null;
  return JSON.stringify({
    vw:innerWidth, vh:innerHeight, dpr:devicePixelRatio,
    docOverflow:document.documentElement.scrollWidth-innerWidth,
    bodyOverflow:document.body.scrollWidth-innerWidth,
    rootOverflow:root.scrollWidth-root.clientWidth,
    rootW:root.clientWidth,
    text:root.innerText.slice(0,2000),
    refresh:place(refresh), auto:place(auto), clean:place(clean),
    select:select?place(select):null,
    selectCount:root.querySelectorAll("select").length,
    bg:getComputedStyle(document.body).backgroundColor,
    queueTop:qRegion?Math.round(qRegion.getBoundingClientRect().top):null,
    sessionsTop:sRegion?Math.round(sRegion.getBoundingClientRect().top):null,
    queueChipLefts:lefts("[data-qstate]"),
    sessionChipLefts:lefts("[data-session-state]"),
    barColors:bars,
    sessionRelativeTime:sessionRows.some(row=>relTimeRe.test(row.innerText||"")),
    pendingCount:pendingRows.length,
    pendingAllHaveEdit:pendingRows.every(hasEdit),
    otherHaveEdit:otherRows.some(hasEdit),
  });
})()`

const results = []
const viewports = [
  [1500, 900], [980, 760], [700, 620], [560, 520], [420, 420],
]
for (const theme of ['light', 'dark']) {
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
  for (const [w, h] of viewports) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1.75, mobile: false })
    await sleep(450)
    const raw = await evalJs(measure)
    const data = JSON.parse(raw)
    data.theme = theme
    results.push(data)
    if (shotPrefix && ((theme === 'light' && w === 1500) || (theme === 'dark' && w === 420))) {
      const shot = await send('Page.captureScreenshot', { format: 'png' })
      fs.writeFileSync(`${shotPrefix}-${theme}-${w}.png`, Buffer.from(shot.data, 'base64'))
    }
  }
}
const expectedText = lang === 'zh'
  ? { must: ['队列', '并发上限'], forbid: ['Refresh', 'Clean up', 'Start auto relay'] }
  : { must: ['Queue:', 'concurrency cap'], forbid: ['刷新', '清理', '开启自动接力'] }
const failures = []
for (const r of results) {
  const tag = `${r.theme}@${r.vw}x${r.vh}`
  if (r.error) { failures.push(`${tag}: ${r.error}`); continue }
  if (r.docOverflow > 0) failures.push(`${tag}: document horizontal overflow ${r.docOverflow}px`)
  if (r.bodyOverflow > 0) failures.push(`${tag}: body horizontal overflow ${r.bodyOverflow}px`)
  if (r.rootOverflow > 0) failures.push(`${tag}: panel horizontal overflow ${r.rootOverflow}px`)
  for (const [name, ok] of [['refresh', r.refresh], ['auto', r.auto], ['clean', r.clean], ['select', r.select]]) {
    if (!ok) failures.push(`${tag}: missing ${name} control`)
    else if (!ok.inX) failures.push(`${tag}: ${name} outside viewport horizontally (${ok.left}..${ok.right} of ${r.vw})`)
  }
  if (!r.selectCount) failures.push(`${tag}: no model/concurrency select found`)
  for (const s of expectedText.must) if (!r.text.includes(s)) failures.push(`${tag}: missing text ${s}`)
  for (const s of expectedText.forbid) if (r.text.includes(s)) failures.push(`${tag}: unexpected text ${s}`)
  if (!(typeof r.queueTop === 'number' && typeof r.sessionsTop === 'number' && r.queueTop < r.sessionsTop)) failures.push(`${tag}: queue region is not above session list`)
  for (const [name, xs] of [['queue', r.queueChipLefts], ['session', r.sessionChipLefts]]) {
    if (xs.length > 1 && Math.max(...xs) - Math.min(...xs) > 1) failures.push(`${tag}: ${name} status column is not fixed (${xs.join(',')})`)
  }
  if (r.barColors.some(c => !c || c === 'transparent' || c === 'rgba(0, 0, 0, 0)')) failures.push(`${tag}: status color block missing (${r.barColors.join('|')})`)
  if (r.sessionRelativeTime) failures.push(`${tag}: session rows still show relative time`)
  if (r.pendingCount > 0 && !r.pendingAllHaveEdit) failures.push(`${tag}: queued item missing edit button`)
  if (r.otherHaveEdit) failures.push(`${tag}: non-pending item exposes edit button`)
}
const summary = { lang, ok: failures.length === 0, failures, logs, results }
console.log(JSON.stringify(summary, null, 2))
ws.close(); chrome.kill(); await sleep(300)
process.exit(summary.ok && summary.logs.length === 0 ? 0 : 1)
