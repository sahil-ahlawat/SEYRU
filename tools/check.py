from pathlib import Path
import sys,json,hashlib,csv,xml.etree.ElementTree as ET
from PIL import Image
from capture import sizes,slugs,check
base=Path(__file__).resolve().parents[1]
issues=[]
def need(ok,why):
 if not ok:issues.append(str(why))
def pic(name,dim,mode):
 p=base/name
 if not p.exists():issues.append(name);return
 with Image.open(p) as i:
  need(i.size==dim and i.mode==mode and i.format=='PNG',name)
  i.verify()
pic('store/apple/icon.png',(1024,1024),'RGB')
pic('store/play/icon.png',(512,512),'RGB')
pic('store/play/feature.png',(1024,500),'RGB')
pic('design/ios/AppIcon.appiconset/AppIcon.png',(1024,1024),'RGB')
need((base/'store/play/icon.png').stat().st_size<=1048576,'icon >1MB')
for dpi,s in zip(['mdpi','hdpi','xhdpi','xxhdpi','xxxhdpi'],[48,72,96,144,192]):
 for name,n in [('launcher',s),('foreground',s*9//4),('mono',s*9//4),('notify',s//2)]:
  pic(f'design/android/mipmap-{dpi}/ic_{name}.png',(n,n),'RGB' if name=='launcher' else 'RGBA')
for p in (base/'design').rglob('*.xml'): ET.parse(p)
for p in base.rglob('*.json'):
 if 'node_modules' not in p.parts and '.venv' not in p.parts and 'build' not in p.parts and 'release' not in p.parts:
  json.loads(p.read_text(encoding='utf8'))
data=json.loads((base/'store/metadata.json').read_text(encoding='utf8'))
for k,v in [('apple',{'name':30,'subtitle':30,'keywords':100,'promotional':170}),('play',{'title':30,'short':80})]:
 for field,n in v.items():
  s=data[k][field]
  need(0<len(s.encode() if field=='keywords' else s)<=n,field)
need(0<len(data['description'])<=4000,'description')
for platform in ['android','iphone']:
 for j in range(1,7):
  with Image.open(base/f'design/concepts/{platform}/0{j}-study.png') as im:check(im,platform)
if '--release' in sys.argv:
 for platform in ['android','iphone']+(['ipad'] if '--ipad' in sys.argv else []):
  found=set()
  for slug in slugs:
   p=base/f'release/{platform}/{slug}.png'
   if not p.exists():issues.append(str(p.relative_to(base)));continue
   with Image.open(p) as im:
    check(im,platform)
    need(im.mode=='RGB' and im.format=='PNG',p)
    digest=hashlib.sha256(im.tobytes()).digest()
    need(digest not in found,'duplicate '+str(p))
    found.add(digest)
    for f in (base/'design/concepts'/platform).glob('*.png'):
     with Image.open(f) as concept:need(concept.convert('RGB').tobytes()!=im.tobytes(),'study used '+str(p))
 for page in ['privacy','support','terms','delete','safety']:
  p=base/f'release/web/{page}.html'
  need(p.exists() and 'DRAFT' not in p.read_text(encoding='utf8'),p)
 need('{{' not in (base/'store/reviewer-notes.txt').read_text(encoding='utf8'),'review notes incomplete')
 for r in list(csv.reader((base/'store/disclosures.csv').read_text(encoding='utf8').splitlines()))[1:]:need(r[-1].startswith('VERIFIED '),r[0]+' disclosure')
 for f in ['android-signing','ios-signing','security-review','device-tests','owner-approval','store-review']:
  p=base/'release'/f'{f}.md'
  need(p.exists() and p.stat().st_size>100,p)
if issues:sys.exit('Outstanding checks:\n'+'\n'.join(issues))
print('File checks passed. Manual security, release and policy reviews still required.')
