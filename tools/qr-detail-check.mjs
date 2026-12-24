// Verify the installed plugin detail page (description, single preview image, no fallback/diagnostics)
// Usage: node qr-detail-check.mjs <lab URL with token> [en|zh]
// Env: SQ_CHROME_PROFILE, SQ_CHROME_LANG, SQ_UI_SHOT_PREFIX, SQ_UI_PORT (default 14881).
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const CHROME = process.env.SQ_CHROME_EXE || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PORT = Number(process.env.SQ_UI_PORT || 14881)
const url = process.argv[2]
const lang = process.argv[3] || 'en'
const profile = process.env.SQ_CHROME_PROFILE || `D:\\sq-test\\chrome-profile-detail-${lang}`
const shotPrefix = process.env.SQ_UI_SHOT_PREFIX || ''
if (!url) { console.log('usage: node qr-detail-check.mjs <lab URL with token> [en|zh]'); process.exit(2) }

// Works in both layouts: workspace (../queue/package) and a repo whose root is the package.
const pkgRoot = fs.existsSync(path.resolve(import.meta.dirname, '..', 'queue', 'package.json'))
  ? path.resolve(import.meta.dirname, '..', 'queue')
  : path.resolve(import.meta.dirname, '..')
const locale = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'locale', `${lang}.json`), 'utf8')).meta
const detailPath = path.join(pkgRoot, locale.detail)
const detailAlt = (fs.readFileSync(detailPath, 'utf8').match(/!\[([^\]]*)\]/) ?? [])[1] || ''
const expected = { title: locale.title, desc: locale.description, alt: detailAlt, image: 'preview.svg' }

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

// Plugins -> installed card -> detail page.
const nav = await evalJs(`(async()=>{
  const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
  const p=[...document.querySelectorAll("button")].find(b=>b.getAttribute("aria-label")==="Plugins"||(b.textContent||"").trim()==="Plugins"||b.getAttribute("aria-label")==="插件"||(b.textContent||"").trim()==="插件");
  if(!p) return "no-plugins-button";
  p.click(); await sleep(2200);
  const li=document.querySelector('li[data-plugin-package="dsh-queue-relay"]') || [...document.querySelectorAll('li')].find(x=>/dsh-queue-relay/.test(x.innerText||""));
  const b=li && li.querySelector('button');
  if(!b) return "no-plugin-card-button";
  b.click(); await sleep(2500);
  return "opened";
})()`)
if (nav !== 'opened') throw new Error('navigation failed: ' + nav)

const inspect = `(()=>{
  const img=[...document.querySelectorAll("img")].find(i=>/detail-file|preview\\.svg/.test(i.src||"")) || null;
  const body=document.body.innerText;
  let panel=document.querySelector('[class*="_mainPanel"]') || document.querySelector('main') || document.body;
  return JSON.stringify({
    body: body,
    img: img ? {alt:img.alt, src:img.src.slice(0,120), complete:img.complete, nw:img.naturalWidth, nh:img.naturalHeight, w:Math.round(img.getBoundingClientRect().width), h:Math.round(img.getBoundingClientRect().height)} : null,
    docOverflow: document.documentElement.scrollWidth-innerWidth,
    bodyOverflow: document.body.scrollWidth-innerWidth,
    panelOverflow: panel.scrollWidth-panel.clientWidth,
    vw: innerWidth, vh: innerHeight, bg: getComputedStyle(document.body).backgroundColor,
  });
})()`

const checks = []
const results = []
for (const [theme, w, h] of [['light', 1500, 900], ['dark', 1500, 900], ['light', 390, 844], ['dark', 390, 844]]) {
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1.75, mobile: false })
  await sleep(500)
  const data = JSON.parse(await evalJs(inspect))
  data.theme = theme
  results.push(data)
  const tag = `${theme}@${w}x${h}`
  const body = data.body
  const problems = []
  if (!body.includes(expected.title)) problems.push('title missing')
  if (!body.includes(expected.desc.slice(0, 60))) problems.push('localized description missing')
  if (!data.img) problems.push('preview image missing')
  else {
    if (data.img.alt !== expected.alt) problems.push('preview alt mismatch')
    if (data.img.nw !== 640 || data.img.nh !== 300) problems.push(`preview natural size ${data.img.nw}x${data.img.nh}`)
    if (!data.img.complete) problems.push('preview image not loaded')
    if (data.img.w < 200 || data.img.h < 80) problems.push(`preview rendered too small ${data.img.w}x${data.img.h}`)
  }
  if (/meta\\.detail|DETAIL\\.md.*(missing|not found)|preview\\.svg.*(missing|not found)/i.test(body)) problems.push('metadata diagnostic in page text')
  if (/^#{1,3} .*Queue Relay/m.test(body)) problems.push('README fallback rendered instead of detail doc')
  if (data.docOverflow > 0) problems.push(`document horizontal overflow ${data.docOverflow}px`)
  if (data.bodyOverflow > 0) problems.push(`body horizontal overflow ${data.bodyOverflow}px`)
  if (data.panelOverflow > 0) problems.push(`panel horizontal overflow ${data.panelOverflow}px`)
  checks.push({ tag, problems })
  if (shotPrefix && ((theme === 'light' && w === 1500) || (theme === 'dark' && w === 390))) {
    const shot = await send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(`${shotPrefix}-${theme}-${w}.png`, Buffer.from(shot.data, 'base64'))
  }
}
const failures = checks.flatMap((c) => c.problems.map((p) => `${c.tag}: ${p}`))
const summary = { lang, expected: { title: expected.title, descPrefix: expected.desc.slice(0, 60), alt: expected.alt, image: expected.image }, ok: failures.length === 0 && logs.length === 0, failures, logs, checks, results: results.map(({ body, ...r }) => r) }
console.log(JSON.stringify(summary, null, 2))
ws.close(); chrome.kill(); await sleep(300)
process.exit(summary.ok ? 0 : 1)
