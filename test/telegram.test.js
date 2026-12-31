import {test} from 'node:test';
import assert from 'node:assert/strict';
import {telegram} from '../src/telegram.js';

function simulator(responses=[],latency=200){
  let time=0;
  const calls=[];
  const tg=telegram('test-token',{
    now:()=>time,
    delay:async ms=>{time+=ms;},
    fetcher:async (url,opts)=>{
      calls.push({method:url.split('/').at(-1),at:time});
      time+=latency;
      const response=responses.shift()??{ok:true,result:{}};
      return {json:async()=>response,status:response.error_code??200};
    }
  });
  return {tg,calls};
}
const forward=(tg,id=1)=>tg.call('forwardMessage',{chat_id:'-1001',from_chat_id:'-1002',message_id:id});
test('dense indexing uses start-to-start pacing, not latency plus fixed sleep',async()=>{
  const {tg,calls}=simulator();
  for(let i=1;i<=4;i++)await forward(tg,i);
  assert.deepEqual(calls.map(c=>c.at),[0,1050,2100,3150]);
});
test('a missing source ID is probed no faster than four times/sec',async()=>{
  const missing={ok:false,error_code:400,description:'message to forward not found'};
  const {tg,calls}=simulator([missing,missing,{ok:true,result:{}},{ok:true,result:{}}],30);
  await assert.rejects(forward(tg));
  await assert.rejects(forward(tg,2));
  await forward(tg,3);await forward(tg,4);
  assert.deepEqual(calls.map(c=>c.at),[0,250,500,1550]);
});
test('outgoing calls share per-chat pacing and global request gap',async()=>{
  const {tg,calls}=simulator([],0);
  await Promise.all([forward(tg),tg.call('sendMessage',{chat_id:'55',text:'x'}),forward(tg,2)]);
  assert.deepEqual(calls.map(c=>c.at),[0,50,1050]);
});
test('429 waits full retry_after plus margin without a capped delay',async()=>{
  const {tg,calls}=simulator([{ok:false,error_code:429,description:'Flood',parameters:{retry_after:90}}],0);
  await forward(tg);
  assert.deepEqual(calls.map(c=>c.at),[0,91000]);
});
test('cooldown survives the final exhausted retry',async()=>{
  const flood={ok:false,error_code:429,description:'Flood',parameters:{retry_after:2}};
  const {tg,calls}=simulator(Array(5).fill(flood),0);
  await assert.rejects(forward(tg));
  await tg.call('sendMessage',{chat_id:'55',text:'x'});
  assert.deepEqual(calls.map(c=>c.at),[0,3000,6000,9000,12000,15000]);
});

test('both bots coordinate dispatches to the shared dump channel',async()=>{
  let now=0;const calls=[];const chatSchedule=new Map();
  const opts={chatSchedule,now:()=>now,delay:async ms=>{now+=ms;},fetcher:async()=>{calls.push(now);return {json:async()=>({ok:true,result:{}})};}};
  const main=telegram('main',opts),delivery=telegram('delivery',opts);
  await forward(main);await forward(delivery);await forward(main);
  assert.deepEqual(calls,[0,1050,2100]);
});
