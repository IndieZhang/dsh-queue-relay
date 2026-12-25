// Two-session auto-relay E2E against an isolated lab (headless Chrome + CDP).
// Usage: node qr-e2e.mjs <lab URL with token> <source sessionId>
// Env: SQ_CHROME_PROFILE (temp profile dir), SQ_CHROME_LANG, SQ_E2E_TIMEOUT (ms), SQ_E2E_PORT.
// The lab must use its own DSH_HOME/DSH_QR_DATA and a local model provider; never run this
// against the user's real profile sessions.
import { spawn } from 'node:child_process'
import fs from 'node:fs'

const CHROME = process.env.SQ_CHROME_EXE || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PORT = Number(process.env.SQ_E2E_PORT || 14879)
const profile = process.env.SQ_CHROME_PROFILE || 'D:\\sq-test\\chrome-profile-e2e'
const url = process.argv[2]
const source = process.argv[3]
const timeoutMs = Number(process.env.SQ_E2E_TIMEOUT || 180000)
if (!url || !source) {
  console.log('usage: node qr-e2e.mjs <lab URL with token> <source sessionId>')
  process.exit(2)
}

fs.rmSync(profile, { recursive: true, force: true })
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
const send = (method, params = {}) => new Promise((res, rej) => {
  const id = ++mid
  pend.set(id, { res, rej })
  ws.send(JSON.stringify({ id, method, params }))
})
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pend.has(m.id)) {
    const p = pend.get(m.id); pend.delete(m.id)
    m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result)
  }
})
await send('Runtime.enable'); await send('Page.enable')
await send('Page.navigate', { url })
await sleep(5000)

const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error('page eval failed: ' + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? ''))
  return r.result?.value
}

// Dismiss onboarding overlays if present (Preview Notice / Get started).
await evalJs(`(async()=>{
  const clickText=(t)=>{const els=[...document.querySelectorAll("*")].filter(e=>e.childElementCount<=2&&e.textContent&&e.textContent.trim()===t);const el=els[els.length-1];if(el){el.click();return true}return false};
  clickText("Continue"); await new Promise(r=>setTimeout(r,500));
  for (const b of [...document.querySelectorAll("button")]) {
    const a=(b.getAttribute("aria-label")||"").toLowerCase();
    if (a==="close" || a==="关闭") { const dlg=b.closest('[role="dialog"]'); if (dlg) b.click() }
  }
  await new Promise(r=>setTimeout(r,300));
})()`)

const browserFn = `(async () => {
  const post = async (path, body) => {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
    let d = null; try { d = await r.json(); } catch {}
    return { ok: r.ok, status: r.status, data: d, error: d && d.error };
  };
  const get = async (path) => {
    const r = await fetch(path); let d = null; try { d = await r.json(); } catch {}
    return { ok: r.ok, status: r.status, data: d };
  };
  const sleep = (ms) => new Promise((s) => setTimeout(s, ms));
  const SOURCE = ${JSON.stringify(source)};
  const out = { source: SOURCE, steps: [], timeline: [], errors: [], peeks: {} };
  const panelId = "e2e-" + Date.now();
  const o = await post("/api/queue-relay/open", { panelId });
  if (!o.ok) { out.errors.push("open: " + JSON.stringify(o)); return out; }
  const token = o.data.token;
  const guard = () => ({ panelId, token });
  const kt = setInterval(() => { void post("/api/queue-relay/keepalive", guard()); }, 4000);
  try {
    const n = await post("/api/queue-relay/new", { sessionId: SOURCE, ...guard() });
    if (!n.ok || !n.data || !n.data.sessionId) { out.errors.push("new: " + JSON.stringify(n)); return out; }
    const s2 = n.data.sessionId;
    out.sessions = { s1: SOURCE, s2 };
    const p1 = "Reply with exactly OK1 and nothing else.";
    const p2 = "Reply with exactly OK2 and nothing else.";
    const e1 = await post("/api/queue-relay/enqueue", { sessionId: SOURCE, text: p1, ...guard() });
    const e2 = await post("/api/queue-relay/enqueue", { sessionId: s2, text: p2, ...guard() });
    if (!e1.ok || !e2.ok) { out.errors.push("enqueue: " + JSON.stringify([e1, e2])); return out; }
    const ids = [e1.data.item.id, e2.data.item.id];
    out.items = ids;
    await post("/api/queue-relay/auto", { on: true, ...guard() });
    const t0 = Date.now();
    let prev = "";
    for (;;) {
      const q = await post("/api/queue-relay/queue", guard());
      const items = (q.data && q.data.items) || [];
      const running = (q.data && q.data.running) || [];
      const mine = items.filter((it) => ids.includes(it.id));
      const state = mine.map((it) => it.state).join(",");
      const sig = state + "|run=" + running.length;
      if (sig !== prev) {
        prev = sig;
        out.timeline.push({
          ms: Date.now() - t0,
          items: mine.map((it) => ({
            session: it.sessionId === SOURCE ? "s1" : (it.sessionId === s2 ? "s2" : it.sessionId),
            state: it.state,
            sentAt: it.sentAt || null,
            sentDelayMs: it.sentAt ? (it.sentAt - t0) : null,
          })),
          running: running.length,
        });
      }
      if (mine.length === 2 && mine.every((it) => it.state === "done" || it.state === "failed")) break;
      if (Date.now() - t0 > ${timeoutMs}) { out.errors.push("timeout after ${timeoutMs} ms"); break; }
      await sleep(700);
    }
    const peek = async (sid) => {
      const r = await post("/api/queue-relay/peek", { sessionId: sid, ...guard() });
      return r.data;
    };
    const pk1 = await peek(SOURCE);
    const pk2 = await peek(s2);
    const slim = (p) => (p && p.ok) ? {
      question: p.question && p.question.text,
      answer: p.answer && (p.answer.tail || p.answer.text),
      end: p.end && p.end.reasonCn,
      steps: p.steps,
    } : p;
    out.peeks = { s1: slim(pk1), s2: slim(pk2) };
    out.ok = !out.errors.length && out.peeks.s1 && out.peeks.s2
      && /OK1/.test(String(out.peeks.s1.answer)) && /OK2/.test(String(out.peeks.s2.answer));
    await post("/api/queue-relay/auto", { on: false, ...guard() });
    await post("/api/queue-relay/close", guard());
    return out;
  } finally {
    clearInterval(kt);
    try { await post("/api/queue-relay/auto", { on: false, ...guard() }); } catch {}
  }
})()`

const result = await evalJs(browserFn)
console.log(JSON.stringify(result, null, 2))
ws.close()
chrome.kill()
await sleep(400)
process.exit(result && result.ok ? 0 : 1)
