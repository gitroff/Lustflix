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
 a.setTemplate(template);assert.ok(!d.setting('shortener_template').includes('secret'));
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
