from pathlib import Path
import re
import shutil
from datetime import datetime

ROOT = Path(__file__).resolve().parent
server_path = ROOT / "server.js"
app_path = ROOT / "public" / "app.js"
html_path = ROOT / "public" / "index.html"

for p in (server_path, app_path, html_path):
    if not p.exists():
        raise SystemExit(f"Dosya bulunamadı: {p}")

stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
for p in (server_path, app_path, html_path):
    shutil.copy2(p, p.with_suffix(p.suffix + f".bak_{stamp}"))

server = server_path.read_text(encoding="utf-8")
app = app_path.read_text(encoding="utf-8")
html = html_path.read_text(encoding="utf-8")

def replace_once(source, old, new, label):
    count = source.count(old)
    if count != 1:
        raise SystemExit(f"{label}: Beklenen kod parçası 1 kez bulunmalıydı; bulunan: {count}. Dosyalar değiştirilmedi.")
    return source.replace(old, new, 1)

# --- SERVER: call peer tracking ---
server = replace_once(
    server,
    "const socketRoom = new Map();",
    "const socketRoom = new Map();\nconst callPeer = new Map(); // socketId -> peerSocketId",
    "Arama bağlantı haritası"
)

# Block sending messages to offline friends on the server, not only in the UI.
server = replace_once(
    server,
    "if(!isFriend(me.id,receiver))return socket.emit('nexora-error',{message:'Yalnızca arkadaşlarına mesaj gönderebilirsin.'});\n  const r=db.prepare",
    "if(!isFriend(me.id,receiver))return socket.emit('nexora-error',{message:'Yalnızca arkadaşlarına mesaj gönderebilirsin.'});\n  if(!(online.get(receiver)?.size))return socket.emit('nexora-error',{message:'Arkadaşın çevrimdışı. Çevrimiçiyken mesaj gönderebilirsin.'});\n  const r=db.prepare",
    "Çevrimdışı kişiye mesaj engeli"
)

# Do not open the private message history while the other person is offline.
server = replace_once(
    server,
    "const other=String(req.params.userId);if(!isFriend(req.user.id,other))return fail(res,403,'Mesajlaşmak için önce arkadaş olmalısınız.');",
    "const other=String(req.params.userId);if(!isFriend(req.user.id,other))return fail(res,403,'Mesajlaşmak için önce arkadaş olmalısınız.');if(!(online.get(other)?.size))return fail(res,409,'Arkadaşın çevrimdışı. Sohbet için çevrimiçi olmasını bekle.');",
    "Çevrimdışı sohbet geçmişi engeli"
)

# Add targeted WebRTC signaling handlers before disconnect.
needle = """ socket.on('disconnect',()=>{
  leaveRoom(socket);"""
handlers = r""" // WebRTC sinyalleri yalnızca arkadaş olan iki çevrimiçi kullanıcı arasında aktarılır.
 socket.on('nexora-webrtc-offer',d=>{
  const target=String(d?.toUserId||'');
  const payload=d?.payload;
  const targetSockets=online.get(target);
  if(!target||!payload||!isFriend(me.id,target)||!targetSockets?.size){
   socket.emit('nexora-error',{message:'Arkadaşın çevrimdışı veya arama başlatılamadı.'});return;
  }
  if(callPeer.has(socket.id)){
   socket.emit('nexora-error',{message:'Zaten devam eden bir araman var.'});return;
  }
  const targetSocket=[...targetSockets][0];
  if(callPeer.has(targetSocket)){
   socket.emit('nexora-error',{message:'Arkadaşın başka bir aramada.'});return;
  }
  callPeer.set(socket.id,targetSocket);
  callPeer.set(targetSocket,socket.id);
  io.to(targetSocket).emit('nexora-webrtc-offer',{fromId:me.id,fromName:me.username,payload});
 });
 socket.on('nexora-webrtc-answer',d=>{
  const targetSocket=callPeer.get(socket.id);
  if(targetSocket)io.to(targetSocket).emit('nexora-webrtc-answer',{fromId:me.id,payload:d?.payload});
 });
 socket.on('nexora-webrtc-ice',d=>{
  const targetSocket=callPeer.get(socket.id);
  if(targetSocket&&d?.payload)io.to(targetSocket).emit('nexora-webrtc-ice',{fromId:me.id,payload:d.payload});
 });
 function finishCall(eventName){
  const targetSocket=callPeer.get(socket.id);
  if(targetSocket){
   callPeer.delete(socket.id);
   callPeer.delete(targetSocket);
   io.to(targetSocket).emit(eventName,{fromId:me.id});
  }
 }
 socket.on('nexora-call-reject',()=>finishCall('nexora-call-reject'));
 socket.on('nexora-call-end',()=>finishCall('nexora-call-end'));

 socket.on('disconnect',()=>{
  const callTarget=callPeer.get(socket.id);
  if(callTarget){
   callPeer.delete(socket.id);
   callPeer.delete(callTarget);
   io.to(callTarget).emit('nexora-call-end',{fromId:me.id});
  }
  leaveRoom(socket);"""
