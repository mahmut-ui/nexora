'use strict';
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e6 });
const PORT = Number(process.env.PORT || 3000);
const DB_FILE = process.env.NEXORA_DB || path.join(__dirname, 'nexora.db');
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'llama3.2';
const SESSION_DAYS = 30;

const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS users (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 user_id TEXT UNIQUE NOT NULL,
 username TEXT NOT NULL COLLATE NOCASE,
 email TEXT NOT NULL COLLATE NOCASE UNIQUE,
 password TEXT NOT NULL,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS sessions (
 token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS friend_requests (
 id INTEGER PRIMARY KEY AUTOINCREMENT, sender_id TEXT NOT NULL, receiver_id TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending', created_at TEXT DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(sender_id, receiver_id)
);
CREATE TABLE IF NOT EXISTS friendships (
 id INTEGER PRIMARY KEY AUTOINCREMENT, user1_id TEXT NOT NULL, user2_id TEXT NOT NULL,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(user1_id, user2_id)
);
CREATE TABLE IF NOT EXISTS messages (
 id INTEGER PRIMARY KEY AUTOINCREMENT, sender_id TEXT NOT NULL, receiver_id TEXT NOT NULL,
 message TEXT NOT NULL, is_read INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS posts (
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, content TEXT NOT NULL DEFAULT '',
 media_url TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS post_likes (
 id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, user_id TEXT NOT NULL,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(post_id, user_id)
);
CREATE TABLE IF NOT EXISTS post_comments (
 id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, user_id TEXT NOT NULL,
 comment TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS chat_rooms (
 code TEXT PRIMARY KEY, owner_id TEXT NOT NULL, is_open INTEGER NOT NULL DEFAULT 1,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS room_messages (
 id INTEGER PRIMARY KEY AUTOINCREMENT, room_code TEXT NOT NULL, user_id TEXT NOT NULL,
 username TEXT NOT NULL, message TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS room_invites (
 id INTEGER PRIMARY KEY AUTOINCREMENT, room_code TEXT NOT NULL, inviter_id TEXT NOT NULL,
 invitee_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
 created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, receiver_id, id);
CREATE INDEX IF NOT EXISTS idx_requests_receiver ON friend_requests(receiver_id, status);
CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(id DESC);
CREATE INDEX IF NOT EXISTS idx_room_messages ON room_messages(room_code,id);
`);
const online = new Map();
const socketUser = new Map();
const roomMembers = new Map(); // code -> Set(socketId)
const socketRoom = new Map();
const callPeer = new Map(); // socketId -> peerSocketId

function fail(res,status,error){ return res.status(status).json({ok:false,error}); }
function newUserId(){ return 'NX-'+crypto.randomBytes(5).toString('hex').toUpperCase(); }
function sha(v){ return crypto.createHash('sha256').update(v).digest('hex'); }
function passwordHash(password,salt=crypto.randomBytes(16).toString('hex')){
 return salt+':'+crypto.scryptSync(password,salt,64).toString('hex');
}
function passwordMatches(password,stored){
 if(!stored||!stored.includes(':')) return false;
 const [salt,hex]=stored.split(':');
 try { const a=crypto.scryptSync(password,salt,64),b=Buffer.from(hex,'hex'); return a.length===b.length&&crypto.timingSafeEqual(a,b); } catch { return false; }
}
function createSession(id){
 const token=crypto.randomBytes(32).toString('base64url');
 db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(sha(token),id,Date.now()+SESSION_DAYS*86400000);
 return token;
}
function userFromToken(token){
 if(!token) return null;
 const hash=sha(token);
 const row=db.prepare(`SELECT u.user_id AS id,u.username,u.email,s.expires_at
 FROM sessions s JOIN users u ON u.user_id=s.user_id WHERE s.token_hash=?`).get(hash);
 if(!row||row.expires_at<Date.now()){ if(row)db.prepare('DELETE FROM sessions WHERE token_hash=?').run(hash); return null; }
 return {id:row.id,username:row.username,email:row.email};
}
function bearer(req){const h=req.get('authorization')||'';return h.startsWith('Bearer ')?h.slice(7):'';}
function auth(req,res,next){const u=userFromToken(bearer(req));if(!u)return fail(res,401,'Oturumun geçersiz veya süresi dolmuş. Yeniden giriş yap.');req.user=u;next();}
function isFriend(a,b){return !!db.prepare('SELECT 1 FROM friendships WHERE (user1_id=? AND user2_id=?) OR (user1_id=? AND user2_id=?)').get(a,b,b,a);}
function safeUser(row){return {id:row.user_id,username:row.username,online:(online.get(row.user_id)?.size||0)>0};}
function emitPresence(id,state){io.emit('nexora-presence',{userId:id,online:state});}
function makeRoomCode(){let code;do{code=String(100000+crypto.randomInt(900000));}while(db.prepare('SELECT 1 FROM chat_rooms WHERE code=? AND is_open=1').get(code));return code;}
function roomJoin(socket,code){
 let members=roomMembers.get(code);
 if(!db.prepare('SELECT 1 FROM chat_rooms WHERE code=? AND is_open=1').get(code)) return false;
 if(!members){members=new Set();roomMembers.set(code,members);}
 if(members.size>=2&&!members.has(socket.id)) return false;
 leaveRoom(socket);
 members.add(socket.id);socketRoom.set(socket.id,code);socket.join('room:'+code);
 socket.emit('nexora-room-joined',{code,otherOnline:members.size>1});
 socket.emit('nexora-room-history',{code,messages:db.prepare('SELECT user_id AS userId,username,message,created_at AS createdAt FROM room_messages WHERE room_code=? ORDER BY id DESC LIMIT 100').all(code).reverse()});
 socket.to('room:'+code).emit('nexora-room-user-joined',{id:socket.user.id,username:socket.user.username});
 return true;
}
function leaveRoom(socket){
 const code=socketRoom.get(socket.id);if(!code)return;
 const members=roomMembers.get(code);
 if(members){members.delete(socket.id);socket.to('room:'+code).emit('nexora-room-user-left',{userId:socket.user?.id});if(!members.size)roomMembers.delete(code);}
 socket.leave('room:'+code);socketRoom.delete(socket.id);
}
app.disable('x-powered-by');
app.use(express.json({limit:'200kb'}));
app.use(express.static(path.join(__dirname,'public')));
app.get('/api/status',(_req,res)=>res.json({ok:true,service:'NEXORA',database:'connected'}));
app.post('/api/register',(req,res)=>{
 try{
  const username=String(req.body.username||'').trim(),email=String(req.body.email||'').trim().toLowerCase(),password=String(req.body.password||'');
  if(!/^[a-zA-Z0-9_.-]{3,24}$/.test(username))return fail(res,400,'Kullanıcı adı 3-24 karakter olmalı.');
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254)return fail(res,400,'Geçerli e-posta gir.');
  if(password.length<8||password.length>128)return fail(res,400,'Şifre 8-128 karakter olmalı.');
  const id=newUserId();db.prepare('INSERT INTO users(user_id,username,email,password) VALUES(?,?,?,?)').run(id,username,email,passwordHash(password));
  res.status(201).json({ok:true,message:'Hesap oluşturuldu.',user:{id,username}});
 }catch(e){if(String(e.code).includes('CONSTRAINT'))return fail(res,409,'Kullanıcı adı veya e-posta kullanılıyor.');console.error(e);return fail(res,500,'Kayıt sırasında sunucu hatası.');}
});
app.post('/api/login',(req,res)=>{
 const login=String(req.body.login||'').trim(),password=String(req.body.password||'');
 if(!login||!password)return fail(res,400,'Kullanıcı adı/e-posta ve şifre gir.');
 const row=db.prepare('SELECT user_id,username,email,password FROM users WHERE lower(username)=lower(?) OR lower(email)=lower(?)').get(login,login);
 if(!row||!passwordMatches(password,row.password))return fail(res,401,'Kullanıcı bilgileri hatalı.');
 res.json({ok:true,token:createSession(row.user_id),user:{id:row.user_id,username:row.username,email:row.email}});
});
app.post('/api/logout',auth,(req,res)=>{db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(bearer(req)));res.json({ok:true});});
app.get('/api/me',auth,(req,res)=>res.json({ok:true,user:{id:req.user.id,username:req.user.username,email:req.user.email}}));
app.get('/api/users/search',auth,(req,res)=>{
 const q=String(req.query.q||'').trim();if(q.length<2)return res.json({ok:true,users:[]});
 const escaped=q.replace(/[\\%_]/g,'\\$&');
 const rows=db.prepare(`SELECT user_id,username FROM users WHERE user_id<>? AND (username LIKE ? ESCAPE '\\' OR lower(email)=lower(?)) ORDER BY username COLLATE NOCASE LIMIT 25`).all(req.user.id,'%'+escaped+'%',q);
 res.json({ok:true,users:rows.map(safeUser)});
});
app.post('/api/friends/request',auth,(req,res)=>{
 const target=String(req.body.userId||'');if(!target||target===req.user.id)return fail(res,400,'Kendine istek gönderemezsin.');
 if(!db.prepare('SELECT 1 FROM users WHERE user_id=?').get(target))return fail(res,404,'Kullanıcı bulunamadı.');
 if(isFriend(req.user.id,target))return fail(res,409,'Zaten arkadaşsınız.');
 const reverse=db.prepare("SELECT id FROM friend_requests WHERE sender_id=? AND receiver_id=? AND status='pending'").get(target,req.user.id);
 if(reverse)return fail(res,409,'Bu kişi sana zaten istek göndermiş. Gelen isteklerden kabul et.');
 try{db.prepare("INSERT INTO friend_requests(sender_id,receiver_id,status) VALUES(?,?,'pending')").run(req.user.id,target);}catch{return fail(res,409,'Bu kişiye zaten istek göndermişsin.');}
 io.to('user:'+target).emit('nexora-friend-request',{from:{id:req.user.id,username:req.user.username}});
 res.json({ok:true,message:'Arkadaşlık isteği gönderildi.'});
});
app.get('/api/friends/requests',auth,(req,res)=>{
 const rows=db.prepare("SELECT r.id,r.created_at,u.user_id,u.username FROM friend_requests r JOIN users u ON u.user_id=r.sender_id WHERE r.receiver_id=? AND r.status='pending' ORDER BY r.id DESC").all(req.user.id);
 res.json({ok:true,requests:rows.map(r=>({id:r.id,user:{id:r.user_id,username:r.username},createdAt:r.created_at}))});
});
app.post('/api/friends/respond',auth,(req,res)=>{
 const id=Number(req.body.requestId),action=req.body.action;if(!Number.isInteger(id)||!['accept','reject'].includes(action))return fail(res,400,'İstek bilgisi geçersiz.');
 const r=db.prepare("SELECT * FROM friend_requests WHERE id=? AND receiver_id=? AND status='pending'").get(id,req.user.id);if(!r)return fail(res,404,'Bekleyen istek bulunamadı.');
 db.transaction(()=>{db.prepare('UPDATE friend_requests SET status=? WHERE id=?').run(action==='accept'?'accepted':'rejected',id);if(action==='accept'){const [a,b]=[r.sender_id,r.receiver_id].sort();db.prepare('INSERT OR IGNORE INTO friendships(user1_id,user2_id) VALUES(?,?)').run(a,b);}})();
 if(action==='accept')io.to('user:'+r.sender_id).emit('nexora-friend-accepted',{id:req.user.id,username:req.user.username});
 res.json({ok:true,message:action==='accept'?'Arkadaşlık isteği kabul edildi.':'İstek reddedildi.'});
});
app.get('/api/friends',auth,(req,res)=>{
 const rows=db.prepare('SELECT u.user_id,u.username FROM friendships f JOIN users u ON u.user_id=CASE WHEN f.user1_id=? THEN f.user2_id ELSE f.user1_id END WHERE f.user1_id=? OR f.user2_id=? ORDER BY u.username COLLATE NOCASE').all(req.user.id,req.user.id,req.user.id);
 res.json({ok:true,friends:rows.map(safeUser)});
});
app.get('/api/messages/:userId',auth,(req,res)=>{
 const other=String(req.params.userId);if(!isFriend(req.user.id,other))return fail(res,403,'Mesajlaşmak için önce arkadaş olmalısınız.');if(!(online.get(other)?.size))return fail(res,409,'Arkadaşın çevrimdışı. Sohbet için çevrimiçi olmasını bekle.');
 const rows=db.prepare('SELECT id,sender_id AS senderId,receiver_id AS receiverId,message,is_read AS isRead,created_at AS createdAt FROM messages WHERE (sender_id=? AND receiver_id=?) OR (sender_id=? AND receiver_id=?) ORDER BY id DESC LIMIT 200').all(req.user.id,other,other,req.user.id).reverse();
 db.prepare('UPDATE messages SET is_read=1 WHERE sender_id=? AND receiver_id=?').run(other,req.user.id);res.json({ok:true,messages:rows});
});
app.get('/api/posts',auth,(req,res)=>{
 const rows=db.prepare('SELECT p.id,p.user_id AS userId,u.username,p.content,p.media_url AS mediaUrl,p.created_at AS createdAt,(SELECT COUNT(*) FROM post_likes l WHERE l.post_id=p.id) AS likes,(SELECT COUNT(*) FROM post_comments c WHERE c.post_id=p.id) AS comments,EXISTS(SELECT 1 FROM post_likes l WHERE l.post_id=p.id AND l.user_id=?) AS liked FROM posts p JOIN users u ON u.user_id=p.user_id ORDER BY p.id DESC LIMIT 60').all(req.user.id);res.json({ok:true,posts:rows});
});
app.post('/api/posts',auth,(req,res)=>{
 const content=String(req.body.content||'').trim();let mediaUrl=String(req.body.mediaUrl||'').trim()||null;
 if(!content&&!mediaUrl)return fail(res,400,'Gönderi metni veya medya bağlantısı ekle.');
 if(content.length>3000||(mediaUrl&&mediaUrl.length>2000))return fail(res,400,'Gönderi çok uzun.');
 if(mediaUrl){try{if(new URL(mediaUrl).protocol!=='https:')return fail(res,400,'Medya bağlantısı HTTPS olmalı.');}catch{return fail(res,400,'Medya bağlantısı geçersiz.');}}
 const r=db.prepare('INSERT INTO posts(user_id,content,media_url) VALUES(?,?,?)').run(req.user.id,content,mediaUrl);res.status(201).json({ok:true,postId:r.lastInsertRowid});
});
app.post('/api/posts/:id/like',auth,(req,res)=>{
 const id=Number(req.params.id);if(!db.prepare('SELECT 1 FROM posts WHERE id=?').get(id))return fail(res,404,'Gönderi bulunamadı.');
 const found=db.prepare('SELECT 1 FROM post_likes WHERE post_id=? AND user_id=?').get(id,req.user.id);
 if(found)db.prepare('DELETE FROM post_likes WHERE post_id=? AND user_id=?').run(id,req.user.id);else db.prepare('INSERT OR IGNORE INTO post_likes(post_id,user_id) VALUES(?,?)').run(id,req.user.id);
 res.json({ok:true,liked:!found});
});
app.get('/api/posts/:id/comments',auth,(req,res)=>{
 const rows=db.prepare('SELECT c.id,c.comment,c.created_at AS createdAt,u.user_id AS userId,u.username FROM post_comments c JOIN users u ON u.user_id=c.user_id WHERE c.post_id=? ORDER BY c.id LIMIT 100').all(Number(req.params.id));res.json({ok:true,comments:rows});
});
app.post('/api/posts/:id/comments',auth,(req,res)=>{
 const id=Number(req.params.id),comment=String(req.body.comment||'').trim();if(!db.prepare('SELECT 1 FROM posts WHERE id=?').get(id))return fail(res,404,'Gönderi bulunamadı.');
 if(!comment||comment.length>1000)return fail(res,400,'Yorum 1-1000 karakter olmalı.');
 const r=db.prepare('INSERT INTO post_comments(post_id,user_id,comment) VALUES(?,?,?)').run(id,req.user.id,comment);res.status(201).json({ok:true,commentId:r.lastInsertRowid});
});
app.delete('/api/posts/:id',auth,(req,res)=>{
 const id=Number(req.params.id),p=db.prepare('SELECT user_id FROM posts WHERE id=?').get(id);if(!p)return fail(res,404,'Gönderi bulunamadı.');
 if(p.user_id!==req.user.id)return fail(res,403,'Yalnızca kendi gönderini silebilirsin.');
 db.transaction(()=>{db.prepare('DELETE FROM post_comments WHERE post_id=?').run(id);db.prepare('DELETE FROM post_likes WHERE post_id=?').run(id);db.prepare('DELETE FROM posts WHERE id=?').run(id);})();res.json({ok:true});
});
app.post('/api/ai',auth,async(req,res)=>{
 const prompt=String(req.body.prompt||'').trim();if(!prompt||prompt.length>4000)return fail(res,400,'Mesaj 1-4000 karakter olmalı.');
 try{const r=await fetch(OLLAMA_URL+'/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:OLLAMA_MODEL,stream:false,messages:[{role:'user',content:prompt}]}),signal:AbortSignal.timeout(60000)});
 if(!r.ok)return fail(res,502,'Ollama yanıt vermedi.');const data=await r.json();res.json({ok:true,answer:data.message?.content||'Yanıt alınamadı.'});
 }catch{return fail(res,502,'Ollama bağlantısı kurulamadı. Sunucunun çalıştığı bilgisayarda Ollama açık olmalı.');}
});
io.use((socket,next)=>{const user=userFromToken(socket.handshake.auth?.token);if(!user)return next(new Error('Oturum doğrulanamadı. Yeniden giriş yap.'));socket.user=user;next();});
io.on('connection',socket=>{
 const me=socket.user;socketUser.set(socket.id,me.id);socket.join('user:'+me.id);
 if(!online.has(me.id))online.set(me.id,new Set());online.get(me.id).add(socket.id);emitPresence(me.id,true);
 socket.emit('nexora-registered',{id:me.id,name:me.username});
 socket.on('nexora-direct-message',data=>{
  const receiver=String(data?.receiverId||''),message=String(data?.message||'').trim();
  if(!receiver||!message||message.length>4000)return socket.emit('nexora-error',{message:'Mesaj 1-4000 karakter olmalı.'});
  if(!isFriend(me.id,receiver))return socket.emit('nexora-error',{message:'Yalnızca arkadaşlarına mesaj gönderebilirsin.'});
  if(!(online.get(receiver)?.size))return socket.emit('nexora-error',{message:'Arkadaşın çevrimdışı. Çevrimiçiyken mesaj gönderebilirsin.'});
  const r=db.prepare('INSERT INTO messages(sender_id,receiver_id,message) VALUES(?,?,?)').run(me.id,receiver,message);
  const saved={id:r.lastInsertRowid,senderId:me.id,receiverId:receiver,message,createdAt:new Date().toISOString()};
  io.to('user:'+receiver).emit('nexora-direct-message',saved);socket.emit('nexora-direct-message-sent',saved);
 });
 socket.on('nexora-typing',d=>{const receiver=String(d?.receiverId||'');if(isFriend(me.id,receiver))io.to('user:'+receiver).emit('nexora-typing',{userId:me.id,typing:!!d.typing});});
 socket.on('nexora-room-create',()=>{
  leaveRoom(socket);const code=makeRoomCode();db.prepare('INSERT INTO chat_rooms(code,owner_id) VALUES(?,?)').run(code,me.id);
  roomMembers.set(code,new Set());roomJoin(socket,code);socket.emit('nexora-room-created',{code});
 });
 socket.on('nexora-room-join',d=>{
  const code=String(d?.code||'').trim();if(!/^\\d{6}$/.test(code)||!roomJoin(socket,code))socket.emit('nexora-error',{message:'Oda bulunamadı veya oda dolu.'});
 });
 socket.on('nexora-room-message',d=>{
  const code=socketRoom.get(socket.id),message=String(d?.message||'').trim();if(!code||!message||message.length>2000)return;
  const r=db.prepare('INSERT INTO room_messages(room_code,user_id,username,message) VALUES(?,?,?,?)').run(code,me.id,me.username,message);
  io.to('room:'+code).emit('nexora-room-message',{id:r.lastInsertRowid,userId:me.id,username:me.username,message,createdAt:new Date().toISOString()});
 });

 socket.on('nexora-room-leave',()=>leaveRoom(socket));
 socket.on('nexora-room-invite',d=>{
  const code=String(d?.code||socketRoom.get(socket.id)||'').trim();
  const invitee=String(d?.userId||'');
  if(!code||!invitee||!isFriend(me.id,invitee)||socketRoom.get(socket.id)!==code){
   socket.emit('nexora-error',{message:'Oda daveti gönderilemedi. Arkadaşını ve oda bağlantını kontrol et.'});return;
  }
  const room=db.prepare('SELECT owner_id,is_open FROM chat_rooms WHERE code=?').get(code);
  if(!room||!room.is_open){socket.emit('nexora-error',{message:'Oda artık açık değil.'});return;}
  db.prepare("INSERT INTO room_invites(room_code,inviter_id,invitee_id,status) VALUES(?,?,?,'pending')").run(code,me.id,invitee);
  io.to('user:'+invitee).emit('nexora-room-invitation',{code,from:{id:me.id,username:me.username}});
  socket.emit('nexora-room-invite-sent',{code,userId:invitee});
 });
 socket.on('nexora-room-invite-accept',d=>{
  const code=String(d?.code||'').trim();
  const invite=db.prepare("SELECT inviter_id FROM room_invites WHERE room_code=? AND invitee_id=? AND status='pending' ORDER BY id DESC LIMIT 1").get(code,me.id);
  if(!invite||!isFriend(me.id,invite.inviter_id)){socket.emit('nexora-error',{message:'Geçerli oda daveti bulunamadı.'});return;}
  const members=roomMembers.get(code);
  if(!members||members.size>=2){socket.emit('nexora-error',{message:'Oda dolu veya artık açık değil.'});return;}
  db.prepare("UPDATE room_invites SET status='accepted' WHERE room_code=? AND invitee_id=? AND status='pending'").run(code,me.id);
  if(roomJoin(socket,code)){
   io.to('user:'+invite.inviter_id).emit('nexora-room-invite-accepted',{user:{id:me.id,username:me.username},code});
  }else socket.emit('nexora-error',{message:'Odaya katılınamadı.'});
 });
 // WebRTC sinyalleri yalnızca arkadaş olan iki çevrimiçi kullanıcı arasında aktarılır.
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
  leaveRoom(socket);
  const set=online.get(me.id);if(set){set.delete(socket.id);if(!set.size){online.delete(me.id);emitPresence(me.id,false);}}
  socketUser.delete(socket.id);
 });

 socket.on('nexora-room-search', d => {
    const code = socketRoom.get(socket.id);
    const q = String(d?.query || '').trim().slice(0, 100);

    if (!code || !q) return;

    const rows = db.prepare(`
        SELECT username, message, created_at AS createdAt
        FROM room_messages
        WHERE room_code = ?
        AND instr(lower(message), lower(?)) > 0
        ORDER BY id DESC
        LIMIT 50
    `).all(code, q);

    socket.emit('nexora-room-search-results', {
        query: q,
        messages: rows.reverse()
    });
});
 });
app.use((err,_req,res,_next)=>{console.error(err);if(!res.headersSent)res.status(500).json({ok:false,error:'Sunucu hatası oluştu.'});});
server.listen(PORT,()=>console.log(`NEXORA hazır: http://localhost:${PORT}\\nVeritabanı: ${DB_FILE}`));
function shutdown(){server.close(()=>{try{db.close();}catch{}process.exit(0);});}
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
