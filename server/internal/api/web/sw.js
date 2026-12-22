const name='seyru-shell-v1'
const files=['/','/style.css','/app.js','/qr.js','/app.webmanifest','/mark.svg','/icon-180.png','/icon-192.png','/icon-512.png']
self.addEventListener('install',event=>event.waitUntil(caches.open(name).then(c=>c.addAll(files))))
self.addEventListener('activate',event=>event.waitUntil((async()=>{
  for(const k of await caches.keys())if(k.startsWith('seyru-shell-')&&k!==name)await caches.delete(k)
  await clients.claim()
})()))
self.addEventListener('fetch',event=>{
  const req=event.request,u=new URL(req.url)
  if(req.method!=='GET'||u.origin!==location.origin||u.search||!files.includes(u.pathname))return
  event.respondWith(fetch(req).catch(async()=> (await caches.open(name)).match(u.pathname)))
})
