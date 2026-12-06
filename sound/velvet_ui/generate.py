import numpy as np, wave, pathlib, subprocess, json
p=pathlib.Path(__file__).parent
sr=48000
# duration, notes: start, frequency, amplitude, decay
sounds={
'room_join':(.42,[(.009,261.63,.88,.075),(.104,349.23,.72,.093)]),
'room_leave':(.42,[(.009,349.23,.80,.075),(.104,261.63,.70,.093)]),
'user_join':(.32,[(.009,293.66,.68,.065),(.079,392,.54,.07)]),
'user_leave':(.32,[(.009,392,.62,.065),(.079,293.66,.50,.07)]),
'mic_mute':(.22,[(.009,293.66,.78,.055)]),
'mic_unmute':(.22,[(.009,392,.78,.055)]),
'deafen':(.32,[(.009,293.66,.74,.055),(.075,220,.65,.065)]),
'undeafen':(.32,[(.009,220,.74,.055),(.075,293.66,.65,.065)]),
'message':(.36,[(.009,329.63,.72,.07),(.085,440,.58,.085)]),
'mention':(.48,[(.009,329.63,.72,.065),(.09,392,.62,.065),(.18,440,.55,.09)]),
'call_incoming':(1.65,[(.009,261.63,.80,.10),(.15,349.23,.70,.13),(.36,392,.60,.15),(.85,261.63,.80,.10),(1,349.23,.70,.13),(1.21,392,.60,.15)]),
'call_outgoing':(1.2,[(.009,261.63,.70,.12),(.18,329.63,.60,.15)]),
'call_connected':(.46,[(.009,261.63,.78,.075),(.09,329.63,.65,.075),(.18,392,.60,.09)]),
'call_ended':(.46,[(.009,392,.72,.075),(.09,329.63,.64,.075),(.18,261.63,.58,.09)]),
'connection_lost':(.48,[(.009,293.66,.75,.085),(.14,220,.65,.105)]),
'connection_restored':(.48,[(.009,220,.75,.085),(.14,349.23,.65,.105)]),
'error':(.34,[(.009,233.08,.72,.06),(.115,233.08,.55,.07)]),
'ptt_on':(.15,[(.009,349.23,.7,.035)]),
'ptt_off':(.15,[(.009,261.63,.7,.035)]),
}
peaks={'room_join':.29,'room_leave':.27,'user_join':.19,'user_leave':.18,'mic_mute':.17,'mic_unmute':.17,'deafen':.20,'undeafen':.20,'message':.23,'mention':.26,'call_incoming':.29,'call_outgoing':.22,'call_connected':.27,'call_ended':.25,'connection_lost':.25,'connection_restored':.25,'error':.23,'ptt_on':.12,'ptt_off':.12}
for name,(d,notes) in sounds.items():
 n=round(sr*d);t=np.arange(n)/sr;raw=np.zeros(n)
 for start,f,amp,decay in notes:
  u=np.maximum(0,t-start);env=(1-np.exp(-u/.011))**2*np.exp(-u/decay);ph=2*np.pi*f*(u+.0016*(1-np.exp(-u/.023)))
  raw+=amp*env*(np.sin(ph)+.16*np.sin(2.002*ph)*np.exp(-u/.026)+.045*np.sin(3.96*ph)*np.exp(-u/.014))
 a=1-np.exp(-2*np.pi*880/sr);lp=lp2=0.;s=np.empty(n)
 for i,x in enumerate(raw):
  lp+=a*(x-lp);lp2+=a*(lp-lp2);s[i]=np.tanh(lp2*.9)*min(1,(n-1-i)/(.045*sr))
 s*=peaks[name]/max(abs(s))
 for folder in ['wav','ogg']:(p/folder).mkdir(exist_ok=True)
 with wave.open(str(p/'wav'/f'{name}.wav'),'wb') as w:w.setparams((1,2,sr,n,'NONE','not compressed'));w.writeframes(np.rint(s*32767).astype('<i2').tobytes())
 subprocess.run(['ffmpeg','-loglevel','error','-y','-i',str(p/'wav'/f'{name}.wav'),'-c:a','libopus','-b:a','48k',str(p/'ogg'/f'{name}.ogg')],check=True)
(p/'manifest.json').write_text(json.dumps({k:{'duration':v[0],'wav':f'wav/{k}.wav','ogg':f'ogg/{k}.ogg'} for k,v in sounds.items()},indent=2))
