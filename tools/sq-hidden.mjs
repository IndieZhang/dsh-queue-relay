// 「已隐藏」浮窗的自适应探针（用户报：隐藏界面不跟 DSH 窗口大小/分辨率走）。
// 全程不发消息、不调模型：只把几个现有会话标成隐藏 → 打开浮窗 → 在多种视口尺寸下量 DOM。
//
// 量什么（都是硬数字，别猜）：
//   ① 顶栏那一行放得下吗？「已隐藏」按钮是否被挤出可视区（header scrollWidth-clientWidth、按钮 right vs innerWidth）
//   ② 浮窗是不是真的贴满面板（block rect vs 面板根 rect）
//   ③ 浮窗里的行有没有横向溢出；「显示」按钮还在不在卡片可视区内（rightGap）
//   ④ 每个尺寸都截图，能直接看
//
// 用法: node sq-hidden.mjs "<带 token 的 URL>"
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { BOOT, CLOSE, P, PS, SNAP } from './sq-panel.mjs'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PORT = 14887
const url = process.argv[2]
if (!url) { console.log('用法: node sq-hidden.mjs <带 token 的 URL>'); process.exit(2) }

// 宽 → 窄；故意含矮的一档看纵向。可用 SQ_SIZES='[[1500,900],[420,700]]' 覆盖，
// SQ_DSF=1.75 模拟副屏 175% 缩放（DPR 高时 CSS 视口变小，等价于更窄的窗口）。
const SIZES = process.env.SQ_SIZES ? JSON.parse(process.env.SQ_SIZES)
  : [[1500, 900], [1150, 800], [980, 760], [860, 700], [700, 900], [1500, 520]]
const DSF = Number(process.env.SQ_DSF ?? 1)

const profile = 'D:\\sq-test\\chrome-profile-hidden'
fs.rmSync(profile, { recursive: true, force: true })
fs.mkdirSync(profile, { recursive: true })
const chrome = spawn(CHROME, ['--headless=new', '--no-proxy-server', '--disable-gpu', '--hide-scrollbars',
  '--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`,
  `--remote-debugging-port=${PORT}`, '--window-size=1500,900', 'about:blank'], { stdio: 'ignore' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
process.on('exit', () => { try { chrome.kill('SIGKILL') } catch { /* 已经没了 */ } })

const page = await (async () => {
  for (let i = 0; i < 80; i++) {
    try {
      const l = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      const p = l.find((t) => t.type === 'page')
      if (p?.webSocketDebuggerUrl) return p
    } catch { /* 还没起 */ }
    await sleep(250)
  }
  throw new Error('CDP 没起来')
})()
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j) })
let mid = 0
const pend = new Map()
const send = (m, p = {}) => new Promise((res, rej) => {
  const id = ++mid
  pend.set(id, { res, rej })
  ws.send(JSON.stringify({ id, method: m, params: p }))
})
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data)
  if (m.id && pend.has(m.id)) {
    const q = pend.get(m.id)
    pend.delete(m.id)
    m.error ? q.rej(new Error(JSON.stringify(m.error))) : q.res(m.result)
  }
})
await send('Runtime.enable')
await send('Page.navigate', { url })
const ev = async (x) => {
  const r = await send('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true })
  return r.exceptionDetails ? 'THROWN: ' + (r.exceptionDetails.exception?.description ?? '').slice(0, 300) : (typeof r.result?.value === 'string' ? r.result.value : JSON.stringify(r.result?.value ?? null))
}
const R = (s) => { try { return JSON.parse(s) } catch { return null } }
const shot = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(path.resolve('shots', name), Buffer.from(r.data, 'base64'))
  console.log('shot ->', `shots/${name}`)
}
const setViewport = async (w, h) => {
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: DSF, mobile: false })
  await sleep(500)
}

await sleep(5000)
// 打开面板：窄窗下侧栏会收成图标，所以文本 / title / aria-label 三样一起找；
// 必须取「最贴近叶子」的那个匹配（用 textContent 精确相等），否则 pop() 会点到一个大祖先 div 上，什么也不会发生。
console.log('开面板:', await ev(`(()=>{const all=[...document.querySelectorAll('button,[role=button],a,div,span')];
  const exact=all.filter(e=>e.childElementCount<=2&&(e.textContent||'').trim()==='会话队列');
  const e=exact[exact.length-1]
    ||all.filter(x=>/会话队列/.test(x.title||'')||/会话队列/.test(x.getAttribute?.('aria-label')||'')).pop();
  if(!e)return 'NOT FOUND';e.click();
  return 'clicked <'+e.tagName+'> '+(e.title||e.getAttribute?.('aria-label')||e.textContent.trim()).slice(0,20)})()`))