server = replace_once(server, needle, handlers, "WebRTC sunucu olayları")

# --- APP: online-only private chat and direct calls ---
app = replace_once(
    app,
    "pendingOffer=null,pendingIce=[],pendingRoomFriend=null;",
    "pendingOffer=null,pendingIce=[],pendingRoomFriend=null,pendingCallFromId=null;"
    if "pendingOffer=null,pendingIce=[],pendingRoomFriend=null;" in app else
    "pendingOffer=null,pendingIce=[],pendingRoomFriend=null;",
    "Arama durumu"
)

# Presence updates immediately disable the current chat if a friend goes offline.
app = replace_once(
    app,
    "socket.on('nexora-presence',d=>{const f=friends.find(x=>x.id===d.userId);if(f){f.online=d.online;renderFriends()}});",
    "socket.on('nexora-presence',d=>{const f=friends.find(x=>x.id===d.userId);if(f){f.online=d.online;renderFriends();if(activeFriend?.id===d.userId){activeFriend.online=d.online;updateChatAvailability();if(!d.online)status('chatFriendHint',f.username+' çevrimdışı oldu. Mesajlaşma ve arama kapatıldı.');else status('chatFriendHint',f.username+' çevrimiçi. Sohbet edebilirsin.')}}});",
    "Çevrimiçi durum güncellemesi"
)

# Incoming call metadata and call signaling listeners.
app = replace_once(
    app,
    "socket.on('nexora-webrtc-offer',d=>{pendingOffer=d.payload;$('incomingText').textContent=(d.fromName||'Arkadaşın')+' arıyor.';$('incoming').classList.remove('hidden')});",
    "socket.on('nexora-webrtc-offer',d=>{pendingOffer=d.payload;pendingCallFromId=d.fromId;const caller=friends.find(x=>x.id===d.fromId);if(caller){activeFriend=caller;showSection('chat');$('chatFriendSelect').value=caller.id;$('chatTitle').textContent='Arama: '+caller.username;updateChatAvailability()}$('incomingText').textContent=(d.fromName||'Arkadaşın')+' arıyor.';$('incoming').classList.remove('hidden')});",
    "Gelen arama bilgisi"
)
app = replace_once(
    app,
    "socket.on('nexora-webrtc-answer',async d=>{if(peer)await peer.setRemoteDescription(new RTCSessionDescription(d.payload));await flushIce()});",
    "socket.on('nexora-webrtc-answer',async d=>{if(peer){await peer.setRemoteDescription(new RTCSessionDescription(d.payload));await flushIce();status('callStatus','Arama bağlandı.')}});",
    "Arama cevabı"
)
app = replace_once(
    app,
    "socket.on('nexora-webrtc-ice',async d=>{if(peer?.remoteDescription){try{await peer.addIceCandidate(new RTCIceCandidate(d.payload))}catch{}}else pendingIce.push(d.payload)});",
    "socket.on('nexora-webrtc-ice',async d=>{if(!d?.payload)return;if(peer?.remoteDescription){try{await peer.addIceCandidate(new RTCIceCandidate(d.payload))}catch{}}else pendingIce.push(d.payload)});",
    "ICE aktarımı"
)
app = replace_once(
    app,
    "socket.on('nexora-call-end',()=>endCall());}",
    "socket.on('nexora-call-reject',()=>{status('callStatus','Arama reddedildi.');endCall()});socket.on('nexora-call-end',()=>{status('callStatus','Arama sona erdi.');endCall()});}",
    "Arama bitiş olayları"
)

