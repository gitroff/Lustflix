import {createHash,createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {telegram} from './telegram.js';
import {homePanel,catalogPanel,btn,html,clip,title} from './ui.js';
import {deliveryPayload,filterCaption} from './captions.js';

const key=master=>createHash('sha256').update('lustflix:delivery-token:v1\0').update(master).digest();
export function sealToken(token,master){
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key(master),iv);
  const ciphertext=Buffer.concat([cipher.update(token,'utf8'),cipher.final()]);
  return [iv,cipher.getAuthTag(),ciphertext].map(b=>b.toString('base64url')).join('.');
}
export function openToken(sealed,master){
  const [iv,tag,data]=sealed.split('.').map(x=>Buffer.from(x,'base64url'));
  const decipher=createDecipheriv('aes-256-gcm',key(master),iv);decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data),decipher.final()]).toString('utf8');
}
export const validToken=t=>/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(t);
const commands=[{command:'start',description:'Open catalog'},{command:'browse',description:'Browse videos'},{command:'latest',description:'Latest videos'},{command:'search',description:'Search by title'},{command:'random',description:'Random video'},{command:'help',description:'How to browse'}];
export async function prepareDelivery({token,mainId,d,chatSchedule,clientFactory=telegram}){
  if(!validToken(token))throw Error('Invalid bot token format. Send a token from BotFather.');
  const api=clientFactory(token,{chatSchedule});
  let me;
  try{me=await api.call('getMe');}catch{throw Error('Could not verify the delivery token. Check it in BotFather.');}
  if(!me?.is_bot||!me.username||String(me.id)===String(mainId))throw Error('Choose a different Telegram bot from the main bot.');
  const dump=d.setting('dump');
  if(!dump)throw Error('Configure the dump channel before adding the delivery bot.');
  const sources=d.all('SELECT chat FROM sources');
  for(const chat of [dump,...sources.map(s=>s.chat)]){
    let member;
    try{member=await api.call('getChatMember',{chat_id:chat,user_id:me.id});}catch{}
    if(!member||!['administrator','creator'].includes(member.status)||(chat===dump&&member.status==='administrator'&&!member.can_post_messages))
      throw Error('Add @'+me.username+' as admin in archive and dump channels (post permission in dump). Missing: '+chat);
  }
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
export function deliveryService({d,api,me,logger=console}){
  const stopSignal=new AbortController(),signal=stopSignal.signal;
  const call=(m,p)=>api.call(m,p,signal);
  const cache=photoCache(d,me.id,call),sessions=new Map(),pending=new Set();
  const offsetKey='delivery_offset:'+me.id;
  const hide=()=>d.setting('hide_videonext_links')!=='off';
  let task=null,state='ready';
  const home=()=>homePanel(d.get('SELECT count(*) n FROM videos').n,false);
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
  async function handle(u){
    const m=u.message,q=u.callback_query;
    if(m?.chat.type==='private'&&m.from){
      const chat=m.chat.id,user=String(m.from.id),text=m.text??'', [cmd,...args]=text.trim().split(/\s+/);
      if(!text)return;
      d.run('INSERT INTO users VALUES(?,?) ON CONFLICT(id) DO UPDATE SET seen=excluded.seen',user,Date.now());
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
      const v=d.get('SELECT * FROM videos WHERE id=?',Number(data.split(':')[1]));
      if(v)return call('copyMessage',deliveryPayload(chat,v,hide()));
      return panel(chat,{text:'Video unavailable.',keys:[[btn('🎬 Browse','browse')]]});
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
  return {me,start,handle,get state(){return state;},async stop(){stopSignal.abort();await task;state='stopped';}};
}

export function deliveryManager({d,master,mainId,chatSchedule,prepare=prepareDelivery,build=deliveryService}){
  let current=null, failure=false;
  async function activate(token,{save=true}={}){
    // Validate and configure the candidate before touching the running bot.
    const prepared=await prepare({token,mainId,d,chatSchedule});
    const candidate=build({d,...prepared});
    if(save)d.transaction(()=>{d.set('delivery_token',sealToken(token,master));d.set('delivery_username',prepared.me.username);});
    if(current)await current.stop();
    current=candidate;failure=false;current.start();
    return prepared.me;
  }
  return {
    activate,
    get status(){return {username:current?.me.username??d.setting('delivery_username'),state:current?.state??(failure?'error':d.setting('delivery_token')?'stopped':'unconfigured')};},
    async restore(){
      const stored=d.setting('delivery_token');
      if(!stored)return;
      try{await activate(openToken(stored,master),{save:false});}
      catch{failure=true;console.warn('Delivery bot not started; verify its token and channel permissions in the main bot.');}
    },
    async disconnect(){
      d.transaction(()=>{d.run('DELETE FROM settings WHERE key IN (?,?)','delivery_token','delivery_username');});
      if(current)await current.stop();current=null;failure=false;
    },
    async stop(){if(current)await current.stop();}
  };
}