console.log('  面板真开了吗:', await ev(`(()=>JSON.stringify({statusEl:!!document.querySelector('[data-sq-status]'),rows:document.querySelectorAll('[data-sid]').length}))()`))
await sleep(2500)
console.log('开测试面板:', await ev(BOOT('sqhidden')))
await sleep(3000)
// 后面要往真实会话里排测试条目撑高度；先关自动接力，保证不会真的把消息发出去。
await ev(PS('/api/queue-relay/auto', { on: false }))

// 造现场：把前 4 个会话标成手动隐藏（只写插件自己的 store，不动宿主数据）
const sids = R(await ev(SNAP('(j.sessions??[]).slice(0,4).map(s=>s.sessionId)'))) ?? []
console.log('要隐藏的会话:', sids.length, sids.map((s) => s.slice(-6)).join(','))
for (const s of sids) await ev(P('/api/queue-relay/ignore', { sessionId: s, on: true }))
await sleep(3000)
const hid = R(await ev(SNAP('(j.hidden??[]).length')))
console.log(`快照里 hidden = ${hid} 个（埋了 ${sids.length} 个）`)

// 顶栏按钮 / header 行的测量
const HEADER = `(()=>{const b=[...document.querySelectorAll('button')].filter(x=>/^已隐藏/.test((x.textContent||'').trim()))[0];
 if(!b)return JSON.stringify({found:0});
 const r=b.getBoundingClientRect(),par=b.parentElement;
 return JSON.stringify({found:1,label:b.textContent.trim(),
  btnX:Math.round(r.x),btnRight:Math.round(r.right),btnW:Math.round(r.width),btnH:Math.round(r.height),
  inView:r.right<=innerWidth+1&&r.x>=-1&&r.width>0&&r.height>0,
  headerScrollX:par.scrollWidth-par.clientWidth,headerClientW:Math.round(par.clientWidth),headerScrollW:par.scrollWidth,
  headerWrap:getComputedStyle(par).flexWrap})})()`

// 浮窗的测量：卡片是否贴满面板根、行是否横向溢出、「显示」按钮是否还在卡片里
const FLOAT = `(()=>{const b=document.querySelector('[data-hidden-open]');
 if(!b)return JSON.stringify({open:false});
 const root=b.offsetParent,card=b.firstElementChild;
 const R=(e)=>{const r=e.getBoundingClientRect();return {x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}};
 const cr=card.getBoundingClientRect();
 const rows=[...document.querySelectorAll('[data-hidden]')].map((rw)=>{
   const btn=[...rw.querySelectorAll('button')].find(x=>x.textContent.trim()==='显示');
   const sel=rw.querySelector('select');
   let show=null;
   if(btn){const r=btn.getBoundingClientRect();show={w:Math.round(r.width),rightGap:Math.round(cr.right-r.right),inside:r.right<=cr.right+1&&r.left>=cr.left-1}}
   return {rowOverflowX:rw.scrollWidth-rw.clientWidth,rowW:Math.round(rw.getBoundingClientRect().width),
     selW:sel?Math.round(sel.getBoundingClientRect().width):null,show};
 });
 const list=b.querySelector('[data-hidden]')?.parentElement;
 // 第一段与第二段之间有多大空白（宽屏时行内容被 flex 拉到两端 = 用户说的「没跟着窗口走」）
 const segs=[...document.querySelectorAll('[data-hidden]')].slice(0,1).map((rw)=>[...rw.children].map((c)=>{
   const r=c.getBoundingClientRect();
   return {tag:c.tagName,x:Math.round(r.x),right:Math.round(r.right),w:Math.round(r.width),
     textW:c.scrollWidth,dead:Math.round(c.scrollWidth?r.width-c.scrollWidth:0),txt:(c.textContent||'').trim().slice(0,12)};
 }));
 const gap01=(segs[0]&&segs[0].length>1)?Math.round(segs[0][1].x-segs[0][0].right):null;
 const cardRightGap=(segs[0]&&segs[0].length)?Math.round(cr.right-segs[0][segs[0].length-1].right):null;
 return JSON.stringify({open:true,vw:innerWidth,vh:innerHeight,
  block:R(b),root:R(root),card:R(card),
  blockFlushWithRoot:(()=>{const r=b.getBoundingClientRect(),o=root.getBoundingClientRect();
    return {dx:Math.round(r.x-o.x),dy:Math.round(r.y-o.y),dw:Math.round(r.width-o.width),dh:Math.round(r.height-o.height)}})(),
  blockOverflowX:b.scrollWidth-b.clientWidth,cardOverflowX:card.scrollWidth-card.clientWidth,
  listClientW:list?Math.round(list.clientWidth):null,listScrollW:list?list.scrollWidth:null,
  listVisibleRows:list?Math.round(list.clientHeight):null,cardRight:Math.round(cr.right),
  cardBeyondViewport:Math.round(cr.right-innerWidth),segs,gap01,cardRightGap,rows});})()`