# Replace the complete friend rendering function.
start = app.find("function renderFriends(){")
end = app.find("\nasync function startFriendRoom", start)
if start < 0 or end < 0:
    raise SystemExit("renderFriends fonksiyonu bulunamadı. Dosyalar değiştirilmedi.")
new_render = r"""function renderFriends(){
 const q=$('friendFilter').value.trim().toLocaleLowerCase('tr'),box=$('friends');box.replaceChildren();
 const select=$('chatFriendSelect');
 if(select){
  const old=select.value;select.replaceChildren();
  const opt=document.createElement('option');opt.value='';opt.textContent='Çevrimiçi arkadaş seç';select.append(opt);
  friends.filter(f=>f.online).forEach(f=>{const o=document.createElement('option');o.value=f.id;o.textContent=f.username;select.append(o)});
  if(friends.some(f=>f.id===old&&f.online))select.value=old;
 }
 const arr=friends.filter(f=>(f.username+' '+f.id).toLocaleLowerCase('tr').includes(q));
 if(!arr.length){box.textContent='Henüz arkadaş yok.';return}
 arr.forEach(f=>{
  const c=document.createElement('div');c.className='card friend-card';
  const info=document.createElement('div');info.className='grow';
  const n=document.createElement('strong');n.textContent=f.username;
  const p=document.createElement('div');p.className='small';p.textContent=(f.online?'🟢 Çevrimiçi':'⚪ Çevrimdışı')+' · '+f.id;
  info.append(n,p);
  const actions=document.createElement('div');actions.className='friend-actions';
  const b=document.createElement('button');b.textContent='Mesaj';b.disabled=!f.online;b.title=f.online?'Özel sohbeti aç':'Arkadaşın çevrimiçi olduğunda mesajlaşabilirsin.';b.onclick=()=>openDM(f);
  const room=document.createElement('button');room.className='secondary';room.textContent='Arkadaşla sohbet';room.disabled=!f.online;room.onclick=()=>startFriendRoom(f);
  actions.append(b,room);c.append(info,actions);box.append(c)
 });
}
function updateChatAvailability(){
 const canChat=!!(activeFriend&&activeFriend.online&&socket?.connected);
 $('dmText').disabled=!canChat;$('dmSend').disabled=!canChat;
 $('audioCall').disabled=!canChat;$('videoCall').disabled=!canChat;
 if(activeFriend&&!activeFriend.online){
  $('chatTitle').textContent='Çevrimdışı: '+activeFriend.username;
  $('messages').replaceChildren();
  const p=document.createElement('p');p.className='empty';p.textContent='Bu arkadaş çevrimdışı. Çevrimiçi olduğunda özel sohbet açılabilir.';$('messages').append(p);
 }else if(activeFriend){
  $('chatTitle').textContent='Sohbet: '+activeFriend.username;
  status('chatFriendHint',activeFriend.username+' çevrimiçi.');
 }
}"""
app = app[:start] + new_render + app[end:]

