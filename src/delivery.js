import {setTimeout as wait} from 'node:timers/promises';
import {telegram} from './telegram.js';
import {homePanel,catalogPanel,btn,html,clip,title} from './ui.js';
import {deliveryPayload,filterCaption} from './captions.js';

export {sealToken,openToken} from './secrets.js';
import {sealToken,openToken} from './secrets.js';
import {accessStore, membershipGate, verificationLink} from './access.js';
export const validToken=t=>/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(t);
const commands=[{command:'start',description:'Open catalog'},{command:'browse',description:'Browse videos'},{command:'latest',description:'Latest videos'},{command:'search',description:'Search by title'},{command:'random',description:'Random video'},{command:'help',description:'How to browse'}];
export function requiredDeliveryChannels(d){
  const channels=new Map();
  const add=(chat,title,role,needsPost=false)=>{
    const key=chat===null?'__missing_dump__':String(chat);
    const row=channels.get(key)??{chat:chat===null?null:String(chat),title,roles:[],needsPost:false};
    if(!row.roles.includes(role))row.roles.push(role);
    row.needsPost||=needsPost;
    channels.set(key,row);
  };
  const dump=d.setting('dump')??null;
  add(dump,d.setting('dump_title')||'Dump channel','Dump',true);
  for(const row of d.all('SELECT chat,title FROM sources ORDER BY title'))add(row.chat,row.title,'Archive');
  for(const row of d.all('SELECT chat,title FROM force_channels ORDER BY title'))add(row.chat,row.title,'Required subscription');
  return [...channels.values()];
}
export async function inspectDelivery({token,mainId,d,chatSchedule,clientFactory=telegram}){
  if(!validToken(token))throw Error('Invalid bot token format. Send a token from BotFather.');
  const api=clientFactory(token,{chatSchedule});
  let me;
  try{me=await api.call('getMe');}catch{throw Error('Could not verify the delivery token. Check it in BotFather.');}
  if(!me?.is_bot||!me.username||String(me.id)===String(mainId))throw Error('Choose a different Telegram bot from the main bot.');
  const channels=[];
  // Inspect every channel even if one fails. This is read-only: no webhook,
  // commands, polling or database registration is changed by a test.
  for(const row of requiredDeliveryChannels(d)){
    let status='unknown';
    if(!row.chat)status='unconfigured';
    else try{
      const member=await api.call('getChatMember',{chat_id:row.chat,user_id:me.id});
      if(!['administrator','creator'].includes(member?.status))status='not_admin';
      else if(row.needsPost&&member.status==='administrator'&&member.can_post_messages!==true)status='no_post';
      else status='pass';
    }catch{status='unreachable';}
    channels.push({...row,status});
  }
  return {api,me,channels,ok:channels.every(c=>c.status==='pass')};
}
export async function prepareDelivery(opts){
  const result=await inspectDelivery(opts);
  if(!result.ok){
    const missing=result.channels.find(c=>c.status!=='pass');
    if(!missing.chat)throw Error('Configure the dump channel before adding the delivery bot.');
    throw Error('Add @'+result.me.username+' as admin in archive, dump and required subscription channels (post permission in dump). Missing: '+missing.chat);
  }
  const {api,me}=result;
  try{
    await api.call('deleteWebhook',{drop_pending_updates:false});
    await api.call('setMyCommands',{commands});
  }catch{throw Error('Delivery bot setup failed. Verify its token and connection.');}
  return {api,me};
}
export function photoCache(d,botId,call){
  const id=String(botId);
  async function get(row){
    const cached=d.get('SELECT file_id FROM delivery_photos WHERE bot_id=? AND chat=? AND photo_mid=?',id,row.chat,row.photo_mid);
    if(cached)return cached.file_id;
    const dump=d.setting('dump');
    if(!dump||!row.photo_mid)throw Error('Thumbnail unavailable.');
    const message=await call('forwardMessage',{chat_id:dump,from_chat_id:row.chat,message_id:row.photo_mid,disable_notification:true});
    const file=message.photo?.at(-1)?.file_id;
    if(!file)throw Error('Thumbnail unavailable.');
    d.run('INSERT OR REPLACE INTO delivery_photos VALUES(?,?,?,?)',id,row.chat,row.photo_mid,file);
    return file;
  }
  const clear=row=>d.run('DELETE FROM delivery_photos WHERE bot_id=? AND chat=? AND photo_mid=?',id,row.chat,row.photo_mid);
  return {get,clear};
}
const invalidFile=e=>e.code===400&&/wrong file identifier|file_id|file reference|invalid file/i.test(e.message);
const searchView=()=>({text:title('🔍 LUSTFLIX  ·  SEARCH')+'\n\nSend a title or keyword.',keys:[[btn('✖ Cancel','home')]]});
const helpView=()=>({text:title('ℹ️ LUSTFLIX  ·  HELP')+'\n\nBrowse or search titles. Use Next and Previous to explore, then Get video to receive the file.',keys:[[btn('🏠 Home','home')]]});
export function deliveryService({d,api,me,master='',logger=console,shortener}){
  const stopSignal=new AbortController(),signal=stopSignal.signal;
  const call=(m,p)=>api.call(m,p,signal);
  const cache=photoCache(d,me.id,call),sessions=new Map(),pending=new Set();
  const access=accessStore(d,master),membership=membershipGate(d,call);
  const offsetKey='delivery_offset:'+me.id;
  const hide=()=>d.setting('hide_videonext_links')!=='off';
  let task=null,state='ready';
  const home=()=>{const p=homePanel(d.get('SELECT count(*) n FROM videos').n,false);p.keys.push([btn('👤 My access','profile')]);return p;};
  async function panel(chat,view,mid=null){
    const body={chat_id:chat,text:view.text,parse_mode:'HTML',reply_markup:{inline_keyboard:view.keys??[]}};
    if(mid){try{return await call('editMessageText',{...body,message_id:mid});}catch(e){if(/message is not modified/i.test(e.message))return;throw e;}}
    return call('sendMessage',body);
  }
  async function show(chat,user,direction='first',query='',anchor=0,mid=null){
    const res=d.browse(query,anchor,direction);
    if(!res.row){
      if(!mid)await panel(chat,{text:title('🔍 LUSTFLIX')+'\n\nNo matching videos'+(query?' for <b>'+html(clip(filterCaption(query,hide()),100))+'</b>':'')+'.',keys:[[btn('🔍 Search again','search'),btn('🏠 Home','home')]]});
      return;
    }
    const {row}=res,{caption,keys}=catalogPanel(res,query,hide()),markup={inline_keyboard:keys};
    for(let attempt=0;attempt<2;attempt++){
      const file=await cache.get(row);
      try{
        if(mid)await call('editMessageMedia',{chat_id:chat,message_id:mid,media:{type:'photo',media:file,caption,parse_mode:'HTML'},reply_markup:markup});
        else mid=(await call('sendPhoto',{chat_id:chat,photo:file,caption,parse_mode:'HTML',reply_markup:markup})).message_id;
        break;
      }catch(e){if(/message is not modified/i.test(e.message))break;if(attempt===0&&invalidFile(e)){cache.clear(row);continue;}throw e;}
    }
    // Bounded ephemeral navigation state; persisted catalog remains shared.
    if(sessions.size>=5000&&!sessions.has(user))sessions.delete(sessions.keys().next().value);
    sessions.set(user,{query,mid});
  }
  async function allowed(chat,user,refresh=false){
    if(access.user(user).banned){await panel(chat,{text:'🚫 Access restricted.'});return false;}
    const missing=await membership.missing(user,refresh);
    if(missing.length){
      await panel(chat,{text:title('🔒 REQUIRED CHANNELS')+'\n\nJoin the channels below, then tap Check membership.',keys:[...missing.map(c=>[{text:'➕ '+clip(c.title,45),url:c.join_url}]),[btn('✅ Check membership','checkjoin')]]});
      return false;
    }
    return true;
  }
  function profile(user){
    const u=access.user(user),premium=access.premium(user);
    const countMode=access.mode()==='count',balance=access.remaining(user);
    const verification=premium||!access.enabled()?'Not required':countMode?balance.free+balance.earned>0?'Active · delivery credits':'Required for delivery':access.verified(user)?new Date(u.verified_until).toISOString().slice(0,16).replace('T',' ')+' UTC':'Required for delivery';
    const credits=(!premium&&access.enabled()&&countMode)?'\nStarter deliveries remaining: <b>'+balance.free+'</b>\nVerified deliveries remaining: <b>'+balance.earned+'</b>':'';
    return {text:title('👤 LUSTFLIX  ·  MY ACCESS')+'\n\nPlan: <b>'+(premium?'💎 Premium':'Free')+'</b>\nVerification: <b>'+verification+'</b>'+credits+'\nDaily limit: <b>'+(premium||!access.limit()?'Unlimited':access.limit())+'</b>',keys:[[btn('🏠 Home','home')]]};
  }
  async function getVideo(chat,user,id){
    const v=d.get('SELECT * FROM videos WHERE id=?',id);
    if(!v)return panel(chat,{text:'Video unavailable.',keys:[[btn('🎬 Browse','browse')]]});
    const reservation=access.reserve(user);
    if(!reservation.ok){
      if(reservation.reason==='banned')return panel(chat,{text:'🚫 Access restricted.'});
      if(reservation.reason==='limit')return panel(chat,{text:title('⏳ DAILY LIMIT')+'\n\nYour free delivery limit has been reached. It resets at 00:00 UTC.',keys:[[btn('👤 My access','profile')]]});
      try{
        const provider=access.nextProvider(user);
        const link=await verificationLink({d,access,user,bot:me.id,username:me.username,videoId:id,signal,shorten:shortener});
        return panel(chat,{text:title('🔐 VERIFY ACCESS')+'\n\nProvider: <b>'+html(provider?.name??'Shortener')+'</b>\n\nOpen the verification link and return to this bot. Unlock <b>'+(access.mode()==='count'?access.grant()+' deliveries':access.hours()+' hours of access')+'</b>, shared with all delivery bots.',keys:[[{text:'🔗 Verify access',url:link}],[btn('🏠 Home','home')]]});
      }catch{return panel(chat,{text:'⚠️ Verification is temporarily unavailable. Please try again later.',keys:[[btn('🔄 Try again','get:'+id)]]});}
    }
    try{return await call('copyMessage',deliveryPayload(chat,v,hide()));}
    catch(e){access.release(user,reservation);throw e;}
  }
  async function handle(u){
    const m=u.message,q=u.callback_query;
    if(m?.chat.type==='private'&&m.from){
      const chat=m.chat.id,user=String(m.from.id),text=m.text??'', [cmd,...args]=text.trim().split(/\s+/);
      if(!text)return;
      d.run('INSERT INTO users VALUES(?,?) ON CONFLICT(id) DO UPDATE SET seen=excluded.seen',user,Date.now());
      if(!['/start','/cancel','/help','/browse','/latest','/random','/search','/profile'].includes(cmd)&&!pending.has(user))return;
      if(!await allowed(chat,user))return;
      if(cmd==='/start'&&/^v_[A-Za-z0-9_-]{24}$/.test(args[0]??'')){
        const result=access.redeem(user,me.id,args[0].slice(2));pending.delete(user);
        if(!result)return panel(chat,{text:'⚠️ Verification link expired, already used, or belongs to another user/bot.',keys:[[btn('🏠 Home','home')]]});
        return panel(chat,{text:title('✅ ACCESS VERIFIED')+'\n\n'+(result.mode==='count'?'You unlocked <b>'+result.credits+' deliveries</b>. Verify again when they are used up.':'Your verification is active until '+new Date(result.until).toISOString().slice(0,16).replace('T',' ')+' UTC.'),keys:[[btn('▶️ Get video','get:'+result.videoId)],[btn('🏠 Home','home')]]});
      }
      if(cmd==='/profile')return panel(chat,profile(user));
      if(cmd==='/start'||cmd==='/cancel'){pending.delete(user);return panel(chat,home());}
      if(cmd==='/help'){pending.delete(user);return panel(chat,helpView());}
      if(['/browse','/latest','/random'].includes(cmd)){pending.delete(user);return show(chat,user,cmd==='/random'?'random':'first');}
      if(cmd==='/search'){if(args.length){pending.delete(user);return show(chat,user,'first',args.join(' '));}if(pending.size>=5000)pending.delete(pending.values().next().value);pending.add(user);return panel(chat,searchView());}
      if(pending.has(user)&&!cmd.startsWith('/')){pending.delete(user);return show(chat,user,'first',text);}
      return;
    }
    if(!q?.message||q.message.chat.type!=='private')return;
    const chat=q.message.chat.id,user=String(q.from.id),mid=q.message.message_id,data=q.data??'',textMid=q.message.text?mid:null;
    await call('answerCallbackQuery',{callback_query_id:q.id}).catch(()=>{});
    if(data==='noop')return;
    if(!['home','help','search','browse','latest','random','profile','checkjoin'].includes(data)&&!/^nav:(prev|next):\d+$/.test(data)&&!/^get:\d+$/.test(data))return;
    // Recheck membership on delivery; browsing can use a short positive cache.
    if(!await allowed(chat,user,data==='checkjoin'||data.startsWith('get:')))return;
    if(data==='checkjoin')return panel(chat,home());
    if(data==='profile')return panel(chat,profile(user),textMid);
    if(data==='home'){pending.delete(user);return panel(chat,home(),textMid);}
    if(data==='help')return panel(chat,helpView(),textMid);
    if(data==='search'){if(pending.size>=5000)pending.delete(pending.values().next().value);pending.add(user);return panel(chat,searchView(),textMid);}
    const s=sessions.get(user);
    if(['browse','latest','random'].includes(data)){
      pending.delete(user);const inCard=data==='random'&&s?.mid===mid;
      return show(chat,user,data==='random'?'random':'first',inCard?s.query:'',0,inCard?mid:null);
    }
    if(/^nav:(prev|next):\d+$/.test(data)){
      if(!s||s.mid!==mid)return panel(chat,{text:'Catalog session expired. Open /browse or /search.',keys:[[btn('🎬 Browse','browse')]]});
      const [,dir,id]=data.split(':');pending.delete(user);return show(chat,user,dir,s.query,Number(id),mid);
    }
    if(/^get:\d+$/.test(data)){
      return getVideo(chat,user,Number(data.split(':')[1]));
    }
    // Deliberately no admin command or callback routing in the public bot.
  }
  function start(){
    if(task)return;
    state='running';
    task=(async()=>{
      let offset=Number(d.setting(offsetKey)??0);
      while(!signal.aborted){
        try{
          const updates=await call('getUpdates',{offset,timeout:25,allowed_updates:['message','callback_query']});
          state='running';
          for(const u of updates){if(signal.aborted)break;
            try{await handle(u);}catch(e){
              if(signal.aborted)break;
              logger.warn('Delivery update failed (code '+(Number(e.code)||0)+')');
              const chat=u.message?.chat?.id??u.callback_query?.message?.chat?.id;
              if(chat)await panel(chat,{text:'⚠️ Unable to load this item. Please try again.',keys:[[btn('🎬 Browse','browse')]]}).catch(()=>{});
            }
            if(signal.aborted)break;
            offset=u.update_id+1;d.set(offsetKey,offset);
          }
        }catch(e){
          if(signal.aborted)break;
          state='retrying';logger.warn('Delivery polling failed (code '+(Number(e.code)||0)+')');
          await wait(e.code===429?Math.max(2000,(Number(e.retryAfter)||5)*1000+1000):e.code===409?10000:2000,undefined,{signal}).catch(()=>{});
        }
      }
      state='stopped';
    })();
  }
  return {me,start,handle,async checkChannel(chat){try{const m=await call('getChatMember',{chat_id:chat,user_id:me.id});return ['administrator','creator'].includes(m.status);}catch{return false;}},get state(){return state;},async stop(){stopSignal.abort();await task;state='stopped';}};
}

