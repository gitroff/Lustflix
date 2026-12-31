import {randomBytes} from 'node:crypto';
import {sealToken,openToken} from './secrets.js';

export const lifetime=253402300799000;
const dayKey=now=>new Date(now).toISOString().slice(0,10);
const seconds=1000;
export function accessStore(d,master=''){
  const user=id=>{const row=d.get('SELECT * FROM user_access WHERE user_id=?',String(id));return row??{user_id:String(id),banned:0,premium_until:0,verified_until:0};};
  const ensure=id=>d.run('INSERT OR IGNORE INTO user_access(user_id) VALUES(?)',String(id));
  const premium=(id,now=Date.now())=>user(id).premium_until>now;
  const verified=(id,now=Date.now())=>user(id).verified_until>now;
  // Migrate the single provider and default duration once. Existing access expiry
  // timestamps remain intact; new verifications use the requested 12-hour cycle.
  if(!d.setting('shortener_rotation_v1'))d.transaction(()=>{
    const old=d.setting('shortener_template');
    if(old){
      let name='Existing shortener';
      try{name=validateTemplate(openToken(old,master)).hostname;}catch{}
      const id=Number(d.run('INSERT INTO shortener_providers(name,sealed_template) VALUES(?,?)',name,old).lastInsertRowid);
      d.run('UPDATE verification_codes SET provider_id=? WHERE provider_id IS NULL',id);
      d.run('DELETE FROM settings WHERE key=?','shortener_template');
    }
    d.set('verification_hours',12);
    d.set('shortener_rotation_v1','1');
  });
  const hours=()=>Math.max(1,Math.min(720,Number(d.setting('verification_hours'))||12));
  const limit=()=>Math.max(0,Number(d.setting('daily_limit'))||0);
  const enabled=()=>d.setting('verification_enabled')==='on';
  const providers=()=>d.all('SELECT id,name FROM shortener_providers ORDER BY id');
  const canCount=()=>providers().length>1;
  const mode=()=>canCount()&&d.setting('verification_mode')==='count'?'count':'time';
  const grant=()=>Math.max(1,Math.min(10000,Number(d.setting('verification_grant')??10)||10));
  const free=()=>Math.max(0,Math.min(1000,Number(d.setting('verification_free')??1)||0));
  const credits=id=>d.get('SELECT * FROM user_delivery_credits WHERE user_id=?',String(id))??{free_used:0,remaining:0,generation:0};
  const remaining=id=>{const c=credits(id);return {free:Math.max(0,free()-c.free_used),earned:c.remaining};};
  const ensureCredits=id=>d.run('INSERT OR IGNORE INTO user_delivery_credits(user_id) VALUES(?)',String(id));
  function needsVerification(id,now=Date.now()){
    if(!enabled()||premium(id,now))return false;
    if(mode()==='time')return !verified(id,now);
    const r=remaining(id);return r.free+r.earned<=0;
  }
  function setMode(next){
    if(!['time','count'].includes(next))throw Error('Invalid access mode.');
    if(next==='count'&&!canCount())throw Error('Add at least two shorteners to use delivery-count mode.');
    if(d.setting('verification_mode')===next)return;
    d.transaction(()=>{d.set('verification_mode',next);d.run('DELETE FROM verification_codes');});
  }
  const configured=()=>providers().length>0;
  const provider=id=>d.get('SELECT id,name FROM shortener_providers WHERE id=?',Number(id));
  const sealed=id=>d.get('SELECT sealed_template FROM shortener_providers WHERE id=?',Number(id))?.sealed_template;
  const template=(id=providers()[0]?.id)=>{
    const raw=sealed(id);if(!raw)throw Error('Shortener is not configured.');
    return openToken(raw,master);
  };
  function nextProvider(id){
    const last=d.get('SELECT last_provider_id FROM user_shortener_state WHERE user_id=?',String(id))?.last_provider_id??0;
    return d.get('SELECT id,name FROM shortener_providers WHERE id>? ORDER BY id LIMIT 1',last)??providers()[0];
  }
  function setTemplate(raw,{replaceId=null}={}){
    const name=validateTemplate(raw).hostname;
    const encrypted=sealToken(raw,master);
    return d.transaction(()=>{
      if(replaceId!==null){
        if(!d.run('UPDATE shortener_providers SET name=?,sealed_template=? WHERE id=?',name,encrypted,Number(replaceId)).changes)throw Error('Shortener not found.');
        d.run('DELETE FROM verification_codes WHERE provider_id=?',Number(replaceId));
        return Number(replaceId);
      }
      if(providers().length>=30)throw Error('Maximum 30 shorteners.');
      const before=mode();const id=Number(d.run('INSERT INTO shortener_providers(name,sealed_template) VALUES(?,?)',name,encrypted).lastInsertRowid);
      if(before!==mode())d.run('DELETE FROM verification_codes');
      return id;
    });
  }
  function removeProvider(id){
    return d.transaction(()=>{
      if(!provider(id))return false;
      if(enabled()&&providers().length===1)throw Error('Disable verification before removing the last shortener.');
      d.run('DELETE FROM verification_codes WHERE provider_id=?',Number(id));
      const before=mode();d.run('DELETE FROM shortener_providers WHERE id=?',Number(id));
      if(before!==mode())d.run('DELETE FROM verification_codes');
      return true;
    });
  }
  function setUser(id,action,days=0,now=Date.now()){
    if(!/^\d{1,16}$/.test(String(id)))throw Error('Invalid user ID.');
    ensure(id);
    if(action==='ban'||action==='unban')d.run('UPDATE user_access SET banned=? WHERE user_id=?',action==='ban'?1:0,String(id));
    else if(action==='premium'){
      const until=days===-1?lifetime:now+days*86400000;
      if(days!==-1&&(!Number.isInteger(days)||days<1||days>3650))throw Error('Enter 1–3650 days.');
      // Grant duration from now; existing later expiry is not shortened.
      d.run('UPDATE user_access SET premium_until=MAX(premium_until,?) WHERE user_id=?',until,String(id));
    }else if(action==='revoke')d.run('UPDATE user_access SET premium_until=0 WHERE user_id=?',String(id));
    else if(action==='reset'){
      d.run('UPDATE user_access SET verified_until=0 WHERE user_id=?',String(id));
      d.run('UPDATE user_delivery_credits SET remaining=0,generation=generation+1 WHERE user_id=?',String(id));
      d.run('DELETE FROM verification_codes WHERE user_id=?',String(id));
    }else throw Error('Unknown action.');
  }
  function reserve(id,now=Date.now()){
    id=String(id);const day=dayKey(now);
    return d.transaction(()=>{
      const status=user(id);
      if(status.banned)return {ok:false,reason:'banned'};
      if(status.premium_until>now)return {ok:true,premium:true};
      if(needsVerification(id,now))return {ok:false,reason:'verify'};
      const current=d.get('SELECT count FROM delivery_usage WHERE user_id=? AND day=?',id,day)?.count??0;
      if(limit()&&current>=limit())return {ok:false,reason:'limit'};
      const reservation={ok:true,day};
      if(enabled()&&mode()==='count'){
        ensureCredits(id);const c=credits(id);
        if(c.free_used<free()){
          d.run('UPDATE user_delivery_credits SET free_used=free_used+1 WHERE user_id=?',id);
          reservation.credit='starter';
        }else if(c.remaining>0){
          d.run('UPDATE user_delivery_credits SET remaining=remaining-1 WHERE user_id=?',id);
          reservation.credit='earned';reservation.generation=c.generation;
        }else return {ok:false,reason:'verify'};
      }
      d.run('INSERT INTO delivery_usage VALUES(?,?,1) ON CONFLICT(user_id,day) DO UPDATE SET count=count+1',id,day);
      return reservation;
    });
  }
  function release(id,reservation){
    if(!reservation.day)return;
    id=String(id);d.transaction(()=>{
      d.run('UPDATE delivery_usage SET count=MAX(0,count-1) WHERE user_id=? AND day=?',id,reservation.day);
      if(reservation.credit==='starter')d.run('UPDATE user_delivery_credits SET free_used=MAX(0,free_used-1) WHERE user_id=?',id);
      if(reservation.credit==='earned')d.run('UPDATE user_delivery_credits SET remaining=remaining+1 WHERE user_id=? AND generation=?',id,reservation.generation);
    });
  }
  function redeem(id,bot,code,now=Date.now()){
    return d.transaction(()=>{
      const row=d.get('SELECT * FROM verification_codes WHERE code=? AND user_id=? AND bot_id=? AND expires>? AND short_url IS NOT NULL',code,String(id),String(bot),now);
      if(!row||user(id).banned||!needsVerification(id,now)||mode()!==row.access_mode||nextProvider(id)?.id!==row.provider_id)return null;
      d.run('DELETE FROM verification_codes WHERE user_id=?',String(id));
      d.run('INSERT INTO user_shortener_state VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET last_provider_id=excluded.last_provider_id',String(id),row.provider_id);
      ensure(id);
      if(mode()==='count'){
        ensureCredits(id);
        d.run('UPDATE user_delivery_credits SET remaining=remaining+? WHERE user_id=?',grant(),String(id));
        return {mode:'count',credits:grant(),videoId:row.video_id};
      }
      const until=now+hours()*3600*seconds;
      d.run('UPDATE user_access SET verified_until=MAX(verified_until,?) WHERE user_id=?',until,String(id));
      return {mode:'time',until:user(id).verified_until,videoId:row.video_id};
    });
  }
  return {user,premium,verified,hours,limit,enabled,configured,providers,provider,nextProvider,sealed,template,setTemplate,removeProvider,setUser,reserve,release,redeem,canCount,mode,grant,free,remaining,needsVerification,setMode};
}

