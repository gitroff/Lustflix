import { openDb } from './db.js';
import { deliveryManager,validToken,requiredDeliveryChannels,inspectDelivery } from './delivery.js';
import {randomBytes} from 'node:crypto';
import { accessStore,normalizeShortenerBase,buildShortenerTemplate,shortenUrl } from './access.js';
import { btn,html,clip,number,title,indexPanel,adminPanel,channelsPanel,cancelKeys,deliveryPanel,botPanel,forcePanel,usersPanel,userPanel,accessPanel,deliverySetupPanel,shortenerListPanel,shortenerProviderPanel } from './ui.js';
import { telegram,sleep,isMissingForward } from './telegram.js';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { mkdir,readFile,writeFile,rename,rm,stat } from 'node:fs/promises';
import { resolve } from 'node:path';

const token=process.env.BOT_TOKEN,owner=String(process.env.OWNER_ID??'');
if(!token||!/^\d+$/.test(owner))throw Error('BOT_TOKEN and numeric OWNER_ID are required.');
const chatSchedule=new Map();
const api=telegram(token,{chatSchedule}), call=(m,p)=>api.call(m,p);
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
const access=accessStore(d,token);
function pruneAccess(){d.run('DELETE FROM verification_codes WHERE expires<=?',Date.now());d.run('DELETE FROM delivery_usage WHERE day<?',new Date(Date.now()-7*86400000).toISOString().slice(0,10));}
pruneAccess();
if(process.env.BACKUP_CHAT_ID)d.set('backup',process.env.BACKUP_CHAT_ID);
d.run("UPDATE jobs SET state='paused' WHERE state='running'");
const send=(chat,text,keyboard)=>call('sendMessage',{chat_id:chat,text,...(keyboard?{reply_markup:{inline_keyboard:keyboard}}:{})});
const sessions=new Map(), pending=new Map();
let shortenerBase=null,shortenerReplaceId=null;
const trim=(s,max)=>Array.from(s).slice(0,max).join('');
const isOwner=id=>String(id)===owner;
const chatId=m=>String(m.chat.id);
const getOrigin=m=>m.forward_origin?.type==='channel'?{chat:String(m.forward_origin.chat.id),title:m.forward_origin.chat.title,mid:m.forward_origin.message_id}:null;
const latestJob=()=>d.get('SELECT * FROM jobs ORDER BY id DESC LIMIT 1');
const countVideos=()=>d.get('SELECT COUNT(*) n FROM videos').n;
const status=()=>indexPanel(latestJob(),d.get('SELECT count(*) n FROM posts p WHERE NOT EXISTS(SELECT 1 FROM videos v WHERE v.chat=p.chat AND (v.video_mid=p.mid OR v.photo_mid=p.mid))').n);
const hideLinks=()=>d.setting('hide_videonext_links')!=='off';
const adminView=()=>adminPanel({videos:countVideos(),users:d.get('SELECT COUNT(*) n FROM users').n,sources:d.get('SELECT COUNT(*) n FROM sources').n,dump:d.setting('dump'),backup:d.setting('backup'),state:latestJob()?.state,hideLinks:hideLinks(),delivery:delivery.status});
const channelView=()=>channelsPanel(d.all('SELECT * FROM sources ORDER BY title'),d.setting('dump'),d.setting('backup'));
const forceView=()=>forcePanel(d.all('SELECT * FROM force_channels ORDER BY title'));
const usersView=()=>usersPanel(d.all('SELECT u.id,a.banned,a.premium_until FROM users u LEFT JOIN user_access a ON a.user_id=u.id ORDER BY u.seen DESC LIMIT 10'));
const oneUser=id=>userPanel(access.user(id),d.get('SELECT count FROM delivery_usage WHERE user_id=? AND day=?',String(id),new Date().toISOString().slice(0,10))?.count??0,access.mode()==='count'?access.remaining(id):null);
const accessView=()=>accessPanel({enabled:access.enabled(),configured:access.configured(),hours:access.hours(),limit:access.limit(),providerCount:access.providers().length,mode:access.mode(),free:access.free(),grant:access.grant()});
const shortenerView=()=>shortenerListPanel(access.providers(),{hours:access.hours(),mode:access.mode(),free:access.free(),grant:access.grant()});
const providerView=id=>{const list=access.providers(),index=list.findIndex(p=>p.id===Number(id));if(index<0)throw Error('Shortener not found.');return shortenerProviderPanel(list[index],index+1);};
async function panel(chat,view,messageId=null){
  const body={chat_id:chat,text:view.text,parse_mode:'HTML',reply_markup:{inline_keyboard:view.keys??[]}};
  if(messageId){
    try{return await call('editMessageText',{...body,message_id:messageId});}
    catch(e){if(/message is not modified/i.test(e.message))return;throw e;}
  }
  return call('sendMessage',body);
}
const inputPanel=(heading,instructions,admin=false)=>({text:title(heading)+'\n\n'+instructions,keys:cancelKeys(admin)});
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
async function validateChannel(ref){
  const c=await call('getChat',{chat_id:ref});
  if(c.type!=='channel')throw Error('Use a channel.');
  const membership=await call('getChatMember',{chat_id:c.id,user_id:me.id});
  if(!['administrator','creator'].includes(membership.status))throw Error('Make the bot an administrator in that channel.');
  return c;
}
const me=await call('getMe');
const delivery=deliveryManager({d,master:token,mainId:me.id,chatSchedule});
async function requireChannel(ref,provided){
  if(d.get('SELECT COUNT(*) n FROM force_channels').n>=10)throw Error('Maximum 10 required channels.');
  const c=await validateChannel(ref);
  const missing=await delivery.missingChannel(String(c.id));
  if(missing.length)throw Error('Add these delivery bots as admins in the channel first: '+missing.map(x=>'@'+x).join(', '));
  let link=provided||(c.username?'https://t.me/'+c.username:null);
  if(!link){
    const invite=await call('createChatInviteLink',{chat_id:c.id,name:'Lustflix required channel'});
    link=invite.invite_link;
  }
  let u;try{u=new URL(link);}catch{throw Error('Enter a valid Telegram join URL.');}
  if(u.protocol!=='https:'||!['t.me','telegram.me'].includes(u.hostname.toLowerCase())||u.username||u.password||!/^\/(?:\+[A-Za-z0-9_-]+|joinchat\/[A-Za-z0-9_-]+|[A-Za-z0-9_]+)\/?$/.test(u.pathname)||u.search||u.hash)throw Error('Use a Telegram channel username or invite URL.');
  d.run('INSERT INTO force_channels VALUES(?,?,?) ON CONFLICT(chat) DO UPDATE SET title=excluded.title,join_url=excluded.join_url',String(c.id),c.title??String(c.id),u.href);
}
async function configure(kind,ref){
  const c=await validateChannel(ref);
  if(kind==='source'){
    if([d.setting('dump'),d.setting('backup')].includes(String(c.id)))throw Error('Choose a separate archive channel.');
    d.run('INSERT INTO sources VALUES(?,?) ON CONFLICT(chat) DO UPDATE SET title=excluded.title',String(c.id),c.title??String(c.id));
  }else{
    if(d.get('SELECT 1 FROM sources WHERE chat=?',String(c.id))||d.setting(kind==='dump'?'backup':'dump')===String(c.id))throw Error('Use separate channels for archive, dump and backup.');
    d.set(kind,c.id);
    if(kind==='dump')d.set('dump_title',c.title??String(c.id));
  }
  return c.title??String(c.id);
}
let deliverySetup=null, setupTimer=null;
function clearSetup(){
  if(setupTimer)clearTimeout(setupTimer);
  setupTimer=null;deliverySetup=null;
  if(pending.get(owner)==='delivery_setup')pending.delete(owner);
}
function beginSetup(replaceId){
  clearSetup();
  const s={id:randomBytes(5).toString('hex'),replaceId,page:0,token:null,report:null,error:'',mid:null};
  deliverySetup=s;pending.set(owner,'delivery_setup');
  setupTimer=setTimeout(()=>{if(deliverySetup===s)clearSetup();},15*60000);setupTimer.unref();
  return s;
}
const channelSignature=rows=>JSON.stringify(rows.map(c=>[c.chat,c.roles,c.needsPost]));
async function setupView(chat,s,mid=s.mid){
  const current=requiredDeliveryChannels(d);
  if(s.report&&channelSignature(s.report.channels)!==channelSignature(current)){
    s.report=null;s.error='Required channels changed. Run the test again.';
  }
  const channels=s.report?s.report.channels.map(r=>({...r,title:current.find(c=>c.chat===r.chat)?.title??r.title})):current;
  const view=deliverySetupPanel({id:s.id,channels,username:s.report?.me.username,hasToken:!!s.token,tested:!!s.report,passed:!!s.report?.ok,testing:!!s.testing,error:s.error,page:s.page,replace:!!s.replaceId});
  s.page=view.page;
  try{
    const msg=await panel(chat,view,mid);s.mid=msg?.message_id??mid;
  }catch(e){
    if(mid&&/message to edit not found|message can't be edited|message identifier is not specified/i.test(e.message)){
      const msg=await panel(chat,view);s.mid=msg.message_id;
    }else throw e;
  }
}
async function startSetup(chat,replaceId,mid){
  const dump=d.setting('dump');
  if(dump&&!d.setting('dump_title')){
    try{const c=await call('getChat',{chat_id:dump});if(c.title)d.set('dump_title',c.title);}catch{}
  }
  const s=beginSetup(replaceId);return setupView(chat,s,mid);
}
async function handleMessage(m){
  if(m.chat.type!=='private'||!m.from||!isOwner(m.from.id))return;
  const chat=chatId(m),user=String(m.from.id),admin=true;
  const text=m.text??'', [cmd,...args]=text.trim().split(/\s+/), arg=args.join(' ');
  // Never store or echo a token as a search, channel ID, or caption.
  if(pending.get(user)==='delivery_setup'&&deliverySetup&&text&&!cmd.startsWith('/')){
    const s=deliverySetup;
    await call('deleteMessage',{chat_id:chat,message_id:m.message_id}).catch(()=>{});
    if(!validToken(text.trim())){
      s.error='Invalid token format. Send a token from BotFather.';return setupView(chat,s);
    }
    s.token=text.trim();s.report=null;s.error='';pending.delete(user);
    return setupView(chat,s);
  }
  const shortenerMode=pending.get(user);
  if(['shortenerbase','shortenerkey','shortener'].includes(shortenerMode)&&text&&!cmd.startsWith('/')){
    await call('deleteMessage',{chat_id:chat,message_id:m.message_id}).catch(()=>{});
    if(shortenerMode==='shortenerbase'){
      try{shortenerBase=normalizeShortenerBase(text.trim());pending.set(user,'shortenerkey');
        return panel(chat,inputPanel('🔑 SHORTENER · STEP 2/2','Base URL accepted. Now send your API key from the shortener website. The key is encrypted and never displayed.',true));}
      catch{return panel(chat,inputPanel('⚠️ SHORTENER · STEP 1/2','Enter a public HTTPS base URL or API endpoint, e.g. <code>https://short.example</code> or <code>https://short.example/api</code>.',true));}
    }
    if(shortenerMode==='shortenerkey'){
      if(!shortenerBase){pending.set(user,'shortenerbase');return panel(chat,inputPanel('🔗 SHORTENER · STEP 1/2','Send the provider base URL or API endpoint again.',true));}
      try{access.setTemplate(buildShortenerTemplate(shortenerBase,text.trim()),{replaceId:shortenerReplaceId});shortenerBase=null;shortenerReplaceId=null;pending.delete(user);return panel(chat,shortenerView());}
      catch{return panel(chat,inputPanel('⚠️ SHORTENER · STEP 2/2','The API key or generated URL is invalid. Enter the API key again, or cancel to change the base URL.',true));}
    }
    try{access.setTemplate(text.trim(),{replaceId:shortenerReplaceId});shortenerBase=null;shortenerReplaceId=null;pending.delete(user);return panel(chat,shortenerView());}
    catch{return panel(chat,inputPanel('⚠️ SHORTENER API','Invalid template. Enter a public HTTPS API URL containing <code>{url}</code> as the destination placeholder.',true));}
  }
  if(validToken(text.trim())){
    await call('deleteMessage',{chat_id:chat,message_id:m.message_id}).catch(()=>{});
    return panel(chat,{text:'Open Admin → Delivery bot to add or replace a token.',keys:[[btn('🤖 Delivery bot','admin:delivery')]]});
  }
  if(cmd==='/start'||cmd==='/cancel'){shortenerBase=null;shortenerReplaceId=null;clearSetup();pending.delete(user);return panel(chat,adminView());}
  if(cmd==='/delivery'){clearSetup();pending.delete(user);return panel(chat,deliveryPanel(delivery.list()));}
  if(cmd==='/users'){pending.delete(user);return panel(chat,usersView());}
  if(cmd==='/user'&&/^\d{1,16}$/.test(arg)){pending.delete(user);return panel(chat,oneUser(arg));}
  if(cmd==='/monetization'||cmd==='/access'){shortenerBase=null;shortenerReplaceId=null;pending.delete(user);return panel(chat,accessView());}
  if(cmd==='/forcesub'){pending.delete(user);return panel(chat,forceView());}
  const mode=pending.get(user);
  if((['duration','cycleduration','limit','grant','starter','userfind'].includes(mode)||mode?.startsWith('premium:'))&&text&&!cmd.startsWith('/')){
    const n=Number(text.trim());
    if(mode==='userfind'){if(!/^\d{1,16}$/.test(text.trim()))throw Error('Enter a Telegram user ID.');pending.delete(user);return panel(chat,oneUser(text.trim()));}
    if(mode.startsWith('premium:')){const id=mode.slice(8);access.setUser(id,'premium',n);pending.delete(user);return panel(chat,oneUser(id));}
    const settings={duration:['verification_hours',1,720],cycleduration:['verification_hours',1,720],limit:['daily_limit',0,10000],grant:['verification_grant',1,10000],starter:['verification_free',0,1000]};
    const [key,min,max]=settings[mode];
    if(!/^\d+$/.test(text.trim())||!Number.isInteger(n)||n<min||n>max)throw Error('Enter a whole number between '+min+' and '+max+'.');
    if(['grant','starter'].includes(mode)&&!access.canCount())throw Error('Add at least two shorteners first.');
    d.set(key,n);pending.delete(user);return panel(chat,['grant','starter','cycleduration'].includes(mode)?shortenerView():accessView());
  }
  if(mode==='forceadd'&&(!cmd.startsWith('/')||getOrigin(m))){
    const origin=getOrigin(m),[ref,join]=text.split('|').map(x=>x.trim());
    if(!origin&&!ref)throw Error('Forward a channel post or send its ID.');
    await requireChannel(origin?.chat??ref,join);pending.delete(user);return panel(chat,forceView());
  }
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
  if(!chat||q.message.chat.type!=='private'||!isOwner(user))return;
  await call('answerCallbackQuery',{callback_query_id:q.id}).catch(()=>{});
  const textMid=q.message.text?mid:null;
  if(data==='noop')return;
  if(data==='home')return panel(chat,adminView(),textMid);
  if(data.startsWith('idx:')){
    const o=sessions.get('index:'+user);if(!o||o.promptMid!==mid)throw Error('Forward the source post again.');
    const first=data==='idx:new'?coveredThrough(o.chat)+1:1;
    newJob(o.chat,first,o.mid);sessions.delete('index:'+user);return panel(chat,status(),textMid);
  }
  if(data==='admin:home'){shortenerBase=null;shortenerReplaceId=null;clearSetup();pending.delete(user);sessions.delete('index:'+user);return panel(chat,adminView(),textMid);}
  if(data==='admin:delivery'){clearSetup();pending.delete(user);return panel(chat,deliveryPanel(delivery.list()),textMid);}
  if(data.startsWith('admin:bot:')){
    const bot=delivery.list().find(b=>b.id===data.slice(10));if(!bot)throw Error('Delivery bot not found.');return panel(chat,botPanel(bot),textMid);
  }
  if(data==='admin:deliveryset'||data.startsWith('admin:replace:')){
    if(data==='admin:deliveryset'&&delivery.list().length>=30)throw Error('Maximum 30 delivery bots.');
    const id=data.startsWith('admin:replace:')?data.slice(14):null;
    if(id&&!delivery.list().some(b=>b.id===id))throw Error('Delivery bot not found.');
    return startSetup(chat,id,textMid);
  }
  const setupAction=/^admin:(dp|dt|da|dk|dc):([a-f0-9]{10})(?::(\d+))?$/.exec(data);
  if(setupAction){
    const [,action,id,page]=setupAction,s=deliverySetup;
    if(!s||s.id!==id)return panel(chat,{text:'Setup expired. Open /delivery and start again.',keys:[[btn('‹ Delivery bots','admin:delivery')]]},textMid);
    if(action==='dc'){clearSetup();return panel(chat,deliveryPanel(delivery.list()),textMid);}
    if(action==='dp'){s.page=Number(page)||0;return setupView(chat,s,textMid);}
    if(action==='dk'){s.token=null;s.report=null;s.error='';pending.set(user,'delivery_setup');return setupView(chat,s,textMid);}
    if(!s.token){s.error='Send the delivery bot token first.';pending.set(user,'delivery_setup');return setupView(chat,s,textMid);}
    if(action==='dt'){
      s.report=null;s.error='';s.testing=true;
      await setupView(chat,s,textMid);
      try{
        const result=await inspectDelivery({token:s.token,mainId:me.id,d,chatSchedule});
        if(deliverySetup!==s)return panel(chat,{text:'Setup expired. Open /delivery and start again.',keys:[[btn('‹ Delivery bots','admin:delivery')]]},textMid);
        s.report={me:result.me,channels:result.channels,ok:result.ok};
      }catch(e){s.error=String(e.message).replaceAll(s.token,'[token]');}
      if(deliverySetup!==s)return;
      s.testing=false;s.page=0;return setupView(chat,s,textMid);
    }
    if(action==='da'){
      if(!s.report?.ok||channelSignature(s.report.channels)!==channelSignature(requiredDeliveryChannels(d))){
        s.report=null;s.error='Run the permission test before activating.';return setupView(chat,s,textMid);
      }
      try{
        // Activation repeats the permission checks, protecting against changes
        // made after the test. Existing bot remains active on failure.
        const bot=await delivery.activate(s.token,{replaceId:s.replaceId});
        clearSetup();return panel(chat,{text:title('✅ DELIVERY BOT CONNECTED')+'\n\n@'+html(bot.username)+' is running.\nThe catalog is shared automatically.',keys:[[btn('‹ Delivery bots','admin:delivery')]]},textMid);
      }catch(e){s.report=null;s.error=String(e.message).replaceAll(s.token,'[token]');return setupView(chat,s,textMid);}
    }
  }
  if(data.startsWith('admin:remove:')){
    const id=data.slice(13);return panel(chat,{text:title('⚠️ DISCONNECT BOT')+'\n\nStop this public bot? Catalog and user access remain intact.',keys:[[btn('Disconnect','admin:delconfirm:'+id),btn('Cancel','admin:delivery')]]},textMid);
  }
  if(data.startsWith('admin:delconfirm:')){await delivery.disconnect(data.slice(17));return panel(chat,deliveryPanel(delivery.list()),textMid);}
  if(data==='admin:force'){pending.delete(user);return panel(chat,forceView(),textMid);}
  if(data==='admin:forceadd'){pending.set(user,'forceadd');return panel(chat,inputPanel('🔒 ADD REQUIRED CHANNEL','Add all delivery bots and the main bot as channel admins. Forward a channel post or send <code>channel_id | https://t.me/invite</code>. The invite is optional for public channels.',true),textMid);}
  if(data.startsWith('admin:forceremove:')){d.run('DELETE FROM force_channels WHERE chat=?',data.slice(18));return panel(chat,forceView(),textMid);}
  if(data==='admin:users'){pending.delete(user);return panel(chat,usersView(),textMid);}
  if(data==='admin:userfind'){pending.set(user,'userfind');return panel(chat,inputPanel('🔎 FIND USER','Enter the Telegram numeric user ID.',true),textMid);}
  if(/^admin:user:\d{1,16}$/.test(data))return panel(chat,oneUser(data.slice(11)),textMid);
  if(/^admin:ua:(ban|unban|p7|p30|custom|life|revoke|reset):\d{1,16}$/.test(data)){
    const [, ,action,id]=data.split(':');
    if(action==='custom'){pending.set(user,'premium:'+id);return panel(chat,inputPanel('💎 PREMIUM DURATION','Enter number of days (1–3650).',true),textMid);}
    const days={p7:7,p30:30,life:-1}[action];
    access.setUser(id,days===undefined?action:'premium',days);return panel(chat,oneUser(id),textMid);
  }
  if(data==='admin:monetization'||data==='admin:access'){shortenerBase=null;shortenerReplaceId=null;pending.delete(user);return panel(chat,accessView(),textMid);}
  if(data==='admin:verifytoggle'){
    if(!access.enabled()&&!access.configured())throw Error('Configure the shortener API URL first.');
    d.set('verification_enabled',access.enabled()?'off':'on');return panel(chat,accessView(),textMid);
  }
  if(data==='admin:shorteners'){shortenerBase=null;shortenerReplaceId=null;pending.delete(user);return panel(chat,shortenerView(),textMid);}
  if(/^admin:vmode:(time|count)$/.test(data)){
    access.setMode(data.split(':')[2]);pending.delete(user);return panel(chat,shortenerView(),textMid);
  }
  const providerAction=/^admin:(sp|stest|srbase|srtemplate|sremove|sconfirm):(\d+)$/.exec(data);
  if(providerAction){
    const [,action,idRaw]=providerAction,id=Number(idRaw);
    if(!access.provider(id))throw Error('Shortener not found.');
    if(action==='sp'){shortenerBase=null;shortenerReplaceId=null;pending.delete(user);return panel(chat,providerView(id),textMid);}
    if(action==='stest'){
      let ok=false;try{await shortenUrl(access.template(id),'https://t.me/'+me.username+'?start=shortener_test');ok=true;}catch{}
      return panel(chat,{text:title('🧪 SHORTENER API TEST')+'\n\n'+(ok?'✅ Provider returned a valid shortened URL.':'❌ Could not create a shortened URL. Check the provider endpoint and API key.'),keys:[[btn('‹ Shortener','admin:sp:'+id)]]},textMid);
    }
    if(action==='sremove')return panel(chat,{text:title('⚠️ REMOVE SHORTENER')+'\n\nRemove '+html(access.provider(id).name)+' from the rotation? Existing access is preserved; delivery-count mode falls back to timed access if fewer than two providers remain.',keys:[[btn('Remove','admin:sconfirm:'+id),btn('Cancel','admin:sp:'+id)]]},textMid);
    if(action==='sconfirm'){access.removeProvider(id);return panel(chat,shortenerView(),textMid);}
    shortenerBase=null;shortenerReplaceId=id;
    if(action==='srbase'){pending.set(user,'shortenerbase');return panel(chat,inputPanel('🔗 REPLACE SHORTENER · STEP 1/2','Send the new provider base URL or API endpoint.',true),textMid);}
    if(action==='srtemplate'){pending.set(user,'shortener');return panel(chat,inputPanel('⚙️ REPLACE TEMPLATE','Send the new HTTPS API URL containing <code>{url}</code>.',true),textMid);}
  }
  if(data==='admin:shortenerbase'){
    if(access.providers().length>=30)throw Error('Maximum 30 shorteners.');
    shortenerBase=null;shortenerReplaceId=null;pending.set(user,'shortenerbase');
    return panel(chat,inputPanel('🔗 SHORTENER · STEP 1/2','Send the base URL from your provider. Example: <code>https://short.example</code>. If it supplies a specific API endpoint, send that URL instead. The bot will ask for your API key next.',true),textMid);
  }
  if(data==='admin:shortenertest')return panel(chat,shortenerView(),textMid);
  if(['admin:shortener','admin:duration','admin:cycleduration','admin:limit','admin:grant','admin:starter'].includes(data)){
    if(data==='admin:shortener'&&access.providers().length>=30)throw Error('Maximum 30 shorteners.');
    const mode=data.slice(6);if(['grant','starter'].includes(mode)&&!access.canCount())throw Error('Add at least two shorteners first.');shortenerBase=null;shortenerReplaceId=null;pending.set(user,mode);
    const info={shortener:'Send a provider HTTPS API URL template, including <code>{url}</code> where the encoded Telegram deep link goes. Example: <code>https://short.example/api?api=KEY&amp;url={url}</code>. The template is encrypted and never displayed.',duration:'Enter access duration in hours (1–720).',cycleduration:'Enter access duration in hours (1–720).',grant:'Enter deliveries unlocked per successful verification (1–10000). Existing credits remain unchanged.',starter:'Enter one-time free deliveries per user (0–1000). Previously used starter deliveries count towards this allowance.',limit:'Enter maximum free deliveries per UTC day (0 = unlimited).'};
    return panel(chat,inputPanel('🤑 MONETIZATION SETTINGS',info[mode],true),textMid);
  }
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
await call('setMyCommands',{commands:[{command:'start',description:'Admin dashboard'},{command:'admin',description:'Admin controls'},{command:'index',description:'Historical indexing'},{command:'delivery',description:'Manage public delivery bot'},{command:'backup',description:'Save SQLite backup'},{command:'users',description:'Manage user access'},{command:'monetization',description:'Shorteners, verification and premium'},{command:'forcesub',description:'Required channels'}]});
await delivery.restore();
const timer=setInterval(()=>{pruneAccess();if(d.setting('backup'))backup().catch(e=>console.error('Backup:',e.message));},6*3600000);timer.unref();
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{shutdown=true;void delivery.stop();clearInterval(timer);if(activeId)d.run("UPDATE jobs SET state='paused' WHERE id=? AND state='running'",activeId);});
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
await delivery.stop();await worker;await backupTask;d.db.close();