export function deliveryManager({d,master,mainId,chatSchedule,prepare=prepareDelivery,build=deliveryService}){
  const running=new Map(),failed=new Set();
  async function activate(token,{replaceId=null,save=true}={}){
    const prepared=await prepare({token,mainId,d,chatSchedule}),id=String(prepared.me.id);
    if(replaceId&&String(replaceId)!==id&&d.get('SELECT 1 FROM delivery_bots WHERE bot_id=?',id))throw Error('That delivery bot is already configured. Choose another bot.');
    const candidate=build({d,master,...prepared});
    if(save)d.transaction(()=>{
      d.run('INSERT INTO delivery_bots VALUES(?,?,?) ON CONFLICT(bot_id) DO UPDATE SET username=excluded.username,sealed_token=excluded.sealed_token',id,prepared.me.username,sealToken(token,master));
      if(replaceId&&String(replaceId)!==id)d.run('DELETE FROM delivery_bots WHERE bot_id=?',String(replaceId));
    });
    else d.run('UPDATE delivery_bots SET username=? WHERE bot_id=?',prepared.me.username,id);
    for(const old of new Set([id,...(replaceId?[String(replaceId)]:[])])){
      if(running.has(old))await running.get(old).stop();
      running.delete(old);failed.delete(old);
    }
    running.set(id,candidate);candidate.start();
    return prepared.me;
  }
  function list(){return d.all('SELECT bot_id,username FROM delivery_bots ORDER BY username').map(row=>({id:row.bot_id,username:row.username,state:running.get(row.bot_id)?.state??(failed.has(row.bot_id)?'error':'stopped')}));}
  return {
    activate,list,
    get status(){const bots=list();return {count:bots.length,online:bots.filter(b=>b.state==='running').length};},
    async restore(){
      // Migrate original single-token setting without requiring a re-index or token re-entry.
      const stored=d.setting('delivery_token');
      if(stored){
        try{const token=openToken(stored,master),id=token.split(':')[0];if(!validToken(token))throw Error('Invalid token');
          d.transaction(()=>{d.run('INSERT OR IGNORE INTO delivery_bots VALUES(?,?,?)',id,d.setting('delivery_username')??('bot_'+id),stored);d.run('DELETE FROM settings WHERE key IN (?,?)','delivery_token','delivery_username');});
        }catch{console.warn('Legacy delivery token could not be migrated. Add the bot again.');}
      }
      await Promise.all(d.all('SELECT * FROM delivery_bots').map(async b=>{
        try{await activate(openToken(b.sealed_token,master),{save:false});}
        catch{failed.add(b.bot_id);console.warn('A delivery bot could not start; verify its permissions or replace its token.');}
      }));
    },
    async disconnect(id){id=String(id);d.run('DELETE FROM delivery_bots WHERE bot_id=?',id);if(running.has(id))await running.get(id).stop();running.delete(id);failed.delete(id);},
    async missingChannel(chat){const missing=[];for(const b of list()){const service=running.get(b.id);if(service&&!(await service.checkChannel(chat)))missing.push(b.username);}return missing;},
    async stop(){await Promise.all([...running.values()].map(s=>s.stop()));}
  };
}
