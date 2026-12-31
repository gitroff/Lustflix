import {test} from 'node:test';
import assert from 'node:assert/strict';
import {catalogPanel,homePanel,adminPanel,indexPanel,channelsPanel,progress,clip,duration,size} from '../src/ui.js';
const row={id:7,title:'A < B & "example"',size:1073741824,duration:125};
test('catalog HTML escapes text and disables unavailable navigation',()=>{
 const p=catalogPanel({row,position:1,total:2},'<query>');
 assert.match(p.caption,/A &lt; B &amp; &quot;example&quot;/);
 assert.match(p.caption,/&lt;query&gt;/);
 assert.match(p.caption,/02:05/);
 assert.match(p.caption,/1.00 GiB/);
 assert.equal(p.keys[1][0].callback_data,'noop');
 assert.equal(p.keys[1][2].callback_data,'nav:next:7');
 const last=catalogPanel({row,position:2,total:2});
 assert.equal(last.keys[1][0].callback_data,'nav:prev:7');
 assert.equal(last.keys[1][2].callback_data,'noop');
});
test('long Unicode captions fit Telegram caption limit, even with HTML entities',()=>{
 const p=catalogPanel({row:{...row,title:'🔹<&'.repeat(1000)},position:1,total:10},'🔹'.repeat(1000));
 const visible=p.caption.replace(/<[^>]+>/g,'').replace(/&(?:lt|gt|amp|quot);/g,'x');
 assert.ok(visible.length<=1024);
 assert.equal(clip('hello',5),'hello');
 assert.ok(!clip('😀😀😀',4).includes('\uFFFD'));
});
test('admin menu only appears for owner',()=>{
 assert.ok(homePanel(10,true).keys.flat().some(b=>b.callback_data==='admin:home'));
 assert.ok(!homePanel(10,false).keys.flat().some(b=>b.callback_data.startsWith('admin:')));
 assert.match(adminPanel({videos:5,users:2,sources:1,state:'running'}).text,/Running/);
});
test('index controls depend on job state and progress is bounded',()=>{
 const j={first:1,last:100,next:51,indexed:20,duplicates:0,skipped:0,errors:0,state:'running',reason:'<test>'};
 const p=indexPanel(j);
 assert.match(p.text,/50.0%/);
 assert.match(p.text,/&lt;test&gt;/);
 assert.ok(p.keys.flat().some(b=>b.callback_data==='admin:pause'));
 assert.ok(indexPanel({...j,state:'paused'}).keys.flat().some(b=>b.callback_data==='admin:resume'));
 assert.ok(!indexPanel({...j,state:'complete'}).keys.flat().some(b=>b.callback_data==='admin:stop'));
 assert.equal(progress(110,100).pct,'100.0%');
});
test('channel settings escape names',()=>{
 const p=channelsPanel([{title:'<archive>',chat:'-1001'}],'-1002',null);
 assert.match(p.text,/&lt;archive&gt;/);
 assert.ok(p.keys.flat().some(b=>b.callback_data==='admin:backupchannel'));
});

test('delivery setup paginates all required channels and only offers activation after success',async()=>{
 const {deliverySetupPanel}=await import('../src/ui.js');
 const channels=Array.from({length:10},(_,i)=>({chat:String(-100-i),title:'Archive <'+i+'>',roles:['Archive'],needsPost:i===0,status:i===0?'no_post':'pass'}));
 const first=deliverySetupPanel({id:'abc',channels,hasToken:true,tested:true});
 assert.match(first.text,/Archive &lt;0&gt;/);assert.match(first.text,/Posting permission missing/);
 assert.match(first.text,/Admin \+ Post messages/);
 assert.ok(!first.keys.flat().some(b=>b.callback_data.startsWith('admin:da:')));
 assert.ok(first.keys.flat().some(b=>b.callback_data==='admin:dt:abc'));
 const second=deliverySetupPanel({id:'abc',channels:channels.map(c=>({...c,status:'pass'})),page:1,hasToken:true,tested:true,passed:true});
 assert.match(second.text,/Archive &lt;9&gt;/);
 assert.ok(second.keys.flat().some(b=>b.callback_data==='admin:da:abc'));
});

test('admin monetization panel and shortener back button use the new label',async()=>{
 const {adminPanel,accessPanel,shortenerListPanel}=await import('../src/ui.js');
 const admin=adminPanel({videos:0,users:0,sources:0});
 assert.ok(admin.keys.flat().some(b=>b.text==='🤑 Monetization'&&b.callback_data==='admin:monetization'));
 const view=accessPanel({enabled:true,configured:true,hours:12,limit:0,providerCount:2,mode:'count',free:1,grant:10});
 assert.match(view.text,/MONETIZATION/);
 assert.match(view.text,/10 deliveries/);
 assert.ok(view.keys.flat().some(b=>b.callback_data==='admin:users'));
 assert.ok(shortenerListPanel([]).keys.flat().some(b=>b.callback_data==='admin:monetization'));
});

test('catalog cards normalize known archive headings without hiding meaningful metadata',()=>{
 const title='☁️ DEVX · TELEGRAM VIDEO\n\n🎬 Example title\n⏱ 02:05\nOther note';
 const view=catalogPanel({row:{...row,title},total:3,position:2},'',true,{premium:true});
 assert.ok(!view.caption.includes('DEVX'));assert.ok(view.caption.includes('Example title'));
 assert.equal((view.caption.match(/02:05/g)||[]).length,1);
 assert.match(view.caption,/Other note/);assert.match(view.caption,/Premium/);
 assert.ok(view.keys.flat().some(b=>b.callback_data==='profile'));
 assert.match(catalogPanel({row:{...row,title,duration:0},total:1,position:1}).caption,/02:05/);
});
test('home and account panels safely show actual plan, credits and daily quota',async()=>{
 const {accountPanel,verificationPanel,verifiedPanel,userPanel}=await import('../src/ui.js');
 const a={premium:false,enabled:true,mode:'count',free:1,earned:9,limit:15,used:3,dailyRemaining:12,nextProvider:'<provider>'};
 assert.match(homePanel(1234,false,{name:'<name>',account:a}).text,/&lt;name&gt;/);
 assert.match(homePanel(1234,false,{account:a}).text,/10 deliveries remaining/);
 const view=accountPanel(a);assert.match(view.text,/Verified deliveries remaining: <b>9/);assert.match(view.text,/3 \/ 15/);assert.match(view.text,/&lt;provider&gt;/);
 const premium=accountPanel({...a,premium:true,premiumUntil:253402300799000});assert.match(premium.text,/Lifetime/);assert.match(premium.text,/Unlimited/);assert.ok(!premium.text.includes('Next verification'));
 assert.match(accountPanel({...a,enabled:false}).text,/Not required/);
 assert.match(accountPanel({...a,mode:'time',verified:true,verifiedUntil:Date.UTC(2027,0,1)}).text,/2027-01-01/);
 const unlock=verificationPanel({provider:'example',mode:'count',grant:10,hours:12,link:'https://short.example/x'});assert.match(unlock.text,/10 deliveries/);assert.equal(unlock.keys[0][0].url,'https://short.example/x');
 assert.equal(verifiedPanel({mode:'count',credits:10,videoId:4}).keys[0][0].callback_data,'get:4');
 assert.match(userPanel({user_id:'42',banned:0,premium_until:0,verified_until:0},1,{free:0,earned:8}).text,/Verified credits: <b>8/);
});
