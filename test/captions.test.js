import {test} from 'node:test';
import assert from 'node:assert/strict';
import {filterCaption,deliveryPayload} from '../src/captions.js';
import {catalogPanel,adminPanel} from '../src/ui.js';
const url='https://videonext.in/s/example123';
const raw='☁️ DEVX · TELEGRAM VIDEO\n\n🎬 Example title\n⏱ 31:14\n\n🔗 '+url;
test('filters share links and their now-empty label, retaining video details',()=>{
 assert.equal(filterCaption(raw),'☁️ DEVX · TELEGRAM VIDEO\n\n🎬 Example title\n⏱ 31:14');
 assert.equal(filterCaption(raw,false),raw);
 assert.equal(filterCaption('Link: '+url+'\nOther text'),'Other text');
 assert.equal(filterCaption('Info https://example.com/s/abc\n'+url),'Info https://example.com/s/abc');
 assert.equal(filterCaption('Title 🔗 '+url),'Title');
});
test('removes multiple share links and query strings but not other domains',()=>{
 assert.equal(filterCaption('https://www.videonext.in/s/abc?x=1\nhttp://VIDEONEXT.IN/s/xyz#tag'),'');
 assert.equal(filterCaption('https://videonext.in.example/s/abc https://videonext.in/home'),'https://videonext.in.example/s/abc https://videonext.in/home');
});
test('delivery explicitly overrides caption only when option is enabled',()=>{
 const v={chat:'-1001',video_mid:33,title:raw};
 assert.deepEqual(deliveryPayload('42',v,true),{chat_id:'42',from_chat_id:'-1001',message_id:33,caption:filterCaption(raw)});
 assert.deepEqual(deliveryPayload('42',v,false),{chat_id:'42',from_chat_id:'-1001',message_id:33});
 assert.equal(v.title,raw);
});
test('catalog and owner toggle reflect setting',()=>{
 const entry={row:{id:1,title:raw,duration:1874,size:100},total:1,position:1};
 assert.ok(!catalogPanel(entry).caption.includes('videonext.in'));
 assert.ok(catalogPanel(entry,'',false).caption.includes('videonext.in'));
 assert.ok(adminPanel({hideLinks:true}).keys.flat().some(b=>b.text.includes('links: ON')));
 assert.ok(adminPanel({hideLinks:false}).keys.flat().some(b=>b.text.includes('links: OFF')));
});
