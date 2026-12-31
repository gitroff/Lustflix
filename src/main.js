import { openDb } from './db.js';
import { deliveryPayload,filterCaption } from './captions.js';
import { btn,html,clip,number,title,homePanel,catalogPanel,indexPanel,adminPanel,channelsPanel,cancelKeys } from './ui.js';
import { telegram,sleep,isMissingForward } from './telegram.js';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { mkdir,readFile,writeFile,rename,rm,stat } from 'node:fs/promises';
import { resolve } from 'node:path';

const token=process.env.BOT_TOKEN,owner=String(process.env.OWNER_ID??'');
if(!token||!/^\d+$/.test(owner))throw Error('BOT_TOKEN and numeric OWNER_ID are required.');
const api=telegram(token), call=(m,p)=>api.call(m,p);
const dir=resolve(process.env.DATA_DIR??'./data'), path=resolve(dir,'catalog.sqlite');
await mkdir(dir,{recursive:true});
const exists=async p=>stat(p).then(()=>true,()=>false);
async function recover(channel,dest) {
  const c=await call('getChat',{chat_id:channel});
  const doc=c.pinned_message?.document;
  if(!doc||!c.pinned_message.caption?.startsWith('LUSTFLIX BACKUP'))throw Error('No pinned Lustflix backup.');
  const temp=dest+'.restore';
  try{
    await writeFile(temp,await api.download(doc.file_id));
    const check=new DatabaseSync(temp,{readOnly:true});
    try{
      if(check.prepare('PRAGMA integrity_check').get().integrity_check!=='ok'||!check.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='videos'").get())throw Error('Invalid backup.');
    }finally{check.close();}
    await rename(temp,dest);
  }finally{await rm(temp,{force:true});}
}
if(!await exists(path)&&process.env.BACKUP_CHAT_ID){
  try{await recover(process.env.BACKUP_CHAT_ID,path);console.log('Recovered pinned backup.');}
  catch(e){if(e.message==='No pinned Lustflix backup.')console.log('No backup found; starting new database.');else throw e;}
}
const d=openDb(path);
if(process.env.BACKUP_CHAT_ID)d.set('backup',process.env.BACKUP_CHAT_ID);
d.run("UPDATE jobs SET state='paused' WHERE state='running'");
const send=(chat,text,keyboard)=>call('sendMessage',{chat_id:chat,text,...(keyboard?{reply_markup:{inline_keyboard:keyboard}}:{})});
const sessions=new Map(), pending=new Map();
const trim=(s,max)=>Array.from(s).slice(0,max).join('');
const isOwner=id=>String(id)===owner;
const chatId=m=>String(m.chat.id);
const getOrigin=m=>m.forward_origin?.type==='channel'?{chat:String(m.forward_origin.chat.id),title:m.forward_origin.chat.title,mid:m.forward_origin.message_id}:null;
const latestJob=()=>d.get('SELECT * FROM jobs ORDER BY id DESC LIMIT 1');
const countVideos=()=>d.get('SELECT COUNT(*) n FROM videos').n;
const home=user=>homePanel(countVideos(),isOwner(user));
const status=()=>indexPanel(latestJob(),d.get('SELECT count(*) n FROM posts p WHERE NOT EXISTS(SELECT 1 FROM videos v WHERE v.chat=p.chat AND (v.video_mid=p.mid OR v.photo_mid=p.mid))').n);
const hideLinks=()=>d.setting('hide_videonext_links')!=='off';
const adminView=()=>adminPanel({videos:countVideos(),users:d.get('SELECT COUNT(*) n FROM users').n,sources:d.get('SELECT COUNT(*) n FROM sources').n,dump:d.setting('dump'),backup:d.setting('backup'),state:latestJob()?.state,hideLinks:hideLinks()});
const channelView=()=>channelsPanel(d.all('SELECT * FROM sources ORDER BY title'),d.setting('dump'),d.setting('backup'));
async function panel(chat,view,messageId=null){
  const body={chat_id:chat,text:view.text,parse_mode:'HTML',reply_markup:{inline_keyboard:view.keys??[]}};
  if(messageId){
    try{return await call('editMessageText',{...body,message_id:messageId});}
    catch(e){if(/message is not modified/i.test(e.message))return;throw e;}
  }
  return call('sendMessage',body);
}
const inputPanel=(heading,instructions,admin=false)=>({text:title(heading)+'\n\n'+instructions,keys:cancelKeys(admin)});
const searchPanel=()=>inputPanel('🔍 LUSTFLIX  ·  SEARCH','Send a title or keyword.');
const indexPrompt=()=>inputPanel('📥 NEW INDEX','Forward the latest archive post, or send a channel ID, first message ID and last message ID.',true);
const setupPrompt=kind=>inputPanel('📁 CHANNEL SETUP','Forward a post or send the channel ID for the <b>'+html(kind)+'</b> channel.',true);
let worker=null, activeId=null, shutdown=false;
function startWorker(id){
  if(worker)return false;
  activeId=id;
  d.run("UPDATE jobs SET state='running',reason='' WHERE id=?",id);
  worker=(async()=>{
    let cached=0;
    while(!shutdown){
      const j=d.get('SELECT * FROM jobs WHERE id=?',id);
      if(j.state!=='running')break;
      if(j.next>j.last){d.run("UPDATE jobs SET state='complete' WHERE id=?",id);break;}
      let result;
      if(d.get('SELECT 1 FROM posts WHERE chat=? AND mid=?',j.chat,j.next)){
        result='duplicates';
        if(++cached%100===0)await new Promise(resolve=>setImmediate(resolve));
      }
      else try{
        const dump=d.setting('dump');if(!dump||dump===j.chat)throw Error('Configure a separate dump channel.');
        const forwarded=await call('forwardMessage',{chat_id:dump,from_chat_id:j.chat,message_id:j.next,disable_notification:true});
        d.transaction(()=>{
          result=d.ingest(j.chat,j.next,forwarded);
          advance(j,result);
        });
        // Telegram rate limiter schedules the next attempt by dispatch time.
        continue;
      }catch(e){
        if(isMissingForward(e))result='skipped';
        else{
          d.run("UPDATE jobs SET state='paused',errors=errors+1,reason=? WHERE id=?",trim(e.message,200),id);break;
        }
      }
      d.transaction(()=>advance(j,result));
      // Missing forwards are paced by the shared Telegram limiter.
    }
  })().catch(e=>{d.run("UPDATE jobs SET state='paused',errors=errors+1,reason=? WHERE id=?",trim(e.message,200),id);}).finally(()=>{worker=null;activeId=null;});
  return true;
}
function advance(j,result){
  const col=['indexed','duplicates','skipped'].includes(result)?result:null;
  d.run('UPDATE jobs SET next=next+1'+(col?','+col+'='+col+'+1':'')+' WHERE id=?',j.id);
}
function coveredThrough(chat){
  let end=0;
  for(const range of d.all("SELECT first,last FROM jobs WHERE chat=? AND state='complete' ORDER BY first,last",chat)){
    if(range.first>end+1)break;
    end=Math.max(end,range.last);
  }
  return end;
}
function newJob(chat,first,last){
  if(worker||d.get("SELECT 1 FROM jobs WHERE state IN ('running','paused')"))throw Error('Finish or stop the existing job first.');
  if(!Number.isSafeInteger(first)||!Number.isSafeInteger(last)||first<1||last<first)throw Error('Invalid message range.');
  if(!d.setting('dump')||d.setting('dump')===chat)throw Error('Set a separate dump channel first.');
  const id=Number(d.run('INSERT INTO jobs(chat,first,last,next) VALUES(?,?,?,?)',chat,first,last,first).lastInsertRowid);
  startWorker(id);
}
let backupTask=null;
async function backup(){
  if(backupTask)return backupTask;
  backupTask=(async()=>{
    const channel=d.setting('backup');if(!channel)throw Error('Set backup channel first.');
    const temp=resolve(dir,'snapshot.sqlite');
    try{
      await rm(temp,{force:true}); await sqliteBackup(d.db,temp);
      const file=await readFile(temp);
      if(file.length>19*1024*1024)throw Error('Snapshot exceeds the configured 19 MiB recovery limit.');
      const form=new FormData();form.append('chat_id',channel);form.append('caption','LUSTFLIX BACKUP '+new Date().toISOString());form.append('document',new Blob([file]),'lustflix.sqlite');
      const msg=await call('sendDocument',form);
      await call('pinChatMessage',{chat_id:channel,message_id:msg.message_id,disable_notification:true});
      const old=JSON.parse(d.setting('backup_ids')??'[]');
      const ids=[msg.message_id,...old.filter(i=>i!==msg.message_id)];
      d.set('backup_ids',JSON.stringify(ids.slice(0,3)));
      for(const i of ids.slice(3))await call('deleteMessage',{chat_id:channel,message_id:i}).catch(()=>{});
      return msg.message_id;
    }finally{await rm(temp,{force:true});}
  })().finally(()=>backupTask=null);
  return backupTask;
}
async function show(chat,user,direction='first',query='',anchor=0,messageId=null){
  const result=d.browse(query,anchor,direction);
  if(!result.row){
    if(!messageId)await panel(chat,{text:title('🔍 LUSTFLIX')+'\n\nNo matching videos'+(query?' for <b>'+html(clip(filterCaption(query,hideLinks()),100))+'</b>':'')+'.',keys:[[btn('🔍 Search again','search'),btn('🏠 Home','home')]]});
    return;
  }
  const {row}=result;
  const {caption,keys}=catalogPanel(result,query,hideLinks());
  const markup={inline_keyboard:keys};
  const media={type:'photo',media:row.photo_file,caption,parse_mode:'HTML'};
  if(messageId){
    try{await call('editMessageMedia',{chat_id:chat,message_id:messageId,media,reply_markup:markup});}
    catch(e){if(!/message is not modified/i.test(e.message))throw e;}
  }else{
    const msg=await call('sendPhoto',{chat_id:chat,photo:row.photo_file,caption,parse_mode:'HTML',reply_markup:markup});messageId=msg.message_id;
  }
  sessions.set(user,{query,mid:messageId});
}
async function validateChannel(ref){
  const c=await call('getChat',{chat_id:ref});
  if(c.type!=='channel')throw Error('Use a channel.');
  const membership=await call('getChatMember',{chat_id:c.id,user_id:me.id});
  if(!['administrator','creator'].includes(membership.status))throw Error('Make the bot an administrator in that channel.');
  return c;
}
let me=await call('getMe');
async function configure(kind,ref){
  const c=await validateChannel(ref);
  if(kind==='source'){
    if([d.setting('dump'),d.setting('backup')].includes(String(c.id)))throw Error('Choose a separate archive channel.');
    d.run('INSERT INTO sources VALUES(?,?) ON CONFLICT(chat) DO UPDATE SET title=excluded.title',String(c.id),c.title??String(c.id));
  }else{
    if(d.get('SELECT 1 FROM sources WHERE chat=?',String(c.id))||d.setting(kind==='dump'?'backup':'dump')===String(c.id))throw Error('Use separate channels for archive, dump and backup.');
    d.set(kind,c.id);
  }
  return c.title??String(c.id);
}
async function handleMessage(m){
  if(m.chat.type!=='private'||!m.from)return;
  const chat=chatId(m),user=String(m.from.id),admin=isOwner(user);
  d.run('INSERT INTO users VALUES(?,?) ON CONFLICT(id) DO UPDATE SET seen=excluded.seen',user,Date.now());
  const text=m.text??'', [cmd,...args]=text.trim().split(/\s+/), arg=args.join(' ');
  if(cmd==='/start'){pending.delete(user);return panel(chat,home(user));}
  if(['/browse','/latest','/random'].includes(cmd)){pending.delete(user);return show(chat,user,cmd==='/random'?'random':'first');}
  if(cmd==='/search'){if(arg){pending.delete(user);return show(chat,user,'first',arg);}pending.set(user,'search');return panel(chat,searchPanel());}
  if(admin){
    if(cmd==='/admin'||cmd==='/stats'){pending.delete(user);return panel(chat,adminView());}
    if(cmd==='/backup')return send(chat,'Backup saved and pinned: #'+await backup());
    if(cmd==='/restore')return send(chat,'To restore, stop the bot, move the existing data directory aside, set BACKUP_CHAT_ID, then restart. The pinned backup is validated before use.');
    if(['/addchannel','/setdump','/setbackup'].includes(cmd)){
      const kind={'/addchannel':'source','/setdump':'dump','/setbackup':'backup'}[cmd];
      if(arg)return send(chat,'Configured: '+await configure(kind,arg));
      pending.set(user,kind);return panel(chat,setupPrompt(kind));
    }
    if(cmd==='/index'){pending.set(user,'index');return panel(chat,indexPrompt());}
    if(cmd==='/pause'||cmd==='/stopindex'||cmd==='/resume'){await control(cmd==='/pause'?'pause':cmd==='/resume'?'resume':'stop');return panel(chat,status());}
  }
  const action=pending.get(user);
  if(action==='search'&&text){pending.delete(user);return show(chat,user,'first',text);}
  if(admin){
    const origin=getOrigin(m);
    if(['source','dump','backup'].includes(action)){
      const ref=origin?.chat??text; if(!ref)return;
      const title=await configure(action,ref);pending.delete(user);return panel(chat,{text:'✅ <b>Channel configured</b>\n'+html(clip(title,150)),keys:[[btn('‹ Channels','admin:channels')]]});
    }
    if(action==='index'&&!origin){
      const [c,a,b]=text.split(/\s+/);if(!c||!a||!b)return send(chat,'Send: channel ID first ID last ID');
      await configure('source',c);const source=await call('getChat',{chat_id:c});newJob(String(source.id),Number(a),Number(b));pending.delete(user);return panel(chat,status());
    }
    if(origin){
      await configure('source',origin.chat);pending.delete(user);
      const max=coveredThrough(origin.chat);
      const keys=[[btn('Index All (1–'+origin.mid+')','idx:all')]];
      if(max<origin.mid&&max>0)keys.push([btn('Index New ('+(max+1)+'–'+origin.mid+')','idx:new')]);
      const prompt=await panel(chat,{text:'📥 <b>SELECT INDEX RANGE</b>\n\n'+html(clip(origin.title,150))+'\nLatest message: <code>'+number(origin.mid)+'</code>',keys:[...keys,[btn('✖ Cancel','admin:home')]]});
      sessions.set('index:'+user,{...origin,promptMid:prompt.message_id});
      return;
    }
  }
}
async function control(action){
  if(action==='pause'||action==='stop'){
    d.run("UPDATE jobs SET state=? WHERE state IN ('running','paused')",action==='pause'?'paused':'stopped');
  }else if(action==='resume'){
    const j=d.get("SELECT id FROM jobs WHERE state='paused' ORDER BY id DESC LIMIT 1");
    if(!j||!startWorker(j.id))throw Error('No resumable job, or previous worker still stopping.');
  }
}
async function handleCallback(q){
  const user=String(q.from.id),chat=q.message?.chat.id,mid=q.message?.message_id,data=q.data??'';
  await call('answerCallbackQuery',{callback_query_id:q.id}).catch(()=>{});
  if(!chat||q.message.chat.type!=='private')return;
  if(data==='noop')return;
  const textMid=q.message.text?mid:null;
  if(data==='home'){pending.delete(user);return panel(chat,home(user),textMid);}
  if(data==='help')return panel(chat,{text:title('ℹ️ LUSTFLIX  ·  HELP')+'\n\n🎬 Browse or search for videos.\n‹ › Move between catalog entries.\n▶️ Get video delivers the selected file.\n🎲 Random selects a random entry.',keys:[[btn('🏠 Home','home')]]},textMid);
  if(['browse','latest','random'].includes(data)){
    pending.delete(user);
    const session=sessions.get(user);
    const inCard=data==='random'&&session?.mid===mid;
    return show(chat,user,data==='random'?'random':'first',inCard?session.query:'',0,inCard?mid:null);
  }
  if(data==='search'){pending.set(user,'search');return panel(chat,searchPanel(),textMid);}
  if(data.startsWith('nav:')){
    const [,direction,id]=data.split(':'),s=sessions.get(user);
    if(!s||s.mid!==mid)return send(chat,'Catalog session expired. Use /browse or /search.');
    pending.delete(user);return show(chat,user,direction,s.query,Number(id),mid);
  }
  if(data.startsWith('get:')){
    const v=d.get('SELECT * FROM videos WHERE id=?',Number(data.split(':')[1]));
    if(v)return call('copyMessage',deliveryPayload(chat,v,hideLinks()));
    return send(chat,'Video unavailable.');
  }
  if(!isOwner(user))return;
  if(data.startsWith('idx:')){
    const o=sessions.get('index:'+user);if(!o||o.promptMid!==mid)throw Error('Forward the source post again.');
    const first=data==='idx:new'?coveredThrough(o.chat)+1:1;
    newJob(o.chat,first,o.mid);sessions.delete('index:'+user);return panel(chat,status(),textMid);
  }
  if(data==='admin:home'){pending.delete(user);sessions.delete('index:'+user);return panel(chat,adminView(),textMid);}
  if(data==='admin:togglelinks'){d.set('hide_videonext_links',hideLinks()?'off':'on');return panel(chat,adminView(),textMid);}
  if(data==='admin:channels'){pending.delete(user);return panel(chat,channelView(),textMid);}
  if(['admin:source','admin:dump','admin:backupchannel'].includes(data)){
    const kind={'admin:source':'source','admin:dump':'dump','admin:backupchannel':'backup'}[data];
    pending.set(user,kind);return panel(chat,setupPrompt(kind),textMid);
  }
  if(data==='admin:index'){pending.set(user,'index');return panel(chat,indexPrompt(),textMid);}
  if(data==='admin:backup'){
    const id=await backup();
    return panel(chat,{text:title('💾 BACKUP COMPLETE')+'\n\n✅ Snapshot saved and pinned.\nMessage: <code>#'+id+'</code>',keys:[[btn('‹ Admin','admin:home')]]},textMid);
  }
  if(data.startsWith('admin:')){
    const action=data.split(':')[1];
    if(['pause','resume','stop'].includes(action))await control(action);
    if(['status','pause','resume','stop'].includes(action))return panel(chat,status(),textMid);
  }
}
async function handle(u){
  if(u.channel_post){
    const m=u.channel_post,c=chatId(m);
    if(d.get('SELECT 1 FROM sources WHERE chat=?',c))d.transaction(()=>d.ingest(c,m.message_id,m));
  }else if(u.message)await handleMessage(u.message);
  else if(u.callback_query)await handleCallback(u.callback_query);
}
await call('deleteWebhook',{drop_pending_updates:false});
await call('setMyCommands',{commands:[{command:'start',description:'Open catalog'},{command:'browse',description:'Browse videos'},{command:'search',description:'Search by title'},{command:'latest',description:'Latest videos'},{command:'random',description:'Random video'},{command:'admin',description:'Admin controls'}]});
const timer=setInterval(()=>{if(d.setting('backup'))backup().catch(e=>console.error('Backup:',e.message));},6*3600000);timer.unref();
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{shutdown=true;clearInterval(timer);if(activeId)d.run("UPDATE jobs SET state='paused' WHERE id=? AND state='running'",activeId);});
console.log('Lustflix started as @'+me.username);
let offset=Number(d.setting('offset')??0);
while(!shutdown){
  try{
    const updates=await call('getUpdates',{offset,timeout:30,allowed_updates:['message','callback_query','channel_post']});
    for(const u of updates){
      try{await handle(u);}catch(e){console.error('Update failed:',e.message);const c=u.message?.chat?.id??u.callback_query?.message?.chat?.id;if(c&&isOwner(c))await send(c,'⚠ '+trim(e.message,250)).catch(()=>{});}
      offset=u.update_id+1;d.set('offset',offset);
    }
  }catch(e){console.error('Polling:',e.message);await sleep(e.code===429?Math.max(2000,(Number(e.retryAfter)||5)*1000+1000):2000);}
}
await worker;await backupTask;d.db.close();
