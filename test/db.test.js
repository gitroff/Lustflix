import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openDb} from '../src/db.js';
const video=(caption,id)=>({caption,video:{file_id:'v'+id,file_unique_id:'u'+id,duration:70,file_size:100}});
const photo=(caption,id)=>({caption,photo:[{file_id:'p'+id,file_unique_id:'pu'+id}]});
test('pairs in both orders, deduplicates and searches',()=>{
 const d=openDb(':memory:');
 assert.equal(d.ingest('a',1,video('Sample title',1)),'pending');
 assert.equal(d.ingest('a',2,photo('sample  title',2)),'indexed');
 assert.equal(d.ingest('a',2,photo('sample title',2)),'duplicates');
 assert.equal(d.ingest('a',3,photo('Other title',3)),'pending');
 assert.equal(d.ingest('a',4,video('Other title',4)),'indexed');
 assert.equal(d.browse('sample').row.video_mid,1);
 assert.equal(d.browse('').total,2);
 assert.equal(d.browse('',d.browse('').row.id,'next').row.video_mid,1);
 assert.equal(d.browse('',1,'next').row,undefined);
 d.db.close();
});
test('does not pair across channels or distant messages',()=>{
 const d=openDb(':memory:');
 d.ingest('a',1,video('Same',1));d.ingest('b',2,photo('Same',2));d.ingest('a',100,photo('Same',3));
 assert.equal(d.browse('').total,0);d.db.close();
});
