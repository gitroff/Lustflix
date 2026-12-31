import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openDb} from '../src/db.js';
import {sealToken,openToken,deliveryManager,photoCache,deliveryService,prepareDelivery} from '../src/delivery.js';

const tokenA='12345:'+ 'A'.repeat(25),tokenB='67890:'+ 'B'.repeat(25);
test('delivery token is encrypted with authenticated encryption',()=>{
 const stored=sealToken(tokenA,'master');
 assert.ok(!stored.includes(tokenA));
 assert.equal(openToken(stored,'master'),tokenA);
 assert.notEqual(sealToken(tokenA,'master'),stored);
 assert.throws(()=>openToken(stored,'wrong-master'));
});
test('thumbnail cache uses bot identity, not main bot file IDs',async()=>{
 const d=openDb(':memory:');d.set('dump','-1009');
 const row={chat:'-1001',photo_mid:123,photo_file:'main-photo'};
 let calls=0;
 const make=bot=>photoCache(d,bot,async(method,p)=>{calls++;assert.equal(method,'forwardMessage');assert.equal(p.from_chat_id,row.chat);assert.equal(p.chat_id,'-1009');return {photo:[{file_id:'photo-'+bot}]};});
 const a=make('1'),b=make('2');
 assert.equal(await a.get(row),'photo-1');
 assert.equal(await a.get(row),'photo-1');
 assert.equal(await b.get(row),'photo-2');
 assert.equal(calls,2);
 a.clear(row);assert.equal(await a.get(row),'photo-1');assert.equal(calls,3);d.db.close();
});
test('multiple bots run together and replacing one leaves the other active',async()=>{
 const d=openDb(':memory:'),events=[];
 const tokenC='99999:'+ 'C'.repeat(25);
 const prepare=async({token})=>{if(token==='invalid')throw Error('Invalid');return {me:{id:token.split(':')[0],username:'bot_'+token.split(':')[0]},api:{}};};
 const build=({me})=>({me,state:'running',start(){events.push('start:'+me.id);},async stop(){events.push('stop:'+me.id);}});
 const manager=deliveryManager({d,master:'master',mainId:99,prepare,build});
 await manager.activate(tokenA);await manager.activate(tokenB);
 assert.equal(manager.status.online,2);
 await assert.rejects(manager.activate('invalid',{replaceId:'12345'}));
 assert.deepEqual(events,['start:12345','start:67890']);
 assert.equal(openToken(d.get('SELECT sealed_token FROM delivery_bots WHERE bot_id=?','12345').sealed_token,'master'),tokenA);
 await manager.activate(tokenC,{replaceId:'12345'});
 assert.deepEqual(events,['start:12345','start:67890','stop:12345','start:99999']);
 assert.equal(manager.status.online,2);
 assert.equal(d.get('SELECT 1 FROM delivery_bots WHERE bot_id=?','12345'),undefined);
 await manager.disconnect('99999');assert.equal(manager.status.count,1);assert.equal(manager.list()[0].id,'67890');
 await manager.stop();d.db.close();
});
test('legacy single delivery token migrates to the bot registry',async()=>{
 const d=openDb(':memory:');d.set('delivery_token',sealToken(tokenA,'master'));d.set('delivery_username','old_bot');
 const prepare=async()=>({me:{id:12345,username:'old_bot'},api:{}});
 const build=({me})=>({me,state:'running',start(){},async stop(){}});
 const manager=deliveryManager({d,master:'master',mainId:99,prepare,build});await manager.restore();
 assert.equal(manager.status.online,1);assert.equal(d.setting('delivery_token'),undefined);
 assert.equal(openToken(d.get('SELECT sealed_token FROM delivery_bots').sealed_token,'master'),tokenA);
 await manager.stop();d.db.close();
});
test('candidate requires distinct bot and posting permission in dump',async()=>{
 const d=openDb(':memory:');d.set('dump','-1009');d.run('INSERT INTO sources VALUES(?,?)','-1001','Archive');
 const factory=(_token)=>({call:async(method,p)=>{
   if(method==='getMe')return {id:5,is_bot:true,username:'public_bot'};
   if(method==='getChatMember')return {status:'administrator',can_post_messages:p.chat_id!=='-1009'};
 }});
 await assert.rejects(prepareDelivery({token:tokenA,mainId:5,d,clientFactory:factory}),/different/);
 await assert.rejects(prepareDelivery({token:tokenA,mainId:6,d,clientFactory:factory}),/Missing/);
 d.db.close();
});
test('public bot ignores admin commands and callbacks; delivers from source with filter',async()=>{
 const d=openDb(':memory:');d.set('dump','-1009');
 d.ingest('-1001',1,{caption:'Example\nhttps://videonext.in/s/123',video:{file_id:'v',file_unique_id:'u',duration:1,file_size:5}});
 d.ingest('-1001',2,{caption:'Example\nhttps://videonext.in/s/123',photo:[{file_id:'p',file_unique_id:'pu'}]});
 const calls=[],api={call:async(m,p)=>{calls.push({m,p});if(m==='forwardMessage')return {photo:[{file_id:'delivery-photo'}]};if(m==='sendPhoto')return {message_id:101};return {};}};
 const bot=deliveryService({d,api,me:{id:5,username:'public_bot'}});
 const msg=text=>({message:{chat:{id:42,type:'private'},from:{id:42},text}});
 const cb=data=>({callback_query:{id:'x',from:{id:42},message:{chat:{id:42,type:'private'},message_id:101},data}});
 await bot.handle(msg('/admin'));await bot.handle(cb('admin:togglelinks'));
 assert.deepEqual(calls.map(x=>x.m),['answerCallbackQuery']);assert.equal(d.setting('hide_videonext_links'),undefined);
 await bot.handle(msg('/browse'));assert.equal(calls.find(x=>x.m==='sendPhoto').p.photo,'delivery-photo');
 await bot.handle(cb('get:1'));const sent=calls.find(x=>x.m==='copyMessage');assert.equal(sent.p.from_chat_id,'-1001');assert.equal(sent.p.caption,'Example');
 await bot.stop();d.db.close();
});

