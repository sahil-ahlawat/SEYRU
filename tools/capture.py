"""Use only on isolated synthetic test devices. Requires Pillow and adb or xcrun."""
import sys,subprocess,io,tempfile
from pathlib import Path
from PIL import Image,ImageStat
slugs=['01-chat','02-inbox','03-privacy','04-photo','05-call','06-guard']
sizes={'android':(1080,1920),'iphone':(1320,2868),'ipad':(2064,2752)}
def check(img,platform):
 if img.size!=sizes[platform]: raise ValueError(f'Expected {sizes[platform]}, got {img.size}. Select matching simulator or AVD.')
 if max(ImageStat.Stat(img.convert('RGB').resize((128,128))).stddev)<5:raise ValueError('Blank or blocked. Never weaken shipping capture protection.')
if __name__=='__main__':
 if len(sys.argv)!=4 or sys.argv[1] not in sizes or sys.argv[2] not in slugs:sys.exit('Use android|iphone|ipad, one of '+str(slugs)+' and explicit device serial or UDID')
 platform,slug,device=sys.argv[1:]
 if device.startswith('-'):sys.exit('Invalid device')
 target=Path(__file__).resolve().parents[1]/'release'/platform/(slug+'.png')
 target.parent.mkdir(exist_ok=True,parents=True)
 if target.exists():sys.exit('Review and move existing capture first')
 if platform=='android':
  raw=subprocess.check_output(['adb','-s',device,'exec-out','screencap','-p'])
 else:
  with tempfile.TemporaryDirectory() as temp:
   p=Path(temp)/'shot.png'
   subprocess.run(['xcrun','simctl','io',device,'screenshot',str(p)],check=True)
   raw=p.read_bytes()
 img=Image.open(io.BytesIO(raw))
 check(img,platform)
 rgb=img.convert('RGB')
 rgb.info.clear()
 rgb.save(target)
 print(target)
