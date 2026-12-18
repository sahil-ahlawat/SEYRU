import {writeFileSync,mkdirSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
process.chdir(fileURLToPath(new URL('../design/',import.meta.url)))
const mint='#A6F2CE',ink='#071719',paper='#F3FAF7',muted='#AEC5C1',surface='#102629',danger='#FF948E'
const box=(x,y,w,h,c=surface,r=20)=>`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${c}"/>`
const t=(x,y,v,s=15,c=paper,b=500,a='start')=>`<text x="${x}" y="${y}" fill="${c}" font-size="${s}" font-weight="${b}" text-anchor="${a}" font-family="Inter">${v}</text>`
const center=(y,v,s,c,b)=>t(180,y,v,s,c,b,'middle')
const head=(title,action='')=>t(22,60,title,22,paper,700)+t(338,60,action,14,mint,550,'end')
const btn=(label,c=mint)=>box(20,610,320,54,c,27)+center(642,label,16,ink,650)
const img=(x,y,w,file)=>`<image x="${x}" y="${y}" width="${w}" height="${w}" xlink:href="../../${file}"/>`
const scenes=[
img(-340,-160,800,'silk.png')+img(16,30,44,'mark.svg')+t(66,61,'seyru',28,paper,700)+t(20,402,'Just between',44,paper,700)+t(20,451,'us.',44,paper,700)+t(20,504,'Private chats with people you invite.',16,muted)+t(20,530,'No phone number or email.',16,muted)+btn('Set up this device'),
head('seyru','Locked')+img(124,182,112,'mark.svg')+center(353,'Chats hidden',32,paper,700)+center(398,'Unlock to see your conversations.',16,muted)+center(425,'Viewer guard checks for one face.',16,muted)+btn('Unlock with biometrics'),
head('seyru','Lock now')+t(20,142,'Chats',38,paper,700)+t(21,175,'Viewer guard on',15,mint)+['Mira Rao','Kabir Sen','Noor Ali'].map((name,i)=>{let y=218+90*i;return box(20,y,50,50,[mint,'#f5c8aa','#cabff4'][i],25)+t(45,y+32,name[0],19,ink,700,'middle')+t(86,y+19,name,17,paper,650)+t(86,y+42,['View-once photo','Voice note','No unread messages'][i],14,muted)+(i<2?t(300,y+20,'New',13,mint):'')}).join('')+btn('+   Add by QR'),
head('‹   Mira Rao','Call     Video')+t(22,96,'Verified contact    ·    Viewer guard on',13,mint)+center(247,'Read messages clear when you leave.',13,muted)+box(20,280,201,48)+t(36,310,'Made it to the lake!')+box(119,342,221,48,mint)+t(136,372,'Just in time for sunset?',15,ink)+box(20,404,188,48)+t(36,434,'Look at this light.')+box(20,467,231,84,'#1a3837')+t(36,496,'View once   ·   5 seconds',14,mint)+t(36,530,'Open photo    ↗',17,paper,650)+box(20,610,320,54)+t(38,644,'＋    Message',16,muted)+t(287,644,'Mic',16,mint),
head('‹   Voice call','Relay on')+box(110,154,140,140,'#153934',70)+box(122,166,116,116,mint,58)+center(240,'M',46,ink,700)+center(350,'Mira Rao',32,paper,700)+center(388,'02:18',18,muted)+['Mute','Video','Audio'].map((x,i)=>box(20+i*110,518,100,52)+t(70+i*110,550,x,15,paper,550,'middle')).join('')+btn('End call',danger),
head('‹   Settings','Lock now')+t(20,140,'Privacy',36,paper,700)+[['Viewer guard   ·   On','Hide chats if you leave the frame','or another face appears.'],['Call relay   ·   On','Hide your network address from','the person you call.'],['Unread messages   ·   24 hours','Read messages clear when you','leave the conversation.']].map(([a,b,c],i)=>{let y=178+133*i;return box(20,y,320,116)+t(36,y+32,a,16,mint,650)+t(36,y+65,b,15,muted)+t(36,y+88,c,15,muted)}).join('')+center(642,'Erase this identity',16,danger)]
for (const [d,w,h] of [['android',1080,1920],['iphone',1320,2868]]){
 mkdirSync('concepts/'+d,{recursive:true})
 scenes.forEach((scene,i)=>{
 const src='concepts/'+d+'/0'+(i+1)+'-study'
 const H=360*h/w,scale=Math.min(1,H/720)
 writeFileSync(src+'.svg',`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${w}" height="${h}" viewBox="0 0 360 ${H}">${box(0,0,360,H,ink,0)}<g transform="translate(${180*(1-scale)} ${(H-720*scale)/2}) scale(${scale})">${scene}${center(699,'DESIGN STUDY    /    SEYRU',10,muted)}</g></svg>`)
 execFileSync('inkscape',[src+'.svg','-o',src+'.png'],{stdio:'ignore'})
 })
}
