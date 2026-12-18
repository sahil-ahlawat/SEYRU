"""Build English draft operator pages. Review output before hosting."""
import json,sys,html
from pathlib import Path
root=Path(__file__).resolve().parents[1]
data=json.loads((root/'store/operator.example.json').read_text())
preview=len(sys.argv)==1
if not preview:
 info=json.loads(Path(sys.argv[1]).read_text(encoding='utf8'))
 for k in data:
  if not info.get(k,'').strip():sys.exit('Missing '+k)
  data[k]=html.escape(info[k])
else:data={k:'['+k+']' for k in data}
out=root/('store/web' if preview else 'release/web')
out.mkdir(parents=True,exist_ok=True)
pages={
'privacy':('Privacy policy',[
('Who runs Seyru','{OPERATOR}, {ADDRESS}, runs Seyru in {REGIONS}. Contact {PRIVACY} about your data. This policy takes effect on {DATE}.'),
('Identity and access','Your device creates keys. We do not ask for a phone number, email or address book to start chatting. We process pseudonymous delivery routes, public keys, limited network information and optional notification tokens to deliver activity and control abuse.'),
('Camera and biometrics','The operating system verifies your enrolled biometric. We do not receive your biometric template. Optional viewer guard checks face presence locally and discards the frames. It can miss a viewer. Intentionally sent camera images and video calls are separate. Microphone access supports audio you choose to record or transmit.'),
('Messages and calls','Message and attachment content is end-to-end encrypted. The relay may hold encrypted items until acknowledged or for up to 24 hours. Read chat content clears on exit. Maximum mode uses live delivery. Calls may pass through a relay, which can observe network addresses, timing and traffic size. Direct calls may expose your network address to your contact. A recipient can keep copies externally.'),
('Other information','Generic push notifications use Apple or Google services. Routes and push associations expire after 30 days of inactivity or earlier revocation. Network and abuse controls follow this schedule: {NETWORK_RETENTION}. Reports and support requests may include readable material you choose to send. Their retention is {CASE_RETENTION}.'),
('Providers and rights','Service providers and purposes: {VENDORS}. Processing locations and transfer safeguards: {TRANSFER_DETAILS}. We do not sell personal data or use behavioral ads. Your rights and legal grounds: {RIGHTS}. Contact {PRIVACY} for help.'),
('Age and changes','Minimum age: {AGE}. See Safety for reporting. We post policy updates here and communicate material changes in the app.')]),
'terms':('Terms of use',[
('Eligibility','Effective {DATE}. Operated by {OPERATOR}, {ADDRESS}. Use only if eligible in {REGIONS} and meeting the minimum age of {AGE}. Agree to these terms before sending anything.'),
('Consent and conduct','Only invite people who want to communicate. Respect privacy and ownership rights. Do not harass, threaten, spam, impersonate, defraud, exploit minors, distribute unlawful or nonconsensual sexual material, share malware or interfere with delivery. Never share child sexual abuse material.'),
('Your device','You control your keys and content. Authorize us to transmit and temporarily store encrypted items and process reports you submit. Losing or erasing keys can permanently break access. Recipients may save content. No protection works on every compromised device.'),
('Enforcement','We may revoke routes or restrict abusive use. Report from contact details or contact {SAFETY}. Appeal process: {APPEAL}.'),
('Service','Service may change or be interrupted. Local consumer rights apply. Applicable terms and law: {LAW}. Questions: {SUPPORT}.')]),
'support':('Help and support',[
('Connect','Set up both devices, select Add by QR and compare verification details before accepting. Generate a fresh invitation if the code expires. Never send keys or invitation codes to support.'),
('Unlock','Check biometric enrollment, camera permissions, lighting and whether another app is using the camera. If keys are invalidated, set up a new identity and pair again.'),
('Delivery and calls','Check connectivity, notification permissions and microphone access. Live-only conversations require both participants online.'),
('Get help','Contact {SUPPORT} with the app version, OS and a description without chat text or photos. Contact {SAFETY} for safety issues.')]),
'delete':('Delete your Seyru identity',[
('With your device','In Seyru open Settings, Privacy, Erase this identity and confirm. This clears local keys, contacts and messages. Connect first so revocation requests can reach the service. Simply uninstalling can leave routes active until expiry.'),
('Without your device','Contact {PRIVACY} to request help. Never send a private key or biometric data. Verification and handling: {REMOVAL_PROCESS}. An unverified request cannot be used to delete another person’s route.'),
('Limits','Unread delivery expires within 24 hours. Offline revocations may wait until reconnect or route expiry after 30 days of inactivity. Reports and support records follow {CASE_RETENTION}. Network records follow {NETWORK_RETENTION}. We cannot remove copies someone else saved or recover erased keys.')]),
'safety':('Safety and child protection',[
('Community standards','{OPERATOR} prohibits child sexual abuse and exploitation, grooming, sextortion, sexualization of minors, exploitative imagery, threats, harassment and nonconsensual content. This applies to everyone.'),
('Report and block','Use contact details to block communication or report a concern. Review the selected material before sending. Reported content may be readable by the safety team. Contact {SAFETY} with minimum necessary information. Never download, forward or email illegal imagery. For immediate danger contact local emergency services.'),
('Response','We review reports, restrict offending routes and follow applicable reporting obligations. Our safety escalation process: {SAFETY_PROCESS}. For appeals: {APPEAL}.')])}
nav=' '.join('<a href="'+k+'.html">'+v[0]+'</a>' for k,v in pages.items())
for name,(title,sections) in pages.items():
 s='<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Seyru | '+title+'</title><style>body{max-width:44rem;margin:4rem auto;background:#071719;color:#f3faf7;font:17px/1.65 system-ui;padding:0 1.25rem}a,b{color:#a6f2ce}nav{display:flex;flex-wrap:wrap;gap:1rem}h2{margin-top:2rem}a:focus{outline:3px solid white}</style><body><b>seyru</b><main>'
 if preview:s+='<p>DRAFT • Operator review required before publishing</p>'
 s+='<h1>'+title+'</h1>'+''.join('<h2>'+h+'</h2><p>'+p.format(**data)+'</p>' for h,p in sections)
 (out/(name+'.html')).write_text(s+'</main><nav>'+nav+'</nav></body></html>',encoding='utf8')
