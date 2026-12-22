import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createECDH,hkdfSync,randomBytes,createCipheriv,createDecipheriv,webcrypto} from 'node:crypto'
import vm from 'node:vm'
const file=name=>readFileSync(new URL('../server/internal/api/web/'+name, import.meta.url),'utf8')

test('QR, confirmation, encrypted text preview and phone draft, unlink',async()=>{
 const nodes={}
 const node=id=>nodes[id]??={hidden:true,children:[],replaceChildren(){this.children=[]},append(n){this.children.push(n)},getContext(){return {fillRect(){}}}}
 const env={crypto:webcrypto,TextEncoder,TextDecoder,atob,btoa,document:{getElementById:node,querySelector:node,addEventListener(){},createElement:()=>({})},navigator:{},location:{hash:''},history:{replaceState(){}},window:{addEventListener(){}},matchMedia:()=>({}),WebSocket:class{send(x){this.last=x}close(){}},setTimeout(){},clearTimeout(){},setInterval(){},clearInterval(){}}
 vm.createContext(env)
 const run=src=>vm.runInContext(src,env)
 run(file('qr.js'))
 run(file('app.js'))
 await run('link()')
 const s=run('active')
 await run("handle(active,'waiting')")
 assert(node('canvas').width>200)
 assert.equal(s.publicKey.length,87)
 const phone=createECDH('prime256v1')
 phone.generateKeys()
 const secret=phone.computeSecret(Buffer.from(s.publicKey,'base64url'))
 const block=Buffer.from(hkdfSync('sha256',secret,s.id,'seyru-companion-v1',68))
 await run("handle(active,'key."+phone.getPublicKey('base64')+"')")
 assert.equal(node('code').textContent,block.subarray(64).toString('hex').toUpperCase())
 assert.equal(node('room').hidden,true)
 const iv=randomBytes(12)
 const cipher=createCipheriv('aes-256-gcm',block.subarray(0,32),iv)
 const msg=JSON.stringify({seq:1,type:'view',rows:[{out:false,text:'<b>plain text</b>'}]})
 const box=Buffer.concat([iv,cipher.update(msg),cipher.final(),cipher.getAuthTag()]).toString('base64')
 await run("handle(active,'"+box+"')")
 assert.equal(node('messages').children[0].textContent,'<b>plain text</b>')
 assert.equal(node('room').hidden,false)
 node('body').value='Test draft'
 await node('composer').onsubmit({preventDefault(){}})
 const sent=Buffer.from(s.ws.last,'base64')
 const decipher=createDecipheriv('aes-256-gcm',block.subarray(32,64),sent.subarray(0,12))
 decipher.setAuthTag(sent.subarray(-16))
 const plain=Buffer.concat([decipher.update(sent.subarray(12,-16)),decipher.final()])
 assert.deepEqual(JSON.parse(plain),{seq:1,text:'Test draft'})
 node('leave').onclick()
 assert.equal(node('messages').children.length,0)
 assert.equal(run('active'),null)
})