# Refuse opening a DM unless the friend is online; also enable/disable controls.
app = replace_once(
    app,
    "async function openDM(f){activeFriend=f;showSection('chat');if($('chatFriendSelect'))$('chatFriendSelect').value=f.id;$('chatTitle').textContent='Sohbet: '+f.username;$('dmText').disabled=false;$('dmSend').disabled=false;$('messages').replaceChildren();try{const d=await api('/api/messages/'+encodeURIComponent(f.id));d.messages.forEach(m=>appendDM(m,m.senderId===me.id));if(!d.messages.length)$('messages').textContent='Henüz mesaj yok.'}catch(e){$('messages').textContent=e.message}}",
    "async function openDM(f){if(!f?.online){status('chatFriendHint','Bu arkadaş çevrimdışı. Çevrimiçi olduğunda sohbet açabilirsin.');showSection('chat');activeFriend=f||null;updateChatAvailability();return}activeFriend=f;showSection('chat');if($('chatFriendSelect'))$('chatFriendSelect').value=f.id;updateChatAvailability();$('messages').replaceChildren();try{const d=await api('/api/messages/'+encodeURIComponent(f.id));d.messages.forEach(m=>appendDM(m,m.senderId===me.id));if(!d.messages.length)$('messages').textContent='Henüz mesaj yok.'}catch(e){$('messages').textContent=e.message;updateChatAvailability()}}",
    "Çevrimiçi özel sohbet açma"
)

# Message sending and typing must respect current online state.
app = replace_once(
    app,
    "if(m&&activeFriend&&socket?.connected){socket.emit('nexora-direct-message',{receiverId:activeFriend.id,message:m});$('dmText').value=''}",
    "if(m&&activeFriend?.online&&socket?.connected){socket.emit('nexora-direct-message',{receiverId:activeFriend.id,message:m});$('dmText').value=''}else status('chatFriendHint','Mesaj göndermek için arkadaşının çevrimiçi olması gerekir.');",
    "Çevrimdışı mesaj gönderme engeli"
)
app = replace_once(
    app,
    "if(activeFriend&&socket){socket.emit('nexora-typing'",
    "if(activeFriend?.online&&socket?.connected){socket.emit('nexora-typing'",
    "Yazıyor durumu çevrimiçi kontrolü"
)

# Replace the previous room-dependent WebRTC client section.
rtc_start = app.find("// Basit WebRTC:")
rtc_end = app.find("$('logout').onclick=", rtc_start)
if rtc_start < 0 or rtc_end < 0:
    raise SystemExit("WebRTC bölümü bulunamadı. Dosyalar değiştirilmedi.")
