// 面板令牌协议（2026-12-19 整体审查 A1/A2 之后加的）：测试脚本怎么敲受保护的路由。
//
// 宿主现在的规矩：
//   · /open 必须带 panelId，回一个只活在宿主内存里的 token；面板计数 >0 才激活引擎。
//   · 所有会改状态的路由（enqueue/update/remove/auto/concurrency/ignore/send/draft/peek/model/new）
//     必须带 panelId + token，缺或错一律 403 —— 没有开着的面板就不许改队列。
//   · /keepalive 带 panelId + token；被看门狗（25s）判掉后能自己记回来（revive）。
//   · /queue、/models、/ping 在面板激活时也要令牌；无凭证的 /queue 只回脱敏状态，
//     关闭状态下 /models 仍是 409（先判激活，不碰宿主模型服务）。
//
// 测试脚本一律开「自己的测试面板」（跟页面上那个真面板各算一格），这样不依赖 UI 有没有点开，
// 也把「激活 → 用 → 关掉停摆」这条真实路径跑一遍。
//
// 用法（脚本里已有 ev / send / sleep）：
//   import { BOOT, CLOSE, BEAT, P, PS, RAW, SNAP } from './sq-panel.mjs'
//   await ev(BOOT('sqrun'))                          // 激活 + 领令牌 + 起 8s 心跳
//   await ev(P('/api/queue-relay/new', {}))             // 返回宿主 JSON 原文（老脚本照旧能用）
//   await ev(PS('/api/queue-relay/auto', { on: true })) // 返回 {status, j}，要断言状态码时用这个
//   await ev(CLOSE)                                  // 注销这一格面板（没别的面板时宿主立刻停摆）

/** 带令牌的 POST：返回宿主 JSON 原文（老脚本的 JSON.parse(ev(post(...))) 照旧能用）。 */
export const P = (path, body = {}) =>
  `(async()=>{const t=window.__SQTOOL||{panelId:'',token:''};` +
  `const r=await fetch(${JSON.stringify(path)},{method:'POST',headers:{'content-type':'application/json'},` +
  `body:JSON.stringify(Object.assign(${JSON.stringify(body)},{panelId:t.panelId,token:t.token}))});` +
  `let j=null;try{j=await r.json()}catch{}` +
  `return JSON.stringify(j)})()`

/** 带令牌的 POST：连 HTTP 状态一起回，断言 400/403/409/500 时用这个。 */
export const PS = (path, body = {}) =>
  `(async()=>{const t=window.__SQTOOL||{panelId:'',token:''};` +
  `const r=await fetch(${JSON.stringify(path)},{method:'POST',headers:{'content-type':'application/json'},` +
  `body:JSON.stringify(Object.assign(${JSON.stringify(body)},{panelId:t.panelId,token:t.token}))});` +
  `let j=null;try{j=await r.json()}catch{}` +
  `return JSON.stringify({status:r.status,j})})()`

/** 故意不带令牌的 POST：证明防护真的在挡。 */
export const RAW = (path, body = {}) =>
  `(async()=>{const r=await fetch(${JSON.stringify(path)},` +
  `{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(${JSON.stringify(body)})});` +
  `let j=null;try{j=await r.json()}catch{}` +
  `return JSON.stringify({status:r.status,j})})()`

/** 带一个不相干 panelId/token 的 POST：证明「有 panelId 但没登记 / 令牌不符」也挡。 */
export const FAKE = (path, body = {}, panelId = 'no-such-panel', token = 'wrong-token') =>
  `(async()=>{const r=await fetch(${JSON.stringify(path)},` +
  `{method:'POST',headers:{'content-type':'application/json'},` +
  `body:JSON.stringify(Object.assign(${JSON.stringify(body)},{panelId:${JSON.stringify(panelId)},token:${JSON.stringify(token)}}))});` +
  `let j=null;try{j=await r.json()}catch{}` +
  `return JSON.stringify({status:r.status,j})})()`