function safeHttps(raw){
  const u=new URL(raw);
  if(u.protocol!=='https:'||u.username||u.password||u.port&&u.port!=='443')throw Error('An HTTPS URL without embedded credentials is required.');
  const h=u.hostname.toLowerCase();
  if(h==='localhost'||h.endsWith('.local')||h.endsWith('.internal')||h.startsWith('[')||/^\d+(?:\.\d+){3}$/.test(h)||!h.includes('.'))throw Error('Use a public HTTPS provider hostname.');
  return u;
}
export function normalizeShortenerBase(raw){
  const text=String(raw??'').trim();
  if(!text||text.length>1500||/\s/.test(text))throw Error('Invalid provider base URL.');
  const base=safeHttps(/^[a-z][a-z0-9+.-]*:\/\//i.test(text)?text:'https://'+text);
  if(base.hash||text.includes('{url}'))throw Error('Enter only the base URL or API endpoint.');
  if(base.pathname==='/')base.pathname='/api';
  // Keys and destinations are supplied in the next step, never copied from base input.
  base.searchParams.delete('api');base.searchParams.delete('url');
  return base.href;
}
export function buildShortenerTemplate(baseUrl,apiKey){
  const key=String(apiKey??'').trim();
  if(!key||key.length>512||/\s/.test(key))throw Error('Invalid API key.');
  const endpoint=new URL(normalizeShortenerBase(baseUrl));
  const marker='lustflixdestinationmarker';
  endpoint.searchParams.set('api',key);
  endpoint.searchParams.set('url',marker);
  const template=endpoint.href.replace(/([?&]url=)lustflixdestinationmarker(?=&|$)/,'$1{url}');
  validateTemplate(template);
  return template;
}
export function validateTemplate(raw){
  if(typeof raw!=='string'||raw.length>2048||!raw.includes('{url}'))throw Error('API URL must contain the {url} placeholder.');
  const marker='lustflix-placeholder-marker';
  const check=safeHttps(raw.replaceAll('{url}',marker));
  if(check.hostname.includes(marker))throw Error('Use a fixed provider hostname.');
  const test=safeHttps(raw.replaceAll('{url}',encodeURIComponent('https://t.me/example_bot?start=test')));
  return test;
}
export async function shortenUrl(template,destination,fetcher=fetch,signal){
  validateTemplate(template);
  const endpoint=safeHttps(template.replaceAll('{url}',encodeURIComponent(destination)));
  const combined=signal?AbortSignal.any([signal,AbortSignal.timeout(15000)]):AbortSignal.timeout(15000);
  let response;
  try{response=await fetcher(endpoint.href,{redirect:'error',signal:combined});}catch{throw Error('Shortener is unavailable. Try again later.');}
  if(!response.ok)throw Error('Shortener rejected the request.');
  let text='';
  const reader=response.body?.getReader();
  if(reader){
    const decoder=new TextDecoder();let bytes=0;
    try{while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>65536)throw Error('Shortener response too large.');text+=decoder.decode(value,{stream:true});}text+=decoder.decode();}
    finally{await reader.cancel().catch(()=>{});}
  }else{text=await response.text();if(text.length>65536)throw Error('Shortener response too large.');}
  let result;
  try{const j=JSON.parse(text);if(j.status==='error'||j.success===false)throw Error('Shortener rejected the request.');result=typeof j==='string'?j:j.shortenedUrl??j.shortened_url??j.short_url??j.shorturl??j.url;}
  catch(e){if(e.message==='Shortener rejected the request.')throw e;result=text.trim();}
  let short;
  try{short=safeHttps(result);}catch{throw Error('Shortener did not return a compatible HTTPS link.');}
  if(['t.me','telegram.me','www.t.me','www.telegram.me'].includes(short.hostname.toLowerCase())||short.href===destination)throw Error('Provider returned the unshortened destination.');
  return short.href;
}
export async function verificationLink({d,access,user,bot,username,videoId,shorten=shortenUrl,now=Date.now(),signal}){
  user=String(user);bot=String(bot);
  const provider=access.nextProvider(user),mode=access.mode();
  if(!provider)throw Error('Verification is not configured.');
  if(!access.needsVerification(user,now)||access.user(user).banned)throw Error('User no longer requires verification.');
  const currentSecret=access.sealed(provider.id);
  const existing=d.get('SELECT * FROM verification_codes WHERE user_id=? AND bot_id=? AND provider_id=? AND access_mode=? AND expires>? AND short_url IS NOT NULL ORDER BY expires DESC LIMIT 1',user,bot,provider.id,mode,now);
  if(existing){d.run('UPDATE verification_codes SET video_id=? WHERE code=?',videoId,existing.code);return existing.short_url;}
  const code=randomBytes(18).toString('base64url');
  const destination='https://t.me/'+username+'?start=v_'+code;
  // A failed request does not skip or advance the user's current provider.
  const link=await shorten(access.template(provider.id),destination,undefined,signal);
  return d.transaction(()=>{
    if(!access.needsVerification(user,now)||access.user(user).banned||access.mode()!==mode||access.nextProvider(user)?.id!==provider.id||access.sealed(provider.id)!==currentSecret)
      throw Error('Verification state changed. Request the video again.');
    d.run('DELETE FROM verification_codes WHERE expires<=? OR (user_id=? AND bot_id=?)',now,user,bot);
    d.run('INSERT INTO verification_codes(code,user_id,bot_id,expires,video_id,short_url,provider_id,access_mode) VALUES(?,?,?,?,?,?,?,?)',code,user,bot,now+30*60000,videoId,link,provider.id,mode);
    return link;
  });

}
export function membershipGate(d,call,{ttl=30000,now=Date.now}={}){
  const cache=new Map();
  async function missing(user,refresh=false){
    const channels=d.all('SELECT * FROM force_channels ORDER BY title');
    const absent=[];
    for(const c of channels){
      const k=user+':'+c.chat;
      if(!refresh&&(cache.get(k)??0)>now())continue;
      let status;
      try{status=await call('getChatMember',{chat_id:c.chat,user_id:Number(user)});}catch{}
      if(['creator','administrator','member'].includes(status?.status)||(status?.status==='restricted'&&status.is_member)){
        if(cache.size>=10000)cache.delete(cache.keys().next().value);cache.set(k,now()+ttl);
      }else{cache.delete(k);absent.push(c);}
    }
    return absent;
  }
  return {missing};
}