// 主面板（不开浮窗时）：窄窗口下行会不会撑破面板/窗口，「隐藏」按钮还点得到吗
const MAIN = `(()=>{const st=document.querySelector('[data-sq-status]');if(!st)return JSON.stringify({noPanel:1});
 const root=st.closest('div[style*="position: relative"]')||st.parentElement.parentElement;
 const rows=[...document.querySelectorAll('[data-sid]')];
 const box=rows.length?rows[0].parentElement:null;
 const cr=root.getBoundingClientRect();
 const rowsOf=(r)=>{const x=r.getBoundingClientRect();return {x:Math.round(x.x),right:Math.round(x.right),w:Math.round(x.width)}};
 const btns=rows.slice(0,3).map((rw)=>{const b=[...rw.querySelectorAll('button')].find(x=>x.textContent.trim()==='隐藏');
   if(!b)return null;const r=b.getBoundingClientRect();return {x:Math.round(r.x),right:Math.round(r.right),inView:r.right<=innerWidth+1&&r.width>0}});
 const lastRow=rows[rows.length-1];
 return JSON.stringify({vw:innerWidth,root:rowsOf(root),rootScrollX:root.scrollWidth-root.clientWidth,
   rowBox:box?{...rowsOf(box),scrollX:box.scrollWidth-box.clientWidth,sw:box.scrollWidth,cw:box.clientWidth}:{},
   rowOverflowX:rows.map((rw)=>rw.scrollWidth-rw.clientWidth).filter((v)=>v>0).slice(0,5),
   hideBtns:btns,rowRightMax:lastRow?Math.round(lastRow.getBoundingClientRect().right):null})})()
`

const opens = []
for (const [w, h] of SIZES) {
  await setViewport(w, h)
  const hd = R(await ev(HEADER))
  // 先把浮窗关掉（点遮罩自身即关；别按文字找「关闭」——顶栏还有个「关闭自动接力」会被误点）
  await ev(`(()=>{const b=document.querySelector('[data-hidden-open]');if(b)b.click();return b?1:0})()`)
  await sleep(600)
  const mn = R(await ev(MAIN))
  console.log('  主面板:', JSON.stringify(mn))
  // 先确保浮窗是开着的（按钮被挤出可视区时也要点开，直接调 click）
  const opened = R(await ev(`(()=>{if(document.querySelector('[data-hidden-open]'))return JSON.stringify({already:1});
    const b=[...document.querySelectorAll('button')].filter(x=>/^已隐藏/.test((x.textContent||'').trim()))[0];
    if(!b)return JSON.stringify({noBtn:1});b.click();return JSON.stringify({clicked:1})})()`))
  await sleep(900)
  const fl = R(await ev(FLOAT))
  console.log(`\n=== 视口 ${w}x${h} @dsf ${DSF}（css ${await ev('innerWidth')}x${await ev('innerHeight')}）===`)
  console.log('  顶栏:', JSON.stringify(hd))
  console.log('  浮窗:', JSON.stringify({ open: fl?.open, blockFlushWithRoot: fl?.blockFlushWithRoot, blockOverflowX: fl?.blockOverflowX, cardOverflowX: fl?.cardOverflowX, card: fl?.card, root: fl?.root }))
  console.log('  行:', JSON.stringify(fl?.rows))
  console.log('  分段:', JSON.stringify(fl?.segs), '段间空白:', fl?.gap01, '尾段离卡片右边:', fl?.cardRightGap, '卡片超出视口:', fl?.cardBeyondViewport)
  await shot(`10-hidden-${w}x${h}.png`)
  opens.push({ w, h, hd, fl, mn })
  // 同类问题顺带量一下：点会话行开的「上一次问答」浮层，窄窗口下会不会也撑破窗口
  await ev(`(()=>{const b=document.querySelector('[data-hidden-open]');if(b)b.click();return 1})()`)
  await sleep(500)
  await ev(`(()=>{const r=document.querySelector('[data-sid]');if(r)r.click();return 1})()`)
  await sleep(2600)
  const pk = R(await ev(`(()=>{const b=document.querySelector('[data-peek-open]');if(!b)return JSON.stringify({open:false});
    const c=b.firstElementChild,cr=c.getBoundingClientRect(),root=b.offsetParent.getBoundingClientRect();
    return JSON.stringify({open:true,vw:innerWidth,card:{x:Math.round(cr.x),w:Math.round(cr.width),right:Math.round(cr.right)},
      beyondViewport:Math.round(cr.right-innerWidth),flushWithRoot:{dw:Math.round(cr.width-(root.width-24)),dh:Math.round(cr.height-(root.height-24))}})})()`))
  console.log('  问答浮层:', JSON.stringify(pk))
  await shot(`11-peek-${w}x${h}.png`)
  await ev(`(()=>{const b=document.querySelector('[data-peek-open]');if(b)b.click();return 1})()`)
  await sleep(400)
}