test('required channels include all roles, deduplicate and exclude backup-only channel',async()=>{
 const {requiredDeliveryChannels,inspectDelivery}=await import('../src/delivery.js');
 const d=openDb(':memory:');
 d.set('dump','-1009');d.set('dump_title','Private dump');d.set('backup','-1008');
 d.run('INSERT INTO sources VALUES(?,?)','-1001','Archive A');
 d.run('INSERT INTO sources VALUES(?,?)','-1002','Archive B');
 d.run('INSERT INTO force_channels VALUES(?,?,?)','-1001','Archive A','https://t.me/a');
 d.run('INSERT INTO force_channels VALUES(?,?,?)','-1003','Subscribe','https://t.me/b');
 const rows=requiredDeliveryChannels(d);
 assert.equal(rows.length,4);
 assert.equal(rows.find(r=>r.chat==='-1009').needsPost,true);
 assert.deepEqual(rows.find(r=>r.chat==='-1001').roles,['Archive','Required subscription']);
 assert.ok(!rows.some(r=>r.chat==='-1008'));
 const calls=[];
 const factory=()=>({call:async(method,p)=>{
   calls.push(method);
   if(method==='getMe')return {id:5,is_bot:true,username:'test_bot'};
   if(p.chat_id==='-1009')return {status:'administrator',can_post_messages:false};
   if(p.chat_id==='-1001')return {status:'member'};
   if(p.chat_id==='-1003')throw Error('unavailable');
   return {status:'administrator'};
 }});
 const report=await inspectDelivery({token:tokenA,mainId:6,d,clientFactory:factory});
 assert.equal(report.ok,false);
 assert.deepEqual(report.channels.map(c=>c.status),['no_post','not_admin','pass','unreachable']);
 assert.deepEqual(calls,['getMe','getChatMember','getChatMember','getChatMember','getChatMember']);
 assert.equal(d.get('SELECT count(*) n FROM delivery_bots').n,0);
 d.db.close();
});
test('permission test passes only after dump is configured and every channel passes',async()=>{
 const {inspectDelivery,prepareDelivery}=await import('../src/delivery.js');
 const d=openDb(':memory:');let posting=false;
 const factory=()=>({call:async(method)=>method==='getMe'?{id:5,is_bot:true,username:'test_bot'}:method==='getChatMember'?{status:'administrator',can_post_messages:posting}:true});
 const opts={token:tokenA,mainId:6,d,clientFactory:factory};
 assert.equal((await inspectDelivery(opts)).channels[0].status,'unconfigured');
 d.set('dump','-1009');posting=true;
 assert.equal((await inspectDelivery(opts)).ok,true);
 posting=false;await assert.rejects(prepareDelivery(opts),/Missing/);
 d.db.close();
});

test('public UI keeps catalog paging in place and account refresh edits one text panel',async()=>{
 const d=openDb(':memory:');d.set('dump','-1009');
 for(let i=1;i<=2;i++){
  d.ingest('-1001',i*2-1,{caption:'Sample '+i,video:{file_id:'v'+i,file_unique_id:'u'+i,duration:125,file_size:500}});
  d.ingest('-1001',i*2,{caption:'Sample '+i,photo:[{file_id:'p'+i,file_unique_id:'pu'+i}]});
 }
 const calls=[],api={call:async(m,p)=>{calls.push({m,p});if(m==='forwardMessage')return {photo:[{file_id:'photo'+p.message_id}]};if(m==='sendPhoto')return {message_id:101};return {};}};
 const bot=deliveryService({d,api,me:{id:5,username:'public_bot'}});
 const msg=text=>({message:{chat:{id:42,type:'private'},from:{id:42,first_name:'Test <name>'},text}});
 const cb=(data,mid=101,text)=>({callback_query:{id:'x',from:{id:42,first_name:'Test <name>'},message:{chat:{id:42,type:'private'},message_id:mid,text},data}});
 await bot.handle(msg('/start'));assert.match(calls.at(-1).p.text,/Test &lt;name&gt;/);
 await bot.handle(cb('browse',100,'Home'));assert.equal(calls.at(-1).m,'sendPhoto');
 await bot.handle(cb('nav:next:2'));assert.equal(calls.at(-1).m,'editMessageMedia');assert.equal(calls.at(-1).p.message_id,101);assert.match(calls.at(-1).p.media.caption,/Sample 1/);
 assert.equal(calls.filter(x=>x.m==='sendPhoto').length,1);
 await bot.handle(cb('profile'));assert.match(calls.at(-1).p.text,/MY ACCOUNT/);
 await bot.handle(cb('profile',102,'Account'));assert.equal(calls.at(-1).m,'editMessageText');assert.equal(calls.at(-1).p.message_id,102);
 await bot.handle(cb('search',102,'Account'));await bot.handle(cb('profile',102,'Search'));
 const length=calls.length;await bot.handle(msg('not a search'));assert.equal(calls.length,length);
 await bot.stop();d.db.close();
});
