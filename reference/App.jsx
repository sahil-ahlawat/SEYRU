import React,{useState,useEffect} from 'react'
import {View,Text,Pressable,TextInput,ScrollView,AppState,KeyboardAvoidingView,Platform,StatusBar} from 'react-native'
import {SafeAreaView,SafeAreaProvider} from 'react-native-safe-area-context'
import {Ionicons as Icon} from '@expo/vector-icons'
import {gate} from './gate'

const ink='#101419',panel='#20262E',mint='#A6F2CE',white='#F6F7FA',muted='#ABB5C1'
const row={flexDirection:'row',alignItems:'center',gap:10}
const center={alignItems:'center',justifyContent:'center',gap:18}
const people=['Mira Rao','Kabir Sen','Noor Ali']
function Label({children,size=15,color=white,bold=false,style}){
 return <Text style={[{fontSize:size,color,fontWeight:bold?'700':'400'},style]}>{children}</Text>
}
function Button({icon,title,label,onPress,bg=panel,fg=white}){
 return <Pressable accessibilityRole="button" accessibilityLabel={label||title} onPress={onPress}
 style={({pressed})=>[row,{backgroundColor:bg,paddingHorizontal:title?18:0,width:title?undefined:48,minHeight:48,borderRadius:26,justifyContent:'center',opacity:pressed?.65:1}]}>
 <Icon name={icon} size={21} color={fg}/>{title&&<Label bold color={fg}>{title}</Label>}</Pressable>
}
function Avatar({id,big=false}){
 const d=big?100:50
 return <View style={[center,{height:d,width:d,borderRadius:d,backgroundColor:[mint,'#F8C6AC','#C2B9FF'][id]}]}><Label size={d*.38} color={ink} bold>{people[id][0]}</Label></View>
}
export default function App(){
 const [state,set]=useState('locked'),[page,go]=useState('inbox'),[id,pick]=useState(0)
 const [draft,type]=useState(''),[sent,send]=useState([]),[opened,mark]=useState([])
 const [mute,toggle]=useState(false),[video,cam]=useState(false),[added,add]=useState(false)
 function lock(){set('locked');go('inbox');type('');send([]);toggle(false);cam(false)}
 useEffect(()=>{const a=AppState.addEventListener('change',v=>{if(v!=='active')lock()})
 const b=Platform.OS==='android'?AppState.addEventListener('blur',lock):null
 return ()=>{a.remove();b?.remove()}},[])
 useEffect(()=>{if(page==='photo'){const t=setTimeout(()=>go('chat'),5000);return ()=>clearTimeout(t)}},[page])
 function back(){type('');send([]);go(page==='call'||page==='photo'||page==='share'?'chat':'inbox')}
 function call(v){toggle(false);cam(v);go('call')}
 const open=state==='open',home=page==='inbox',name=people[id]
 const primary={bg:mint,fg:ink}
 const bubble={padding:16,borderRadius:22,maxWidth:'86%',backgroundColor:panel,alignSelf:'flex-start'}
 return <SafeAreaProvider><SafeAreaView style={{flex:1,backgroundColor:ink}}>
 <StatusBar barStyle="light-content"/>
 <KeyboardAvoidingView behavior={Platform.OS==='ios'?'padding':undefined} style={{flex:1,padding:18,gap:16}}>
 <View style={row}><Icon name="aperture" size={26} color={mint}/><Label bold size={22} style={{flex:1}}>Seyru</Label>
 <Label size={11} color={muted}>UI DEMO</Label>{open&&<Button icon="lock-closed-outline" label="Lock now" onPress={lock}/>}</View>
 {!open?<ScrollView contentContainerStyle={[center,{flexGrow:1}]}>
 <View style={[center,{width:152,height:152,borderRadius:76,borderWidth:1,borderColor:'#497761',backgroundColor:'#19332D'}]}><Icon name="scan-outline" color={mint} size={84} style={{position:'absolute'}}/><Icon name="person" color={mint} size={36}/></View>
 <Label size={30} bold>{state==='locked'?'Chats hidden':'One viewer only'}</Label>
 <Label color={muted} style={{textAlign:'center',lineHeight:22}}>Simulated privacy controls. No camera, biometrics or network access.</Label>
 {state==='locked'?<Button {...primary} icon="finger-print" title="Simulate unlock" onPress={()=>set(gate(state,'unlock'))}/>:<>
 <Button {...primary} icon="person" title="One face detected" onPress={()=>set(gate(state,'single'))}/>
 <Button icon="people" title="Multiple faces" onPress={lock}/></>}
 </ScrollView>:<>
 <View style={row}>{!home&&<Button icon="chevron-back" label="Back" onPress={back}/>}
 <Label bold size={home?32:20} style={{flex:1}}>{home?'Chats':page==='pair'?'Add contact':name}</Label>
 {home?<Button icon="qr-code-outline" label="Pair by QR" onPress={()=>go('pair')} {...primary}/>:page==='chat'&&<>
 <Button icon="call-outline" label="Voice call" onPress={()=>call(false)}/><Button icon="videocam-outline" label="Video call" onPress={()=>call(true)}/></>}</View>
 {home?<ScrollView>{people.slice(0,added?3:2).map((p,i)=><Pressable key={p} onPress={()=>{pick(i);go('chat')}} style={[row,{paddingVertical:17,borderBottomWidth:1,borderColor:panel}]}>
 <Avatar id={i}/><View style={{flex:1,gap:5}}><Label bold size={18}>{p}</Label><Label color={muted}>{opened.includes(i)?'Photo opened':'View-once photo'}</Label></View>
 <Icon name="chevron-forward" color={muted} size={20}/></Pressable>)}</ScrollView>
 :page==='pair'?<View style={[center,{flex:1}]}><Icon name="qr-code-outline" color={mint} size={110}/><Label>Demo contact · Noor Ali</Label><Button {...primary} icon="checkmark" title="Simulate verified scan" onPress={()=>{add(true);go('inbox')}}/></View>
 :page==='call'?<View style={[center,{flex:1}]}><Avatar id={id} big/><Label>{video?'Video':'Voice'} call simulation</Label><View style={row}>
 <Button icon={mute?'mic-off':'mic'} label={mute?'Unmute':'Mute'} onPress={()=>toggle(!mute)}/><Button icon={video?'videocam':'videocam-off'} label="Toggle video" onPress={()=>cam(!video)}/><Button icon="call" bg="#D8495D" label="End call" onPress={back}/></View></View>
 :page==='photo'?<View style={[center,{flex:1,backgroundColor:'#283952',borderRadius:30}]}><Icon name="partly-sunny" size={105} color="#FFD19A"/><Label>Sample image · closes in 5s</Label><Button icon="close" title="Close" onPress={back}/></View>
 :page==='share'?<ScrollView contentContainerStyle={{gap:12}}>{['Photo','Video clip','Voice note'].map((item,i)=><Button key={item} icon={['camera','film','mic'][i]} title={'Send sample '+item.toLowerCase()} onPress={()=>{send([...sent,item+' · view once']);go('chat')}}/>)}</ScrollView>
 :<><ScrollView ref={r=>{if(r)r.scrollToEnd({animated:false})}} contentContainerStyle={{gap:12,flexGrow:1,justifyContent:'flex-end'}}>
 <Label size={13} color={muted}>Sample thread · drafts and sent bubbles clear on exit</Label>
 <View style={bubble}><Label>Want to see the sunset?</Label></View>
 {opened.includes(id)?<Label color={muted}>Photo expired</Label>:<Button icon="image-outline" title="Open once · 5s" onPress={()=>{mark([...opened,id]);go('photo')}}/>}
 {sent.map((m,i)=><View key={i} style={{...bubble,backgroundColor:mint,alignSelf:'flex-end'}}><Label color={ink}>{m}</Label></View>)}</ScrollView>
 <View style={row}><Button icon="add" label="Share media" onPress={()=>go('share')}/><TextInput placeholder="Message" placeholderTextColor={muted} style={{flex:1,color:white,backgroundColor:panel,padding:14,borderRadius:25}} value={draft} onChangeText={type}/><Button {...primary} icon="arrow-up" label="Send sample" onPress={()=>{if(draft.trim()){send([...sent,draft.trim()]);type('')}}}/></View></>}
 <Button icon="eye-off-outline" title="Simulate viewer loss" onPress={lock}/>
 </>}
 </KeyboardAvoidingView></SafeAreaView></SafeAreaProvider>
}
