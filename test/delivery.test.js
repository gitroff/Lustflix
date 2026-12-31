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
test('invalid replacement leaves current service and stored token unchanged; valid replacement stops it',async()=>{
 const d=openDb(':memory:'),events=[];
 const prepare=async({token})=>{if(token==='invalid')throw Error('Invalid');return {me:{id:token===tokenA?1:2,username:token===tokenA?'one_bot':'two_bot'},api:{}};};
 const build=({me})=>({me,state:'running',start(){events.push('start:'+me.id);},async stop(){events.push('stop:'+me.id);}});
 const manager=deliveryManager({d,master:'master',mainId:99,prepare,build});
 await manager.activate(tokenA);
 await assert.rejects(manager.activate('invalid'));
 assert.deepEqual(events,['start:1']);assert.equal(openToken(d.setting('delivery_token'),'master'),tokenA);
 await manager.activate(tokenB);
 assert.deepEqual(events,['start:1','stop:1','start:2']);assert.equal(manager.status.username,'two_bot');
 assert.equal(openToken(d.setting('delivery_token'),'master'),tokenB);
 await manager.disconnect();assert.equal(d.setting('delivery_token'),undefined);assert.equal(manager.status.state,'unconfigured');d.db.close();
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
