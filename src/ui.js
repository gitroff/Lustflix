import { filterCaption } from './captions.js';
export function clip(value,max=200){
  const raw=String(value??'');
  if(raw.length<=max)return raw;
  let out='';
  for(const c of raw){if(out.length+c.length>max-1)return out+'…';out+=c;}
  return out;
}
export const html=value=>String(value??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
export const btn=(text,callback_data)=>({text,callback_data});
export const number=n=>Number(n??0).toLocaleString('en-US');
const divider='━━━━━━━━━━━━━━━━━━';
export const title=text=>'<b>'+text+'</b>\n'+divider;
export const duration=s=>{
  s=Math.max(0,Math.floor(Number(s)||0));
  const h=Math.floor(s/3600),m=Math.floor(s%3600/60),sec=s%60;
  return (h?h+':':'')+String(m).padStart(2,'0')+':'+String(sec).padStart(2,'0');
};
export const size=bytes=>{
  const n=Math.max(0,Number(bytes)||0);
  return n>=1073741824?(n/1073741824).toFixed(2)+' GiB':(n/1048576).toFixed(1)+' MiB';
};
export function progress(done,total,width=12){
  const fraction=total>0?Math.min(1,Math.max(0,done/total)):0;
  const filled=Math.floor(fraction*width);
  return {bar:'▰'.repeat(filled)+'▱'.repeat(width-filled),pct:(fraction*100).toFixed(1)+'%'};
}
// Render only Bot API-supported HTML and inline keyboards. All labels remain
// readable in both Telegram themes without relying on custom emoji assets.
export function homePanel(count,owner=false,{name='',account}={}){
  const keys=[[btn('▶️ Explore catalog','browse')],[btn('🔍 Search','search'),btn('🎲 Surprise me','random')],[btn('🆕 Latest','latest'),btn('👤 My account','profile')],[btn('ℹ️ Help','help')]];
  if(owner)keys.push([btn('⚙️ Admin panel','admin:home')]);
  const greeting=name?'Welcome, <b>'+html(clip(name,40))+'</b>.':'Welcome to Lustflix.';
  const status=account?accountSummary(account):'';
  return {text:[title('🎬 LUSTFLIX'),greeting,'<b>'+number(count)+'</b> videos in the library',status].filter(Boolean).join('\n\n'),keys};
}
function catalogText(value,hideLinks,seconds){
  // Remove only the known generated header and a duration that matches the
  // indexed file metadata. Other source details and the delivered caption stay intact.
  return filterCaption(value,hideLinks).split(/\r?\n/).filter(line=>{
    if(/^\s*☁️?\s*DEVX\s*·\s*TELEGRAM VIDEO\s*$/iu.test(line))return false;
    const time=/^\s*⏱️?\s*(?:Duration:\s*)?(\d{1,4}:\d{2}(?::\d{2})?)\s*$/iu.exec(line);
    return !time||!seconds||time[1].split(':').reduce((n,part)=>n*60+Number(part),0)!==seconds;
  }).join('\n').replace(/\n{3,}/g,'\n\n').trim().replace(/^🎬\s*/u,'');
}
export function catalogPanel({row,total,position},query='',hideLinks=true,{premium=false}={}){
  const p=progress(position,total,10);
  const caption=[title('🎬 LUSTFLIX  ·  '+(query?'SEARCH':'CATALOG')),
    '<b>'+html(clip(catalogText(row.title,hideLinks,row.duration)||'Video',650))+'</b>',
    '⏱ '+duration(row.duration)+'   ·   📦 '+size(row.size),
    '<code>'+p.bar+'</code>  <b>'+number(position)+' / '+number(total)+'</b>',
    query?'🔎 '+html(clip(filterCaption(query,hideLinks),90)):'',premium?'💎 <b>Premium</b> · verification-free':''].filter(Boolean).join('\n\n');
  return {caption,keys:[
    [btn('▶️ Get video','get:'+row.id)],
    [position>1?btn('‹ Previous','nav:prev:'+row.id):btn('· Start','noop'),btn(number(position)+' / '+number(total),'noop'),position<total?btn('Next ›','nav:next:'+row.id):btn('End ·','noop')],
    [btn('🔍 Search','search'),btn('🎲 Random','random')],
    [btn('👤 My account','profile'),btn('🏠 Home','home')]
  ]};
}
const utc=n=>new Date(n).toISOString().slice(0,16).replace('T',' ')+' UTC';
const plan=a=>a.premium?'💎 Premium':'👤 Free plan';
function accountSummary(a){
  if(a.premium)return '💎 <b>Premium</b> · Unlimited deliveries';
  if(!a.enabled)return '👤 <b>Free plan</b> · '+(a.limit?number(a.dailyRemaining)+' deliveries left today':'No verification required');
  if(a.mode==='count')return '👤 <b>Free plan</b> · '+number(a.free+a.earned)+' deliveries remaining'+(a.free+a.earned===0?' (verify to unlock more)':'')+(a.limit?'\n📅 '+number(a.dailyRemaining)+' left today':'');
  return '👤 <b>Free plan</b> · '+(a.verified?'Verified':'Verification required');
}
export function accountPanel(a){
  const status=a.premium||!a.enabled?'Not required':a.mode==='count'?(a.free+a.earned>0?'Access unlocked':'Verification required'):a.verified?'Verified until '+utc(a.verifiedUntil):'Verification required';
  const allowances=!a.premium&&a.enabled&&a.mode==='count'?'Starter deliveries remaining: <b>'+number(a.free)+'</b>\nVerified deliveries remaining: <b>'+number(a.earned)+'</b>':'';
  const daily=a.premium||!a.limit?'Daily limit: <b>Unlimited</b>':'Daily deliveries: <b>'+number(a.used)+' / '+number(a.limit)+'</b>\n<code>'+progress(a.used,a.limit,10).bar+'</code>  '+number(a.dailyRemaining)+' left today';
  return {text:[title('👤 LUSTFLIX  ·  MY ACCOUNT'),'<b>'+plan(a)+'</b>'+(a.premium?'\nMembership: <b>'+(a.premiumUntil>=253402300799000?'Lifetime':utc(a.premiumUntil))+'</b>':''),'🔐 <b>Verification</b> · '+status,allowances,daily,!a.premium&&a.enabled&&a.nextProvider?'Next verification: <b>'+html(clip(a.nextProvider,80))+'</b>':'',a.premium?'✨ Verification-free delivery on every connected bot.':''].filter(Boolean).join('\n\n'),keys:[[btn('▶️ Explore catalog','browse')],[btn('🔄 Refresh','profile'),btn('🏠 Home','home')]]};
}
export function verificationPanel({provider,mode,grant,hours,link}){
  return {text:[title('🔐 LUSTFLIX  ·  VERIFY ACCESS'),'<b>Unlock '+(mode==='count'?number(grant)+' deliveries':number(hours)+' hours of access')+'</b>','🔗 Provider: <b>'+html(clip(provider??'Shortener',80))+'</b>','1. Open the verification link.\n2. Complete the provider steps and return to this bot.\n3. Tap Get video to receive your file.','<i>Your access is shared across all delivery bots.</i>'].join('\n\n'),keys:[[{text:'🔓 Unlock access',url:link}],[btn('👤 My account','profile'),btn('🏠 Home','home')]]};
}
export function verifiedPanel(result){
  return {text:[title('✅ LUSTFLIX  ·  ACCESS VERIFIED'),result.mode==='count'?'You unlocked <b>'+result.credits+' deliveries</b>. Verify again when they are used up.':'Access active until <b>'+utc(result.until)+'</b>.'].join('\n\n'),keys:[[btn('▶️ Get video','get:'+result.videoId)],[btn('👤 My account','profile'),btn('🏠 Home','home')]]};
}
export function searchPanel(){
  return {text:title('🔍 LUSTFLIX  ·  SEARCH')+'\n\n<b>Find your next video</b>\nSend a title or keyword in this chat.',keys:[[btn('🎲 Surprise me','random'),btn('✖ Cancel','home')]]};
}
export function helpPanel(){
  return {text:[title('ℹ️ LUSTFLIX  ·  HELP'),'📚 <b>Explore</b> — browse with Previous and Next, or search by title.','▶️ <b>Watch</b> — Get video delivers the original file in this chat.','👤 <b>My account</b> — view your membership and remaining access.','🔐 <b>Verification</b> — if required, unlock access with the link provided.'].join('\n\n'),keys:[[btn('▶️ Explore catalog','browse')],[btn('👤 My account','profile'),btn('🏠 Home','home')]]};
}
const stateLabel={running:'🟢 Running',paused:'🟡 Paused',stopped:'🔴 Stopped',complete:'✅ Completed'};
export function indexPanel(job,unpaired=0){
  const top=title('📡 LUSTFLIX  ·  INDEXER');
  const keys=[];
  let text=top+'\n\n⚪ <b>Idle</b>\nNo historical indexing job yet.';
  if(job){
    const total=Math.max(0,job.last-job.first+1), done=Math.min(total,Math.max(0,job.next-job.first)), p=progress(done,total);
    text=[top,'<b>'+ (stateLabel[job.state]??html(job.state))+'</b>',
      '<code>'+p.bar+'</code>  <b>'+p.pct+'</b>\nScanned: <b>'+number(done)+' / '+number(total)+'</b>',
      '✅ Indexed: <b>'+number(job.indexed)+'</b>\n♻️ Duplicates: <b>'+number(job.duplicates)+'</b>\n⏭ Skipped: <b>'+number(job.skipped)+'</b>\n🧩 Unpaired posts: <b>'+number(unpaired)+'</b>\n⚠️ Errors: <b>'+number(job.errors)+'</b>',
      '📍 Range: <code>'+number(job.first)+' – '+number(job.last)+'</code>\nNext message: <code>'+number(job.next)+'</code>',
      job.reason?'⚠️ '+html(clip(job.reason,240)):''].filter(Boolean).join('\n\n');
    if(job.state==='running')keys.push([btn('⏸ Pause','admin:pause'),btn('🛑 Stop','admin:stop')]);
    if(job.state==='paused')keys.push([btn('▶️ Resume','admin:resume'),btn('🛑 Stop','admin:stop')]);
  }
  if(!job||!['running','paused'].includes(job.state))keys.push([btn('📥 New index','admin:index')]);
  keys.push([btn('🔄 Refresh','admin:status'),btn('‹ Admin','admin:home')]);
  return {text:text+'\n\n<i>Refresh for the latest status.</i>',keys};
}
export function adminPanel({videos,users,sources,dump,backup,state,hideLinks=true,delivery={}}){
  return {text:[title('⚙️ LUSTFLIX  ·  CONTROL CENTER'),
    '<b>LIBRARY OVERVIEW</b>\n📚 '+number(videos)+' videos   ·   👥 '+number(users)+' users\n📁 '+number(sources)+' archives',
    '<b>SYSTEM STATUS</b>\n📡 Indexer: <b>'+(stateLabel[state]??'⚪ Idle')+'</b>\n📥 Dump: '+(dump?'✅ Configured':'⚠️ Not set')+'\n💾 Backup: '+(backup?'✅ Configured':'⚠️ Not set')+'\n🔗 VideoNext links: <b>'+(hideLinks?'Hidden':'Visible')+'</b>\n🤖 Delivery: <b>'+(delivery.count?number(delivery.online)+' / '+number(delivery.count)+' online':delivery.username?'@'+html(delivery.username)+' · '+html(delivery.state):'Not configured')+'</b>'].join('\n\n'),
    keys:[[btn('📡 Indexer','admin:status'),btn('📥 New index','admin:index')],[btn('📁 Channels','admin:channels'),btn('💾 Backup now','admin:backup')],[btn('🤖 Delivery bots','admin:delivery'),btn('👥 Users','admin:users')],[btn('🤑 Monetization','admin:monetization'),btn('🔒 Force sub','admin:force')],[btn('🔗 Hide VideoNext links: '+(hideLinks?'ON':'OFF'),'admin:togglelinks')],[btn('🔄 Refresh dashboard','admin:home')]]};
}
export function channelsPanel(sources,dump,backup){
  const names=sources.slice(0,15).map((s,i)=>'• '+html(clip(s.title,100))+'  <code>'+html(s.chat)+'</code>');
  const remainder=sources.length>15?'\n… and '+number(sources.length-15)+' more':'';
  return {text:[title('📁 LUSTFLIX  ·  CHANNELS'),
    '<b>Archives ('+number(sources.length)+')</b>\n'+(names.join('\n')||'None configured')+remainder,
    '<b>Dump:</b> '+(dump?'<code>'+html(dump)+'</code>':'Not set')+'\n<b>Backup:</b> '+(backup?'<code>'+html(backup)+'</code>':'Not set')].join('\n\n'),
    keys:[[btn('➕ Add archive','admin:source')],[btn('📥 Set dump','admin:dump'),btn('💾 Set backup','admin:backupchannel')],[btn('‹ Admin','admin:home')]]};
}
export const cancelKeys=(admin=false)=>[[btn('✖ Cancel',admin?'admin:home':'home')]];

export function deliveryPanel(bots=[]){
  return {text:[title('🤖 LUSTFLIX  ·  DELIVERY BOTS'),
    '<b>'+number(bots.filter(b=>b.state==='running').length)+' / '+number(bots.length)+'</b> online',
    'Each public bot shares the same catalog and access settings.'].join('\n\n'),
    keys:[...bots.slice(0,30).map(b=>[btn((b.state==='running'?'🟢 ':'⚪ ')+'@'+b.username,'admin:bot:'+b.id)]),[btn('➕ Add bot','admin:deliveryset')],[btn('🔄 Refresh','admin:delivery'),btn('‹ Admin','admin:home')]]};
}
export function botPanel(bot){
  return {text:title('🤖 DELIVERY BOT')+'\n\n@'+html(bot.username)+'\nStatus: <b>'+html(bot.state)+'</b>',
    keys:[[btn('🔄 Replace bot','admin:replace:'+bot.id),btn('🛑 Disconnect','admin:remove:'+bot.id)],[btn('‹ Delivery bots','admin:delivery')]]};
}
export function forcePanel(channels){
  return {text:title('🔒 FORCE SUBSCRIPTION')+'\n\n'+(channels.length?channels.map(c=>'• '+html(clip(c.title,90))).join('\n'):'No required channels.'),
    keys:[...channels.map(c=>[btn('✖ '+clip(c.title,45),'admin:forceremove:'+c.chat)]),[btn('➕ Add required channel','admin:forceadd')],[btn('‹ Admin','admin:home')]]};
}
export function usersPanel(rows){
  return {text:title('👥 USER MANAGEMENT')+'\n\nSelect a recent user or enter a Telegram user ID.',
    keys:[...rows.map(u=>[btn((u.banned?'🚫 ':u.premium_until>Date.now()?'💎 ':'👤 ')+u.id,'admin:user:'+u.id)]),[btn('🔎 Find by ID','admin:userfind')],[btn('‹ Admin','admin:home')]]};
}
const expiry=n=>!n?'None':n>=253402300799000?'Lifetime':n<=Date.now()?'Expired':new Date(n).toISOString().slice(0,16).replace('T',' ')+' UTC';
export function userPanel(u,usage=0,credits=null){
  const verification=credits?'🎁 Starter credits: <b>'+number(credits.free)+'</b>\n📦 Verified credits: <b>'+number(credits.earned)+'</b>':'Verified: <b>'+expiry(u.verified_until)+'</b>';
  return {text:[title('👤 USER ACCESS'),'ID: <code>'+html(u.user_id)+'</code>','Status: <b>'+(u.banned?'🚫 Banned':'✅ Active')+'</b>\nPremium: <b>'+expiry(u.premium_until)+'</b>\n'+verification+'\nFree deliveries today: <b>'+number(usage)+'</b>'].join('\n\n'),
    keys:[[btn(u.banned?'✅ Unban':'🚫 Ban','admin:ua:'+(u.banned?'unban':'ban')+':'+u.user_id)],
      [btn('💎 Grant 7 days','admin:ua:p7:'+u.user_id),btn('💎 30 days','admin:ua:p30:'+u.user_id)],
      [btn('💎 Custom days','admin:ua:custom:'+u.user_id),btn('♾ Lifetime','admin:ua:life:'+u.user_id)],
      [btn('✖ Revoke premium','admin:ua:revoke:'+u.user_id),btn('🔄 Reset verification','admin:ua:reset:'+u.user_id)],
      [btn('‹ Users','admin:users')]]};
}
export function accessPanel({enabled,configured,hours,limit,providerCount=0,mode='time',free=1,grant=10}){
  return {text:[title('🤑 LUSTFLIX  ·  MONETIZATION'),
    '<b>VERIFICATION</b>\nStatus: <b>'+(enabled?'🟢 ON':'⚪ OFF')+'</b>\n🔗 Shortener API: '+(configured?'✅ '+number(providerCount)+' configured':'Not configured')+'\n'+(mode==='count'?'📦 Access: <b>'+grant+' deliveries / verification</b>\n🎁 Starter allowance: <b>'+free+'</b>':'⏱ Access duration: <b>'+hours+'h</b>')+'\n📦 Free daily deliveries: <b>'+(limit||'Unlimited')+'</b>',
    '💎 <b>PREMIUM</b>\nUnlimited deliveries without verification. Required channels still apply.'].join('\n\n'),
    keys:[[btn('🔐 Verification: '+(enabled?'ON':'OFF'),'admin:verifytoggle')],[btn('🔗 Shortener cycle ('+number(providerCount)+')','admin:shorteners')],[...(mode==='time'?[btn('⏱ Duration','admin:duration')]:[]),btn('📦 Daily limit','admin:limit')],[btn('💎 Manage premium users','admin:users')],[btn('‹ Admin','admin:home')]]};
}


export function deliverySetupPanel({id,channels,username,hasToken=false,tested=false,passed=false,testing=false,error='',page=0,replace=false}){
  const pageSize=8,totalPages=Math.max(1,Math.ceil(channels.length/pageSize));
  page=Math.max(0,Math.min(totalPages-1,page));
  const labels={pass:'✅ Passed',not_admin:'❌ Not an admin',no_post:'❌ Posting permission missing',unreachable:'⚠️ Cannot check',unconfigured:'❌ Not configured'};
  const entries=channels.slice(page*pageSize,(page+1)*pageSize).map(c=>{
    const state=labels[c.status]??'⚪ Not tested';
    return state+' · <b>'+html(clip(c.title,100))+'</b>\n'+(c.chat?'<code>'+html(c.chat)+'</code> · ':'')+html(c.roles.join(' / '))+'\nRequires: Admin'+(c.needsPost?' + Post messages':'');
  });
  const count=channels.filter(c=>c.status==='pass').length;
  const text=[title('🤖 '+(replace?'REPLACE':'ADD')+' DELIVERY BOT'),
    username?'Bot: <b>@'+html(username)+'</b>':hasToken?'🔑 Token received':'🔑 Send the BotFather token in this private chat.',
    '<b>Required channels ('+number(channels.length)+')</b>'+(tested?' · '+number(count)+' passed':'')+'\n'+(entries.join('\n\n')||'No channels configured.'),
    totalPages>1?'Page '+(page+1)+' / '+totalPages:'',
    error?'⚠️ '+html(clip(error,300)):'',
    testing?'🧪 Checking channel permissions…':tested?(passed?'✅ All permissions verified. Tap Activate bot.':'Fix missing permissions and test again.'):'Add the bot as admin in every listed channel, then run the test.',
    '<i>Backup access is not required for delivery, unless separately configured as a required subscription.</i>'].filter(Boolean).join('\n\n');
  const keys=[];
  if(totalPages>1)keys.push([page>0?btn('‹ Previous','admin:dp:'+id+':'+(page-1)):btn('· Start','noop'),btn((page+1)+' / '+totalPages,'noop'),page<totalPages-1?btn('Next ›','admin:dp:'+id+':'+(page+1)):btn('End ·','noop')]);
  if(!testing)keys.push([btn(hasToken?'🧪 '+(tested?'Test again':'Test permissions'):'🧪 Test permissions','admin:dt:'+id)]);
  if(passed)keys.push([btn('✅ Activate bot','admin:da:'+id)]);
  if(hasToken&&!testing)keys.push([btn('🔑 Change token','admin:dk:'+id)]);
  keys.push([btn('✖ Cancel','admin:dc:'+id)]);
  return {text,keys,page};
}


export function shortenerListPanel(providers,{hours=12,mode='time',free=1,grant=10}={}){
  const names=providers.map((p,i)=>(i+1)+'. '+html(clip(p.name,80)));
  const countMode=mode==='count'&&providers.length>1;
  const details=countMode?'📦 Verified access: <b>'+grant+' deliveries</b>\n🎁 One-time starter deliveries: <b>'+free+'</b>':'⏱ Access duration: <b>'+hours+' hours</b>';
  const controls=providers.length>1?[[btn((!countMode?'✅ ':'')+'Timed','admin:vmode:time'),btn((countMode?'✅ ':'')+'Delivery count','admin:vmode:count')]]:[];
  controls.push(countMode?[btn('🎁 Starter allowance','admin:starter'),btn('📦 Deliveries / verify','admin:grant')]:[btn('⏱ Set duration','admin:cycleduration')]);
  return {text:[title('🔗 LUSTFLIX  ·  SHORTENER CYCLE'),
    '<b>ACCESS RULES</b>\nMode: <b>'+(countMode?'Delivery count':'Timed')+'</b>\n'+details,
    '<b>PROVIDER ROTATION ('+number(providers.length)+')</b>\n'+(names.join('\n')||'No shorteners configured.'),
    providers.length<2?'Add at least two shorteners to enable delivery-count access.':'After each successful verification, the user advances to the next website. The cycle repeats after the last one.'].join('\n\n'),
    keys:[...controls,...providers.map((p,i)=>[btn((i+1)+'. '+clip(p.name,45),'admin:sp:'+p.id)]),[btn('➕ Add website','admin:shortenerbase'),btn('⚙️ Add custom','admin:shortener')],[btn('‹ Monetization','admin:monetization')]]};
}
export function shortenerProviderPanel(provider,index){
  return {text:title('🔗 SHORTENER SETTINGS')+'\n\nPosition: <b>'+index+'</b>\nWebsite: <b>'+html(provider.name)+'</b>\nAPI key: 🔒 Encrypted',
    keys:[[btn('🧪 Test API','admin:stest:'+provider.id)],[btn('🔄 Replace website/key','admin:srbase:'+provider.id)],[btn('⚙️ Replace template','admin:srtemplate:'+provider.id)],[btn('🗑 Remove','admin:sremove:'+provider.id)],[btn('‹ Shorteners','admin:shorteners')]]};
}
