import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openDb} from '../src/db.js';
import {accessStore,verificationLink,shortenUrl,validateTemplate,membershipGate} from '../src/access.js';
const template='https://short.example/api?api=secret&url={url}';
test('premium, bans, verification and daily quota are globally shared',()=>{
 const d=openDb(':memory:'),a=accessStore(d,'key'),b=accessStore(d,'key'),now=Date.UTC(2027,0,1);
 d.set('daily_limit',1);d.set('verification_enabled','on');
 assert.equal(a.reserve('42',now).reason,'verify');
 a.setUser('42','premium',7,now);assert.equal(b.reserve('42',now).premium,true);
 b.setUser('42','ban',0,now);assert.equal(a.reserve('42',now).reason,'banned');
 a.setUser('42','unban');a.setUser('42','revoke');d.set('verification_enabled','off');
 const r=a.reserve('42',now);assert.ok(r.ok);assert.equal(b.reserve('42',now).reason,'limit');
 a.release('42',r);assert.ok(b.reserve('42',now).ok);assert.ok(a.reserve('42',now+86400000).ok);
 d.db.close();
});
test('shortener template stays encrypted and codes are user-bound, bot-bound, timed and single-use',async()=>{
 const d=openDb(':memory:'),a=accessStore(d,'master'),b=accessStore(d,'master'),now=Date.UTC(2027,0,1);
 a.setTemplate(template);assert.ok(!d.get('SELECT sealed_template FROM shortener_providers').sealed_template.includes('secret'));
 d.set('verification_enabled','on');d.set('verification_hours',4);
 let captured,calls=0;
 const shorten=async(t,destination)=>{assert.equal(t,template);captured=destination;calls++;return 'https://short.example/x';};
 const args={d,access:a,user:'42',bot:'5',username:'sample_bot',videoId:8,shorten,now};
 await verificationLink(args);await verificationLink({...args,videoId:9});assert.equal(calls,1);
 const code=new URL(captured).searchParams.get('start').slice(2);
 assert.equal(a.redeem('43','5',code,now),null);
 assert.equal(a.redeem('42','6',code,now),null);
 assert.equal(a.redeem('42','5',code,now).videoId,9);
 assert.equal(b.verified('42',now),true);assert.equal(b.verified('42',now+4*3600000),false);
 assert.equal(a.redeem('42','5',code,now),null);
 a.setUser('42','reset');await verificationLink(args);
 assert.equal(a.redeem('42','5',new URL(captured).searchParams.get('start').slice(2),now+30*60000),null);
 d.db.close();
});
test('generic shortener adapter encodes deep links and rejects unsafe or invalid responses',async()=>{
 const dest='https://t.me/test_bot?start=v_xyz';
 const result=await shortenUrl(template,dest,async url=>{
   assert.equal(new URL(url).searchParams.get('url'),dest);
   return new Response(JSON.stringify({status:'success',shortenedUrl:'https://short.example/x'}));
 });
 assert.equal(result,'https://short.example/x');
 for(const bad of ['http://short.example/api?url={url}','https://localhost/api?url={url}','https://short.example/api','https://{url}.example/api'])assert.throws(()=>validateTemplate(bad));
 await assert.rejects(shortenUrl(template,dest,async()=>new Response(JSON.stringify({url:dest}))),/unshortened/);
 await assert.rejects(shortenUrl(template,dest,async()=>new Response(JSON.stringify({status:'error'}))),/rejected/);
});
test('force subscription accepts Telegram membership, fails closed and fresh checks bypass cache',async()=>{
 const d=openDb(':memory:');d.run('INSERT INTO force_channels VALUES(?,?,?)','-1001','Required','https://t.me/required');
 let member=true,calls=0;
 const gate=membershipGate(d,async()=>{calls++;if(member)return {status:'member'};throw Error('unavailable');});
 assert.equal((await gate.missing('42')).length,0);
 member=false;assert.equal((await gate.missing('42')).length,0);assert.equal(calls,1);
 assert.equal((await gate.missing('42',true)).length,1);assert.equal(calls,2);d.db.close();
});