new_rtc = r"""// Özel arkadaş araması: oda oluşturmak gerekmez.
const rtc={iceServers:[{urls:'stun:stun.l.google.com:19302'}]};
async function getMedia(video){if(!navigator.mediaDevices?.getUserMedia)throw Error('Mikrofon/kamera için HTTPS veya localhost kullan.');return navigator.mediaDevices.getUserMedia({audio:true,video})}
function makePeer(){
 peer=new RTCPeerConnection(rtc);
 localStream.getTracks().forEach(t=>peer.addTrack(t,localStream));
 peer.ontrack=e=>{$('remoteVideo').srcObject=e.streams[0];$('videoArea').classList.remove('hidden')};
 peer.onicecandidate=e=>{if(e.candidate&&socket?.connected)socket.emit('nexora-webrtc-ice',{payload:e.candidate})};
 peer.onconnectionstatechange=()=>{if(peer&&['failed','disconnected','closed'].includes(peer.connectionState))status('callStatus','Arama bağlantısı kesildi.')};
}
async function flushIce(){for(const c of pendingIce.splice(0)){try{await peer.addIceCandidate(new RTCIceCandidate(c))}catch{}}}
async function startCall(video){
 if(!activeFriend||!activeFriend.online||!socket?.connected)return status('callStatus','Arama için çevrimiçi bir arkadaş seç.');
 if(peer)return status('callStatus','Zaten bir arama devam ediyor.');
 try{
  pendingIce=[];localStream=await getMedia(video);$('localVideo').srcObject=localStream;
  makePeer();const offer=await peer.createOffer();await peer.setLocalDescription(offer);
  socket.emit('nexora-webrtc-offer',{toUserId:activeFriend.id,payload:offer});
  $('hangup').classList.remove('hidden');if(video)$('videoArea').classList.remove('hidden');
  status('callStatus',activeFriend.username+' aranıyor...');
 }catch(e){status('callStatus','Mikrofon/kamera açılamadı: '+e.message);endCall()}
}
$('audioCall').onclick=()=>startCall(false);$('videoCall').onclick=()=>startCall(true);
$('acceptCall').onclick=async()=>{
 try{
  if(!pendingOffer||!pendingCallFromId)return;
  const video=pendingOffer.sdp?.includes('m=video');pendingIce=[];
  localStream=await getMedia(video);$('localVideo').srcObject=localStream;
  makePeer();await peer.setRemoteDescription(new RTCSessionDescription(pendingOffer));await flushIce();
  const answer=await peer.createAnswer();await peer.setLocalDescription(answer);
  socket.emit('nexora-webrtc-answer',{payload:answer});
  pendingOffer=null;pendingCallFromId=null;$('incoming').classList.add('hidden');
  $('hangup').classList.remove('hidden');if(video)$('videoArea').classList.remove('hidden');
  status('callStatus','Arama bağlanıyor...');
 }catch(e){status('callStatus','Arama kabul edilemedi: '+e.message);endCall()}
};
$('rejectCall').onclick=()=>{$('incoming').classList.add('hidden');pendingOffer=null;pendingCallFromId=null;socket?.emit('nexora-call-reject',{});status('callStatus','Arama reddedildi.')};
$('hangup').onclick=()=>{socket?.emit('nexora-call-end',{});endCall()};
function endCall(){
 peer?.close();peer=null;localStream?.getTracks().forEach(t=>t.stop());localStream=null;
 pendingOffer=null;pendingCallFromId=null;pendingIce=[];
 $('localVideo').srcObject=null;$('remoteVideo').srcObject=null;
 $('incoming').classList.add('hidden');$('videoArea').classList.add('hidden');$('hangup').classList.add('hidden');
}
"""
app = app[:rtc_start] + new_rtc + app[rtc_end:]

# Ensure controls start disabled and follow socket reconnect state.
app = replace_once(
    app,
    "socket.on('connect',()=>status('account','🟢 '+me.username+' · bağlı'));socket.on('connect_error'",
    "socket.on('connect',()=>{status('account','🟢 '+me.username+' · bağlı');updateChatAvailability()});socket.on('connect_error'",
    "Socket bağlantısı kontrolü"
)
app = replace_once(
    app,
    "socket.on('disconnect',()=>status('account','🔴 Bağlantı kesildi'));",
    "socket.on('disconnect',()=>{status('account','🔴 Bağlantı kesildi');updateChatAvailability()});",
    "Socket kopunca sohbet kilidi"
)

# HTML: calls are direct friend-to-friend and do not require joining a room.
html = html.replace(
    "Önce aynı oda içinde olun. Mikrofon/kamera izni gerekir.",
    "Çevrimiçi arkadaşını seçip doğrudan ara. Mikrofon/kamera izni gerekir."
)

# Write only after all expected replacements succeeded.
server_path.write_text(server, encoding="utf-8")
app_path.write_text(app, encoding="utf-8")
html_path.write_text(html, encoding="utf-8")

print("NEXORA güncellemesi uygulandı.")
print("Güncellenenler: server.js, public/app.js, public/index.html")
print("Yedekler aynı klasörlerde .bak_" + stamp + " uzantısıyla oluşturuldu.")
print("nexora.db ve public/style.css değiştirilmedi.")
print("Sonraki adım: npm start komutuyla başlat ve http://localhost:3000 adresini aç.")