// 结论汇总（不当场断言，先把数字摊开）
console.log('\n== 汇总 ==')
for (const o of opens) {
  const bad = []
  if (o.hd?.found && !o.hd.inView) bad.push(`顶栏「${o.hd.label}」跑出可视区 (right=${o.hd.btnRight} > vw=${o.w})`)
  if (o.hd?.headerScrollX > 0) bad.push(`顶栏横向溢出 ${o.hd.headerScrollX}px`)
  if (o.fl?.blockFlushWithRoot && (Math.abs(o.fl.blockFlushWithRoot.dw) > 1 || Math.abs(o.fl.blockFlushWithRoot.dh) > 1)) bad.push(`浮窗没贴满面板 Δw=${o.fl.blockFlushWithRoot.dw} Δh=${o.fl.blockFlushWithRoot.dh}`)
  if (o.fl?.blockOverflowX > 0) bad.push(`浮窗横向溢出 ${o.fl.blockOverflowX}px`)
  if (o.fl?.cardOverflowX > 0) bad.push(`卡片横向溢出 ${o.fl.cardOverflowX}px`)
  const out = (o.fl?.rows ?? []).filter((r) => r.show && !r.show.inside)
  if (out.length) bad.push(`${out.length} 行的「显示」按钮跑到卡片外（rightGap 最小 ${Math.min(...out.map((r) => r.show.rightGap))}）`)
  const ov = (o.fl?.rows ?? []).filter((r) => r.rowOverflowX > 0)
  if (ov.length) bad.push(`${ov.length} 行横向溢出（最大 ${Math.max(...ov.map((r) => r.rowOverflowX))}px）`)
  if (o.fl?.cardBeyondViewport > 1) bad.push(`卡片超出视口 ${o.fl.cardBeyondViewport}px`)
  const dead = Math.max(0, ...(o.fl?.segs?.[0] ?? []).map((s) => s.dead))
  if (dead > 200) bad.push(`某段里有 ${dead}px 是空白（宽屏内容散开、看着没跟着窗口走）`)
  console.log(`${o.w}x${o.h}: ${bad.length ? bad.join(' ; ') : '没问题'}`)
}

// 收尾：把隐藏的会话放回去，删掉这格测试面板
// 顺带验一下队列区的高度上限是不是跟着面板走（maxHeight 用 % 而不是 vh：面板高 ≠ 窗口高）
for (const [w, h] of [[1500, 900], [1500, 420]]) {
  await setViewport(w, h)
  const ids = []
  if (sids[0]) {
    for (let i = 0; i < 14; i++) {
      const r = R(await ev(P('/api/queue-relay/enqueue', { sessionId: sids[0], text: `SQTEST 撑队列 ${i + 1}` })))
      if (r?.item?.id) ids.push(r.item.id)
    }
  } else {
    console.log('没有真实会话可用于撑队列，跳过高度测量')
  }
  await sleep(1200)
  const q = R(await ev(`(()=>{const s=document.querySelector('[data-sq-status]');const root=s.closest('div[style*="position: relative"]');
    const q=[...root.children].find(x=>{const st=x.getAttribute('style')||'';return st.includes('margin-top')&&st.includes('max-height')});
    if(!q)return JSON.stringify({found:0});
    const r=q.getBoundingClientRect();
    return JSON.stringify({found:1,vw:innerWidth,vh:innerHeight,rootH:Math.round(root.getBoundingClientRect().height),
      queueH:Math.round(r.height),maxH:getComputedStyle(q).maxHeight,ratio:Math.round(r.height/root.getBoundingClientRect().height*100)})})()`))
  console.log(`队列区 @${w}x${h}:`, JSON.stringify(q))
  for (const id of ids) await ev(P('/api/queue-relay/remove', { id }))
}
await sleep(800)
for (const s of sids) await ev(P('/api/queue-relay/ignore', { sessionId: s, on: false }))
await sleep(1500)
console.log('\n恢复后 hidden =', await ev(SNAP('(j.hidden??[]).length')))
console.log('收测试面板:', await ev(CLOSE))
ws.close()
chrome.kill()
await sleep(400)
