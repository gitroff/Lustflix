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
export function homePanel(count,owner=false){
  const keys=[[btn('🎬 Browse catalog','browse')],[btn('🔍 Search','search'),btn('🆕 Latest','latest')],[btn('🎲 Random video','random'),btn('ℹ️ Help','help')]];
  if(owner)keys.push([btn('⚙️ Admin panel','admin:home')]);
  return {text:title('🎬 LUSTFLIX')+'\n\n📚 <b>'+number(count)+'</b> videos available\n\nBrowse the catalog or search for a title.',keys};
}
export function catalogPanel({row,total,position},query='',hideLinks=true){
  const p=progress(position,total,10);
  const caption=[title('🎬 LUSTFLIX  ·  '+(query?'SEARCH':'CATALOG')),
    '<b>'+html(clip(filterCaption(row.title,hideLinks)||'Video',650))+'</b>',
    '⏱ <b>Duration:</b> '+duration(row.duration)+'\n📦 <b>Size:</b> '+size(row.size),
    '<code>'+p.bar+'</code>  <b>'+number(position)+' / '+number(total)+'</b>',
    query?'🔎 '+html(clip(filterCaption(query,hideLinks),90)):''].filter(Boolean).join('\n\n');
  return {caption,keys:[
    [btn('▶️ Get video','get:'+row.id)],
    [position>1?btn('‹ Previous','nav:prev:'+row.id):btn('· Start','noop'),btn(number(position)+' / '+number(total),'noop'),position<total?btn('Next ›','nav:next:'+row.id):btn('End ·','noop')],
    [btn('🔍 Search','search'),btn('🎲 Random','random'),btn('🏠 Home','home')]
  ]};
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
  return {text:[title('⚙️ LUSTFLIX  ·  ADMIN'),
    '📚 Videos: <b>'+number(videos)+'</b>\n👥 Users: <b>'+number(users)+'</b>\n📁 Archives: <b>'+number(sources)+'</b>',
    '📡 Indexer: <b>'+(stateLabel[state]??'⚪ Idle')+'</b>\n📥 Dump: '+(dump?'✅ Configured':'⚠️ Not set')+'\n💾 Backup: '+(backup?'✅ Configured':'⚠️ Not set')+'\n🔗 VideoNext links: <b>'+(hideLinks?'Hidden':'Visible')+'</b>\n🤖 Delivery: <b>'+(delivery.username?'@'+html(delivery.username)+' · '+html(delivery.state):'Not configured')+'</b>'].join('\n\n'),
    keys:[[btn('📡 Indexer','admin:status'),btn('📥 New index','admin:index')],[btn('📁 Channels','admin:channels'),btn('💾 Backup now','admin:backup')],[btn('🤖 Delivery bot','admin:delivery')],[btn('🔗 Hide VideoNext links: '+(hideLinks?'ON':'OFF'),'admin:togglelinks')],[btn('🔄 Refresh','admin:home'),btn('🏠 Home','home')]]};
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

export function deliveryPanel({username,state}={}){
  return {text:[title('🤖 LUSTFLIX  ·  DELIVERY BOT'),
    username?'<b>@'+html(username)+'</b>\nStatus: <b>'+html(state??'stopped')+'</b>':'⚪ No delivery bot configured',
    'Public users browse and receive files here. The main bot remains owner-only.'].join('\n\n'),
    keys:[[btn(username?'🔄 Replace bot':'➕ Add bot','admin:deliveryset')],
      ...(username?[[btn('🛑 Disconnect','admin:deliveryremove')]]:[]),
      [btn('🔄 Refresh','admin:delivery'),btn('‹ Admin','admin:home')]]};
}