test('public bot gates actual delivery and shared verification unlocks second bot',async()=>{
 const {deliveryService}=await import('../src/delivery.js');
 const d=openDb(':memory:'),a=accessStore(d,'master');a.setTemplate(template);d.set('verification_enabled','on');d.set('daily_limit',1);
 d.ingest('-1001',1,{caption:'Sample',video:{file_id:'v',file_unique_id:'u',duration:1,file_size:1}});
 d.ingest('-1001',2,{caption:'Sample',photo:[{file_id:'p',file_unique_id:'pu'}]});
 const calls=[];let target;
 const api={call:async(m,p)=>{calls.push({m,p});if(m==='getChatMember')return {status:'member'};return {};}};
 const shortener=async(_tpl,dest)=>{target=dest;return 'https://short.example/x';};
 const one=deliveryService({d,api,me:{id:1,username:'one_bot'},master:'master',shortener});
 const two=deliveryService({d,api,me:{id:2,username:'two_bot'},master:'master',shortener});
 const cb={callback_query:{id:'q',from:{id:42},message:{chat:{id:42,type:'private'},message_id:10},data:'get:1'}};
 await one.handle(cb);assert.ok(!calls.some(x=>x.m==='copyMessage'));assert.ok(target);
 await one.handle({message:{chat:{id:42,type:'private'},from:{id:42},text:'/start '+new URL(target).searchParams.get('start')}});
 await two.handle(cb);assert.equal(calls.filter(x=>x.m==='copyMessage').length,1);
 await one.handle(cb);assert.equal(calls.filter(x=>x.m==='copyMessage').length,1);
 a.setUser('42','premium',7);await one.handle(cb);assert.equal(calls.filter(x=>x.m==='copyMessage').length,2);
 a.setUser('42','ban');await two.handle(cb);assert.equal(calls.filter(x=>x.m==='copyMessage').length,2);
 await one.stop();await two.stop();d.db.close();
});

test('base URL and separate API key generate compatible encoded template',async()=>{
 const {buildShortenerTemplate,normalizeShortenerBase}=await import('../src/access.js');
 assert.equal(normalizeShortenerBase('short.example'),'https://short.example/api');
 const t=buildShortenerTemplate('https://short.example','abc&def+ghi');
 assert.equal(t,'https://short.example/api?api=abc%26def%2Bghi&url={url}');
 const custom=buildShortenerTemplate('https://short.example/custom?format=json','key');
 assert.match(custom,/\/custom\?format=json&api=key&url=\{url\}$/);
 const target='https://t.me/sample_bot?start=v_xyz';
 await shortenUrl(t,target,async url=>{
  const parsed=new URL(url);assert.equal(parsed.searchParams.get('api'),'abc&def+ghi');assert.equal(parsed.searchParams.get('url'),target);
  return new Response(JSON.stringify({shortenedUrl:'https://short.example/x'}));
 });
 assert.throws(()=>buildShortenerTemplate('https://short.example',''));
 assert.throws(()=>buildShortenerTemplate('http://short.example','key'));
});

test('each user cycles A → B → C → A after 12-hour verified periods, across bots',async()=>{
 const d=openDb(':memory:'),a=accessStore(d,'master'),b=accessStore(d,'master');
 const ids=['one','two','three'].map(host=>a.setTemplate('https://'+host+'.example/api?api=key&url={url}'));
 d.set('verification_enabled','on');
 const t0=Date.UTC(2027,0,1),period=12*3600000;
 assert.equal(a.hours(),12);
 let target,host,calls=0;
 const shorten=async(t,dest)=>{host=new URL(t).hostname;target=dest;calls++;return 'https://short.example/x';};
 async function issue(user,bot,now,store=a){
  return verificationLink({d,access:store,user,bot,username:'sample_bot',videoId:1,shorten,now});
 }
 for(let i=0;i<4;i++){
  const now=t0+i*period, bot=String(i%2+1),store=i%2?b:a;
  assert.equal(store.nextProvider('42').id,ids[i%3]);
  await issue('42',bot,now,store);
  const code=new URL(target).searchParams.get('start').slice(2);
  assert.equal(host,['one','two','three'][i%3]+'.example');
  assert.equal(store.redeem('42',bot,code,now).until,now+period);
  assert.ok(a.reserve('42',now+period-1).ok);
  assert.equal(b.reserve('42',now+period).reason,'verify');
  assert.equal(store.redeem('42',bot,code,now),null);
 }
 assert.equal(a.nextProvider('99').id,ids[0]);assert.equal(calls,4);
 d.db.close();
});
test('failed generation does not advance cycle; replacement retains ID and removal skips removed provider',async()=>{
 const d=openDb(':memory:'),a=accessStore(d,'master'),now=Date.UTC(2027,0,1);
 const aId=a.setTemplate('https://one.example/api?api=k&url={url}'),bId=a.setTemplate('https://two.example/api?api=k&url={url}');
 d.set('verification_enabled','on');
 const args={d,access:a,user:'42',bot:'5',username:'sample_bot',videoId:8,now};
 await assert.rejects(verificationLink({...args,shorten:async()=>{throw Error('failed');}}));
 assert.equal(a.nextProvider('42').id,aId);
 assert.equal(a.setTemplate('https://new.example/api?api=k&url={url}',{replaceId:aId}),aId);
 assert.deepEqual(a.providers().map(x=>x.id),[aId,bId]);
 a.removeProvider(aId);assert.equal(a.nextProvider('42').id,bId);
 assert.throws(()=>a.removeProvider(bId),/Disable verification/);
 d.db.close();
});
test('old single shortener and outstanding verification code migrate into 12-hour cycle',async()=>{
 const {sealToken}=await import('../src/secrets.js');
 const d=openDb(':memory:');d.set('shortener_template',sealToken(template,'master'));d.set('verification_hours',24);d.set('verification_enabled','on');
 const now=Date.UTC(2027,0,1);
 d.run('INSERT INTO verification_codes(code,user_id,bot_id,expires,video_id,short_url) VALUES(?,?,?,?,?,?)','old-code','42','5',now+60000,9,'https://short.example/x');
 const a=accessStore(d,'master');
 assert.equal(a.hours(),12);assert.equal(a.providers().length,1);assert.equal(a.template(),template);
 assert.equal(a.redeem('42','5','old-code',now).until,now+12*3600000);
 assert.equal(d.setting('shortener_template'),undefined);d.db.close();
});

