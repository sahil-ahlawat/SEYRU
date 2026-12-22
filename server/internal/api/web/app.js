'use strict'
const $=id=>document.getElementById(id)
const enc=new TextEncoder()
const hex=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('')
const bytes=str=>Uint8Array.from(atob(str),c=>c.charCodeAt(0))
const base64=b=>btoa(String.fromCharCode(...new Uint8Array(b)))
const incoming=location.hash.slice(1)
history.replaceState(null,'','/')
let active,install
function show(title,detail){
  $('title').textContent=title
  $('detail').textContent=detail
  $('sheet').showModal()
}
$('ok').onclick=()=>$('sheet').close()
$('privacy').onclick=()=>show('What the browser can see','Only link a screen you control. Your phone shares recent text previews for one verified Standard chat. Anyone who can see the browser can read or copy them. The relay sees IP addresses and traffic timing. No call, media, or face data is shared. Unlink before leaving.')
window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();install=e})
$('install').onclick=async()=>{
  if(install){await install.prompt();install=null;return}
  show('Install Seyru','On iPhone, open in Safari and choose Share → Add to Home Screen. On Android or desktop, use the browser menu and choose Install app or Add to Home screen. Install before linking.')
}
if(matchMedia('(display-mode: standalone)').matches||navigator.standalone)$('install').hidden=true
if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js').catch(()=>{$('status').textContent='Offline setup unavailable.'})
function qr(value){
  const q=new window.QRCode(0,0)
  q.addData(value)
  q.make()
  const n=q.getModuleCount(),canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d')
  canvas.width=canvas.height=(n+8)*6
  ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height)
  ctx.fillStyle='#071719'
  for(let i=0;i<n;i++)for(let j=0;j<n;j++)if(q.isDark(i,j))ctx.fillRect((j+4)*6,(i+4)*6,6,6)
}
function end(s,message){
  if(!s||s!==active)return
  active=null
  clearInterval(s.beat)
  clearTimeout(s.expiry)
  s.ws?.close()
  $('body').value=$('code').textContent=''
  $('messages').replaceChildren()
  document.querySelector('canvas').width=1
  $('room').hidden=$('scan').hidden=$('join').hidden=$('verify').hidden=true
  $('home').hidden=$('start').hidden=$('intro').hidden=document.querySelector('.art').hidden=false
  $('status').textContent=message
  $('note').textContent='Review and send drafts on your phone.'
}
$('join').onclick=$('leave').onclick=()=>end(active,'Browser disconnected.')
window.addEventListener('pagehide',()=>end(active,'Browser disconnected.'))
window.addEventListener('offline',()=>end(active,'Offline. Reconnect to link your phone.'))
document.addEventListener('visibilitychange',()=>{
  document.body.classList.toggle('away',document.hidden)
  if(document.hidden&&active?.approved)end(active,'Link closed when you left this screen.')
})
async function derive(s,raw){
  if(s.key||raw.length!==65)throw Error()
  const pub=await crypto.subtle.importKey('raw',raw,{name:'ECDH',namedCurve:'P-256'},false,[])
  const shared=await crypto.subtle.deriveBits({name:'ECDH',public:pub},s.privateKey,256)
  const material=await crypto.subtle.importKey('raw',shared,'HKDF',false,['deriveBits'])
  const result=new Uint8Array(await crypto.subtle.deriveBits({name:'HKDF',hash:'SHA-256',salt:enc.encode(s.id),info:enc.encode('seyru-companion-v1')},material,544))
  s.key=await crypto.subtle.importKey('raw',result.slice(0,32),'AES-GCM',false,['decrypt'])
  s.tx=await crypto.subtle.importKey('raw',result.slice(32,64),'AES-GCM',false,['encrypt'])
  if(s!==active)return
  $('code').textContent=hex(result.slice(64)).toUpperCase()
  $('scan').hidden=true
  $('verify').hidden=false
  $('status').textContent=''
}
async function handle(s,line){
  if(s!==active)return
  if(line==='waiting'){
    qr('https://seyru.varjiis.com/#'+s.id+'.'+s.publicKey)
    $('scan').hidden=false
    $('status').textContent='Code expires in 90 seconds.'
    return
  }
  if(line.startsWith('key.'))return derive(s,bytes(line.slice(4)))
  const packet=bytes(line)
  const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:packet.slice(0,12)},s.key,packet.slice(12))
  if(s!==active)return
  const m=JSON.parse(new TextDecoder().decode(plain))
  if(m.seq!==++s.rx)throw Error()
  if(m.type==='draftAck'){$('note').textContent='Draft on phone. Review it there and tap Send.';return}
  if(m.type!=='view'||!Array.isArray(m.rows)||document.hidden)throw Error()
  if(!s.approved){
    clearTimeout(s.expiry)
    s.approved=true
    $('home').hidden=true
    $('room').hidden=$('composer').hidden=false
    $('state').textContent='Phone linked · Standard'
  }
  const log=$('messages')
  log.replaceChildren()
  for(const row of m.rows){
    const el=document.createElement('article')
    el.textContent=row.text
    if(row.out)el.className='mine'
    log.append(el)
  }
  if(!m.rows.length)log.textContent='No text previews available. You can write a draft below.'
  log.scrollTop=log.scrollHeight
}
async function link(){
  if(active)return
  const s=active={rx:0,seq:0}
  $('start').hidden=$('intro').hidden=document.querySelector('.art').hidden=true
  $('join').hidden=false
  $('status').textContent='Connecting…'
  const fail=()=>end(s,'Link closed. Keep your phone unlocked and try a new code.')
  try{
    s.id=hex(crypto.getRandomValues(new Uint8Array(16)))
    const keys=await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},false,['deriveBits'])
    s.privateKey=keys.privateKey
    s.publicKey=base64(await crypto.subtle.exportKey('raw',keys.publicKey)).replaceAll('+','-').replaceAll('/','_').replace(/=$/,'')
    if(active!==s)return
    s.expiry=setTimeout(fail,90000)
    const ws=s.ws=new WebSocket('wss://seyru.varjiis.com/v1/web-link')
    let queue=Promise.resolve()
    ws.onopen=()=>ws.send(s.id)
    ws.onmessage=e=>{queue=queue.then(()=>handle(s,e.data)).catch(fail)}
    ws.onclose=ws.onerror=fail
    s.beat=setInterval(()=>{if(ws.readyState===1)ws.send('ping')},20000)
  }catch{fail()}
}
$('composer').onsubmit=async e=>{
  e.preventDefault()
  const s=active,text=$('body').value.trim()
  if(!text||!s?.approved||s.busy)return
  s.busy=true
  try{
    const iv=crypto.getRandomValues(new Uint8Array(12))
    const cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv},s.tx,enc.encode(JSON.stringify({seq:++s.seq,text})))
    if(active!==s)return
    s.ws.send(base64([...iv,...new Uint8Array(cipher)]))
    $('body').value=''
    $('note').textContent='Waiting for phone…'
  }catch{end(s,'Draft transfer failed.')}finally{s.busy=false}
}
$('start').onclick=link
if(/^[0-9a-f]{32}\.[A-Za-z0-9_-]{87}$/.test(incoming)){
  $('headline').textContent='Link this phone'
  $('intro').textContent='Only continue if you generated this code yourself. Copy it, open a verified Standard chat in Seyru and choose Link browser. Compare both screens before approving.'
  $('start').textContent='Copy link code'
  $('start').onclick=async()=>{
    try{await navigator.clipboard.writeText(incoming);$('status').textContent='Copied. Return to Seyru.'}
    catch{$('status').textContent=incoming;$('status').style.overflowWrap='anywhere'}
  }
}