/** 开一格测试面板：领令牌 + 每 8s 心跳（脚本跑几分钟不会被 25s 看门狗判掉）。 */
export const BOOT = (name = 'sqtool') =>
  `(async()=>{const pid=${JSON.stringify(name)}+'-'+Date.now().toString(36);` +
  `window.__SQTOOL={panelId:pid,token:''};` +
  `const r=await fetch('/api/queue-relay/open',{method:'POST',headers:{'content-type':'application/json'},` +
  `body:JSON.stringify({panelId:pid})});let j=null;try{j=await r.json()}catch{}` +
  `window.__SQTOOL.token=(j&&j.token)||'';` +
  `window.__SQTOOL.iv=setInterval(()=>{const t=window.__SQTOOL;if(!t)return;` +
  `fetch('/api/queue-relay/keepalive',{method:'POST',headers:{'content-type':'application/json'},` +
  `body:JSON.stringify({panelId:t.panelId,token:t.token})}).catch(()=>{})},8000);` +
  `return JSON.stringify({status:r.status,active:j&&j.active,panels:j&&j.panels,reopened:j&&j.reopened,haveToken:!!(j&&j.token)})})()`

/** 关掉这格测试面板并停掉心跳。 */
export const CLOSE =
  `(async()=>{const t=window.__SQTOOL||{};if(t.iv)clearInterval(t.iv);` +
  `const r=await fetch('/api/queue-relay/close',{method:'POST',headers:{'content-type':'application/json'},` +
  `body:JSON.stringify({panelId:t.panelId||'',token:t.token||''})});let j=null;try{j=await r.json()}catch{}` +
  `window.__SQTOOL=null;return JSON.stringify({status:r.status,active:j&&j.active,panels:j&&j.panels})})()`

/** 手动补一次心跳（测 revive / 立刻激活时用）。 */
export const BEAT =
  `(async()=>{const t=window.__SQTOOL||{panelId:'',token:''};` +
  `const r=await fetch('/api/queue-relay/keepalive',{method:'POST',headers:{'content-type':'application/json'},` +
  `body:JSON.stringify({panelId:t.panelId,token:t.token})});let j=null;try{j=await r.json()}catch{}` +
  `return JSON.stringify({status:r.status,j})})()`

/** 用任意 panelId/token 心跳（测 403 / revive 时用）。 */
export const BEAT_WITH = (panelId, token) =>
  `(async()=>{const r=await fetch('/api/queue-relay/keepalive',{method:'POST',headers:{'content-type':'application/json'},` +
  `body:JSON.stringify({panelId:${JSON.stringify(panelId)},token:${JSON.stringify(token)}})});` +
  `let j=null;try{j=await r.json()}catch{}` +
  `return JSON.stringify({status:r.status,j})})()`

/** 关掉指定 panelId 那一格（测试里把被 revive 回来的面板清干净时用）。 */
export const CLOSE_WITH = (panelId, token) =>
  `(async()=>{const r=await fetch('/api/queue-relay/close',{method:'POST',headers:{'content-type':'application/json'},` +
  `body:JSON.stringify({panelId:${JSON.stringify(panelId)},token:${JSON.stringify(token)}})});` +
  `let j=null;try{j=await r.json()}catch{}` +
  `return JSON.stringify({status:r.status,active:j&&j.active,panels:j&&j.panels})})()`

/** 快照：有测试面板令牌就带令牌拿完整数据，没有就退回无凭证脱敏快照。 */
export const SNAP = (pick = 'j') =>
  `(async()=>{const t=window.__SQTOOL||{};const body=(t.panelId&&t.token)?{panelId:t.panelId,token:t.token}:null;` +
  `const r=await fetch('/api/queue-relay/queue',body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{});` +
  `const j=await r.json();return JSON.stringify(${pick})})()`

/** 故意不带令牌的只读快照：用来验证激活状态下只回脱敏状态。 */
export const SNAP_ANON = (pick = 'j') =>
  `fetch('/api/queue-relay/queue').then(r=>r.json()).then(j=>JSON.stringify(${pick}))`