test('legacy database schema upgrades in place and rotation cursor survives reopen',async()=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {mkdtempSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {sealToken}=await import('../src/secrets.js');
 const dir=mkdtempSync(join(tmpdir(),'lustflix-rotation-')),path=join(dir,'old.sqlite');
 try{
   const old=new DatabaseSync(path);
   old.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE verification_codes(code TEXT PRIMARY KEY,user_id TEXT NOT NULL,bot_id TEXT NOT NULL,expires INTEGER NOT NULL,video_id INTEGER NOT NULL,short_url TEXT);');
   old.prepare('INSERT INTO settings VALUES(?,?)').run('shortener_template',sealToken(template,'master'));
   old.prepare('INSERT INTO settings VALUES(?,?)').run('verification_enabled','on');old.close();
   let d=openDb(path),a=accessStore(d,'master');const second=a.setTemplate('https://two.example/api?api=key&url={url}');
   const now=Date.UTC(2027,0,1);let target;
   await verificationLink({d,access:a,user:'42',bot:'1',username:'sample_bot',videoId:1,now,shorten:async(_t,dest)=>{target=dest;return 'https://short.example/x';}});
   const code=new URL(target).searchParams.get('start').slice(2);assert.ok(a.redeem('42','1',code,now));d.db.close();
   d=openDb(path);a=accessStore(d,'master');assert.equal(a.nextProvider('42').id,second);assert.equal(a.hours(),12);d.db.close();
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('count mode gives one starter delivery then ten per rotating verification across bots',async()=>{
 const d=openDb(':memory:'),a=accessStore(d,'master'),b=accessStore(d,'master'),now=Date.UTC(2027,0,1);
 const ids=['one','two'].map(host=>a.setTemplate('https://'+host+'.example/api?api=key&url={url}'));
 d.set('verification_enabled','on');a.setMode('count');
 assert.equal(a.free(),1);assert.equal(a.grant(),10);
 assert.deepEqual(a.remaining('42'),{free:1,earned:0});
 const starter=a.reserve('42',now);assert.equal(starter.credit,'starter');
 assert.equal(b.reserve('42',now).reason,'verify');
 a.release('42',starter);assert.equal(b.reserve('42',now).credit,'starter');
 assert.equal(a.reserve('42',now).reason,'verify');
 let target,host;
 const shorten=async(t,dest)=>{host=new URL(t).hostname;target=dest;return 'https://short.example/x';};
 for(let i=0;i<3;i++){
  const store=i%2?b:a,bot=String(i%2+1),t=now+i*30*86400000;
  assert.equal(store.nextProvider('42').id,ids[i%2]);
  await verificationLink({d,access:store,user:'42',bot,username:'sample_bot',videoId:1,shorten,now:t});
  const code=new URL(target).searchParams.get('start').slice(2);
  assert.equal(host,['one','two'][i%2]+'.example');
  assert.deepEqual(store.redeem('42',bot,code,t),{mode:'count',credits:10,videoId:1});
  assert.equal(store.redeem('42',bot,code,t),null);
  const failed=b.reserve('42',t);assert.equal(a.remaining('42').earned,9);b.release('42',failed);
  assert.equal(a.remaining('42').earned,10);
  for(let j=0;j<10;j++)assert.equal((j%2?a:b).reserve('42',t+14*86400000).credit,'earned');
  assert.equal(b.reserve('42',t+14*86400000).reason,'verify');
 }
 assert.deepEqual(b.remaining('99'),{free:1,earned:0});
 assert.equal(b.nextProvider('99').id,ids[0]);d.db.close();
});
test('count settings are configurable, persist on reopen, and fall back to time with one provider',async()=>{
 const {mkdtempSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const dir=mkdtempSync(join(tmpdir(),'lustflix-credits-')),path=join(dir,'db.sqlite'),now=Date.UTC(2027,0,1);
 try{
  let d=openDb(path),a=accessStore(d,'master');
  a.setTemplate(template);assert.throws(()=>a.setMode('count'),/two shorteners/);
  const second=a.setTemplate('https://two.example/api?api=k&url={url}');a.setMode('count');
  d.set('verification_enabled','on');d.set('verification_free',2);d.set('verification_grant',3);
  assert.ok(a.reserve('42',now).ok);assert.ok(a.reserve('42',now).ok);
  let target;await verificationLink({d,access:a,user:'42',bot:'1',username:'sample_bot',videoId:1,now,shorten:async(_t,dest)=>{target=dest;return 'https://short.example/x';}});
  const code=new URL(target).searchParams.get('start').slice(2);
  assert.equal(a.redeem('42','1',code,now).credits,3);
  assert.ok(a.reserve('42',now).ok);d.db.close();
  d=openDb(path);a=accessStore(d,'master');assert.equal(a.mode(),'count');assert.deepEqual(a.remaining('42'),{free:0,earned:2});
  d.set('verification_grant',9);assert.equal(a.remaining('42').earned,2);
  a.removeProvider(second);assert.equal(a.mode(),'time');assert.equal(a.reserve('42',now).reason,'verify');
  a.setTemplate('https://three.example/api?api=k&url={url}');assert.equal(a.mode(),'count');assert.equal(a.remaining('42').earned,2);
  a.setMode('time');assert.equal(a.reserve('42',now).reason,'verify');
  a.setMode('count');a.setUser('42','premium',7,now);assert.ok(a.reserve('42',now).premium);assert.equal(a.remaining('42').earned,2);
  a.setUser('42','revoke');d.set('daily_limit',1);assert.equal(a.reserve('42',now).reason,'limit');assert.equal(a.remaining('42').earned,2);
  a.setUser('42','reset');assert.deepEqual(a.remaining('42'),{free:0,earned:0});d.db.close();
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('count mode public delivery and verification UI reflect shared credits',async()=>{
 const {deliveryService}=await import('../src/delivery.js');
 const d=openDb(':memory:'),a=accessStore(d,'master');a.setTemplate(template);a.setTemplate('https://two.example/api?api=k&url={url}');a.setMode('count');d.set('verification_enabled','on');
 d.ingest('-1001',1,{caption:'Sample',video:{file_id:'v',file_unique_id:'u',duration:1,file_size:1}});d.ingest('-1001',2,{caption:'Sample',photo:[{file_id:'p',file_unique_id:'pu'}]});
 const calls=[];let target;
 const api={call:async(m,p)=>{calls.push({m,p});return {};}};
 const shortener=async(_t,dest)=>{target=dest;return 'https://short.example/x';};
 const one=deliveryService({d,api,me:{id:1,username:'one_bot'},master:'master',shortener}),two=deliveryService({d,api,me:{id:2,username:'two_bot'},master:'master',shortener});
 const cb={callback_query:{id:'q',from:{id:42},message:{chat:{id:42,type:'private'},message_id:10},data:'get:1'}};
 await one.handle(cb);assert.equal(calls.filter(x=>x.m==='copyMessage').length,1);
 await two.handle(cb);assert.ok(calls.some(x=>x.p.text?.includes('10 deliveries')));assert.ok(target);
 const msg=text=>({message:{chat:{id:42,type:'private'},from:{id:42},text}});
 await two.handle(msg('/start '+new URL(target).searchParams.get('start')));assert.ok(calls.some(x=>x.p.text?.includes('You unlocked <b>10 deliveries')));
 await one.handle(cb);await two.handle(msg('/profile'));assert.ok(calls.some(x=>x.p.text?.includes('Verified deliveries remaining: <b>9</b>')));
 await one.stop();await two.stop();d.db.close();
});
test('count mode is only offered by the admin panel with multiple providers',async()=>{
 const {shortenerListPanel}=await import('../src/ui.js');const list=[{id:1,name:'one.example'},{id:2,name:'two.example'}];
 const opts={hours:12,mode:'count',free:2,grant:15};
 const view=shortenerListPanel(list,opts);assert.match(view.text,/15 deliveries/);assert.match(view.text,/starter deliveries: <b>2/);assert.ok(view.keys.flat().some(b=>b.callback_data==='admin:grant'));
 const single=shortenerListPanel(list.slice(0,1),opts);assert.match(single.text,/12 hours/);assert.ok(!single.keys.flat().some(b=>b.callback_data==='admin:vmode:count'));
});
