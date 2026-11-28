const $=id=>document.getElementById(id);
let token=localStorage.getItem('nexora_token')||'',me=null,socket=null,friends=[],activeFriend=null,roomCode='',peer=null,localStream=null,pendingOffer=null,pendingIce=[],pendingRoomFriend=null,pendingCallFromId=null;
const api=async(url,opts={})=>{const r=await fetch(url,{...opts,headers:{'Content-Type':'application/json','Authorization':'Bearer '+token,...(opts.headers||{})}});let d={};try{d=await r.json()}catch{}if(!r.ok||d.ok===false)throw Error(d.error||'İstek başarısız.');return d};
const status=(id,msg)=>$(id).textContent=msg||'';
function showAuth(reg){$('loginForm').classList.toggle('hidden',reg);$('registerForm').classList.toggle('hidden',!reg);$('tabLogin').classList.toggle('secondary',reg);$('tabRegister').classList.toggle('secondary',!reg);status('authStatus','')}
$('tabLogin').onclick=()=>showAuth(false);$('tabRegister').onclick=()=>showAuth(true);
$('registerBtn').onclick=async()=>{try{await api('/api/register',{method:'POST',headers:{Authorization:''},body:JSON.stringify({username:$('regName').value.trim(),email:$('regEmail').value.trim(),password:$('regPass').value})});$('loginName').value=$('regName').value.trim();$('loginPass').value=$('regPass').value;showAuth(false);status('authStatus','Hesap oluşturuldu. Şimdi giriş yap.')}catch(e){status('authStatus',e.message)}};
$('loginBtn').onclick=login;$('loginPass').onkeydown=e=>{if(e.key==='Enter')login()};
async function login(){try{status('authStatus','Giriş yapılıyor...');const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({login:$('loginName').value.trim(),password:$('loginPass').value})});const d=await r.json();if(!r.ok||!d.ok)throw Error(d.error||'Giriş başarısız.');token=d.token;localStorage.setItem('nexora_token',token);await startApp(d.user)}catch(e){status('authStatus',e.message)}}
async function startApp(user){me=user;$('authPanel').classList.add('hidden');$('app').classList.remove('hidden');$('myName').textContent=user.username;$('myId').textContent='NEXORA numaran: '+user.id;$('account').textContent='🟢 '+user.username;showSection('me');connectSocket();await Promise.all([loadFriends(),loadRequests(),loadPosts()])}
function showSection(name){
 document.querySelectorAll('[data-section]').forEach(x=>x.classList.toggle('hidden',x.dataset.section!==name));
 document.querySelectorAll('[data-view]').forEach(x=>x.classList.toggle('active',x.dataset.view===name));
 $('app').classList.toggle('chat-mode',name==='chat');
 if(name==='chat') setTimeout(()=>$('dmText')?.focus(),80);
}
document.querySelectorAll('[data-view]').forEach(b=>b.addEventListener('click',()=>showSection(b.dataset.view)));
$('backFromChat').onclick=()=>showSection('friends');
function connectSocket(){socket?.disconnect();socket=io({auth:{token}});socket.on('connect',()=>{status('account','🟢 '+me.username+' · bağlı');updateChatAvailability()});socket.on('connect_error',e=>status('account','🔴 '+e.message));socket.on('disconnect',()=>{status('account','🔴 Bağlantı kesildi');updateChatAvailability()});
socket.on('nexora-error',d=>{status('roomStatus',d.message);status('chatTitle',d.message)});
socket.on('nexora-presence',d=>{const f=friends.find(x=>x.id===d.userId);if(f){f.online=d.online;renderFriends();if(activeFriend?.id===d.userId){activeFriend.online=d.online;updateChatAvailability();if(!d.online)status('chatFriendHint',f.username+' çevrimdışı oldu. Mesajlaşma ve arama kapatıldı.');else status('chatFriendHint',f.username+' çevrimiçi. Sohbet edebilirsin.')}}});
socket.on('nexora-friend-request',loadRequests);socket.on('nexora-friend-accepted',()=>{loadFriends();loadRequests()});
socket.on('nexora-direct-message',m=>{if(activeFriend&&m.senderId===activeFriend.id)appendDM(m,false)});
socket.on('nexora-direct-message-sent',m=>{if(activeFriend&&m.receiverId===activeFriend.id)appendDM(m,true)});
socket.on('nexora-typing',d=>{if(activeFriend&&d.userId===activeFriend.id)status('typing',d.typing?activeFriend.username+' yazıyor...':'')});
socket.on('nexora-room-created',d=>{enterRoom(d.code);if(pendingRoomFriend){socket.emit('nexora-room-invite',{userId:pendingRoomFriend.id,code:d.code});status('roomStatus',pendingRoomFriend.username+' için oda daveti gönderildi. Kod: '+d.code);pendingRoomFriend=null;}});
 socket.on('nexora-room-joined',d=>enterRoom(d.code));
socket.on('nexora-room-history',d=>{if(d.code!==roomCode)return;$('roomMessages').replaceChildren();d.messages.forEach(m=>addRoomMessage(m.username,m.message,m.userId===me.id))});
socket.on('nexora-room-user-joined',d=>status('roomStatus',d.username+' odaya katıldı.'));
socket.on('nexora-room-user-left',()=>status('roomStatus','Diğer katılımcı odadan ayrıldı.'));
socket.on('nexora-room-message',d=>addRoomMessage(d.username,d.message,d.userId===me.id));
socket.on('nexora-room-search-results',d=>{const box=$('roomSearchResults');box.replaceChildren();if(!d.messages.length){box.textContent='Eşleşme bulunamadı.';return}d.messages.forEach(m=>{const p=document.createElement('p');p.className='small';p.textContent=m.username+': '+m.message;box.append(p)})});
socket.on('nexora-room-invitation',showRoomInvite);socket.on('nexora-room-invite-accepted',d=>status('roomStatus',d.user.username+' daveti kabul etti ve odaya katıldı.'));
socket.on('nexora-webrtc-offer',d=>{pendingOffer=d.payload;pendingCallFromId=d.fromId;const caller=friends.find(x=>x.id===d.fromId);if(caller){activeFriend=caller;showSection('chat');$('chatFriendSelect').value=caller.id;$('chatTitle').textContent='Arama: '+caller.username;updateChatAvailability()}$('incomingText').textContent=(d.fromName||'Arkadaşın')+' arıyor.';$('incoming').classList.remove('hidden')});
socket.on('nexora-webrtc-answer',async d=>{if(peer){await peer.setRemoteDescription(new RTCSessionDescription(d.payload));await flushIce();status('callStatus','Arama bağlandı.')}});
socket.on('nexora-webrtc-ice',async d=>{if(!d?.payload)return;if(peer?.remoteDescription){try{await peer.addIceCandidate(new RTCIceCandidate(d.payload))}catch{}}else pendingIce.push(d.payload)});
socket.on('nexora-call-reject',()=>{status('callStatus','Arama reddedildi.');endCall()});socket.on('nexora-call-end',()=>{status('callStatus','Arama sona erdi.');endCall()});}
async function loadFriends(){try{friends=(await api('/api/friends')).friends;renderFriends()}catch(e){$('friends').textContent=e.message}}
function renderFriends(){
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
}
async function startFriendRoom(f){
 if(!socket?.connected){status('roomStatus','Sunucu bağlantısı yok. Biraz bekleyip tekrar dene.');return}
 pendingRoomFriend=f;showSection('chat');status('roomStatus',f.username+' için oda oluşturuluyor...');socket.emit('nexora-room-create');
}
$('chatFriendSelect').onchange=()=>{const f=friends.find(x=>x.id===$('chatFriendSelect').value);if(f)openDM(f)};
$('friendFilter').oninput=renderFriends;
$('searchBtn').onclick=searchUsers;$('userQuery').onkeydown=e=>{if(e.key==='Enter')searchUsers()};
async function searchUsers(){const q=$('userQuery').value.trim();if(q.length<2)return status('searchStatus','En az 2 karakter yaz.');$('searchResults').replaceChildren();try{const d=await api('/api/users/search?q='+encodeURIComponent(q));if(!d.users.length){$('searchResults').textContent='Kullanıcı bulunamadı.';return}d.users.forEach(u=>{const c=document.createElement('div');c.className='card row';const t=document.createElement('span');t.textContent=u.username+' · '+u.id;const b=document.createElement('button');b.textContent=friends.some(f=>f.id===u.id)?'Arkadaşınız':'İstek Gönder';b.disabled=friends.some(f=>f.id===u.id);b.onclick=async()=>{try{const x=await api('/api/friends/request',{method:'POST',body:JSON.stringify({userId:u.id})});status('searchStatus',x.message);b.disabled=true;b.textContent='Gönderildi'}catch(e){status('searchStatus',e.message)}};c.append(t,b);$('searchResults').append(c)})}catch(e){status('searchStatus',e.message)}}
async function loadRequests(){try{const d=await api('/api/friends/requests'),box=$('requests');box.replaceChildren();if(!d.requests.length){box.textContent='Bekleyen istek yok.';return}d.requests.forEach(r=>{const c=document.createElement('div');c.className='card';const t=document.createElement('p');t.textContent=r.user.username+' arkadaş olmak istiyor.';const a=document.createElement('button');a.className='success';a.textContent='Kabul Et';a.onclick=()=>respond(r.id,'accept',c);const x=document.createElement('button');x.className='danger';x.textContent='Reddet';x.onclick=()=>respond(r.id,'reject',c);c.append(t,a,x);box.append(c)})}catch(e){$('requests').textContent=e.message}}
async function respond(id,action,card){try{await api('/api/friends/respond',{method:'POST',body:JSON.stringify({requestId:id,action})});card.remove();await Promise.all([loadFriends(),loadRequests()])}catch(e){status('searchStatus',e.message)}}
async function openDM(f){if(!f?.online){status('chatFriendHint','Bu arkadaş çevrimdışı. Çevrimiçi olduğunda sohbet açabilirsin.');showSection('chat');activeFriend=f||null;updateChatAvailability();return}activeFriend=f;showSection('chat');if($('chatFriendSelect'))$('chatFriendSelect').value=f.id;updateChatAvailability();$('messages').replaceChildren();try{const d=await api('/api/messages/'+encodeURIComponent(f.id));d.messages.forEach(m=>appendDM(m,m.senderId===me.id));if(!d.messages.length)$('messages').textContent='Henüz mesaj yok.'}catch(e){$('messages').textContent=e.message;updateChatAvailability()}}
function appendDM(m,mine){const box=$('messages');if(m.id&&box.querySelector('[data-mid="'+m.id+'"]'))return;const el=document.createElement('div');el.className='bubble'+(mine?' mine':'');if(m.id)el.dataset.mid=m.id;const t=document.createElement('div');t.textContent=m.message;const meta=document.createElement('div');meta.className='meta';meta.textContent=(mine?'Sen':activeFriend?.username||'Arkadaş')+' · '+new Date(m.createdAt||Date.now()).toLocaleString('tr-TR');el.append(t,meta);box.append(el);box.scrollTop=box.scrollHeight}
$('dmForm').onsubmit=e=>{e.preventDefault();const m=$('dmText').value.trim();if(m&&activeFriend?.online&&socket?.connected){socket.emit('nexora-direct-message',{receiverId:activeFriend.id,message:m});$('dmText').value=''}else status('chatFriendHint','Mesaj göndermek için arkadaşının çevrimiçi olması gerekir.');};
let typingTimer;$('dmText').oninput=()=>{if(activeFriend?.online&&socket?.connected){socket.emit('nexora-typing',{receiverId:activeFriend.id,typing:true});clearTimeout(typingTimer);typingTimer=setTimeout(()=>socket.emit('nexora-typing',{receiverId:activeFriend.id,typing:false}),800)}};
function enterRoom(code){roomCode=code;$('roomCode').value=code;status('roomStatus','Oda kodun: '+code+' — arkadaşınla paylaş.');$('roomText').disabled=false;$('roomSend').disabled=false;$('leaveRoom').disabled=false;$('inviteFriend').disabled=false;$('roomMessages').replaceChildren()}
$('createRoom').onclick=()=>{if(!socket?.connected)return status('roomStatus','Sunucu bağlantısı yok.');pendingRoomFriend=null;socket.emit('nexora-room-create');status('roomStatus','Yeni oda oluşturuluyor...')};$('joinRoom').onclick=()=>socket.emit('nexora-room-join',{code:$('roomCode').value.trim()});
$('roomForm').onsubmit=e=>{e.preventDefault();const m=$('roomText').value.trim();if(m&&roomCode){socket.emit('nexora-room-message',{message:m});$('roomText').value=''}};
function addRoomMessage(name,msg,mine){const b=$('roomMessages'),x=document.createElement('div');x.className='bubble'+(mine?' mine':'');const n=document.createElement('strong');n.textContent=name;const p=document.createElement('div');p.textContent=msg;x.append(n,p);b.append(x);b.scrollTop=b.scrollHeight}
$('roomSearchBtn').onclick=()=>{if(!roomCode)return status('roomStatus','Önce odaya katıl.');socket.emit('nexora-room-search',{query:$('roomSearch').value.trim()})};
$('leaveRoom').onclick=()=>{socket.emit('nexora-room-leave');roomCode='';$('roomText').disabled=true;$('roomSend').disabled=true;$('leaveRoom').disabled=true;$('inviteFriend').disabled=true;status('roomStatus','Odadan ayrıldın.')};
$('inviteFriend').onclick=()=>{if(!friends.length)return status('roomStatus','Önce arkadaş ekle.');const f=friends.find(x=>x.id===activeFriend?.id)||friends[0];socket.emit('nexora-room-invite',{userId:f.id});status('roomStatus',f.username+' için davet gönderildi.')};
function showRoomInvite(d){const b=$('roomInvite');b.classList.remove('hidden');b.replaceChildren();const p=document.createElement('p');p.textContent=d.from.username+' seni '+d.code+' kodlu odaya davet etti.';const a=document.createElement('button');a.textContent='Kabul Et ve Odaya Katıl';a.onclick=()=>{socket.emit('nexora-room-invite-accept',{code:d.code});b.classList.add('hidden')};const x=document.createElement('button');x.className='secondary';x.textContent='Kapat';x.onclick=()=>b.classList.add('hidden');b.append(p,a,x)}
$('publishPost').onclick=async()=>{try{await api('/api/posts',{method:'POST',body:JSON.stringify({content:$('postText').value.trim(),mediaUrl:$('postUrl').value.trim()})});$('postText').value='';$('postUrl').value='';status('postStatus','Paylaşıldı.');loadPosts()}catch(e){status('postStatus',e.message)}};
async function loadPosts(){try{const d=await api('/api/posts'),box=$('posts');box.replaceChildren();if(!d.posts.length){box.textContent='Henüz gönderi yok.';return}d.posts.forEach(p=>{const c=document.createElement('article');c.className='card';const h=document.createElement('strong');h.textContent=p.username;const t=document.createElement('p');t.textContent=p.content;c.append(h,t);if(p.mediaUrl){const a=document.createElement('a');a.href=p.mediaUrl;a.target='_blank';a.rel='noopener noreferrer';a.textContent='Medya bağlantısını aç';c.append(a)}const like=document.createElement('button');like.textContent=(p.liked?'♥':'♡')+' Beğen ('+p.likes+')';like.onclick=async()=>{await api('/api/posts/'+p.id+'/like',{method:'POST'});loadPosts()};const comment=document.createElement('button');comment.className='secondary';comment.textContent='Yorumlar ('+p.comments+')';comment.onclick=()=>comments(p.id,c);c.append(like,comment);if(p.userId===me.id){const del=document.createElement('button');del.className='danger';del.textContent='Sil';del.onclick=async()=>{if(confirm('Gönderi silinsin mi?')){await api('/api/posts/'+p.id,{method:'DELETE'});loadPosts()}};c.append(del)}box.append(c)})}catch(e){$('posts').textContent=e.message}}
async function comments(id,card){let area=card.querySelector('.comments-area');if(area){area.remove();return}area=document.createElement('div');area.className='comments-area';card.append(area);try{const d=await api('/api/posts/'+id+'/comments');d.comments.forEach(c=>{const p=document.createElement('p');p.textContent=c.username+': '+c.comment;area.append(p)});const f=document.createElement('form');f.className='flex';const i=document.createElement('input');i.maxLength=1000;i.placeholder='Yorum yaz';const b=document.createElement('button');b.textContent='Gönder';f.append(i,b);f.onsubmit=async e=>{e.preventDefault();if(i.value.trim()){await api('/api/posts/'+id+'/comments',{method:'POST',body:JSON.stringify({comment:i.value.trim()})});area.remove();comments(id,card)}};area.append(f)}catch(e){area.textContent=e.message}}
$('askAI').onclick=async()=>{const prompt=$('aiPrompt').value.trim();if(!prompt)return;status('aiStatus','Yanıt hazırlanıyor...');try{const d=await api('/api/ai',{method:'POST',body:JSON.stringify({prompt})});$('aiAnswer').textContent=d.answer;$('aiAnswer').classList.remove('hidden');status('aiStatus','Yanıt hazır.')}catch(e){status('aiStatus',e.message)}};
// Özel arkadaş araması: oda oluşturmak gerekmez.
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
$('logout').onclick=async()=>{try{await api('/api/logout',{method:'POST'})}catch{}localStorage.removeItem('nexora_token');token='';me=null;socket?.disconnect();endCall();$('app').classList.add('hidden');$('authPanel').classList.remove('hidden');$('account').textContent='Oturum kapatıldı';showAuth(false)};
async function boot(){try{const r=await fetch('/api/status');if(!r.ok)throw Error();$('account').textContent='🟢 Sunucu hazır';if(token){const d=await api('/api/me');await startApp(d.user)}}catch{$('account').textContent='🔴 Sunucuya bağlanılamadı';if(token){localStorage.removeItem('nexora_token');token=''}}}boot();
