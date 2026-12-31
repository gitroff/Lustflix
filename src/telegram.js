import {setTimeout as abortableDelay} from 'node:timers/promises';
export const sleep=ms=>new Promise(r=>setTimeout(r,ms));
export class TelegramError extends Error {
  constructor(code,description,retryAfter){super(description);this.code=code;this.retryAfter=retryAfter;}
}
export function isMissingForward(e) {
  return e.code===400&&/message to forward not found|message_id_invalid|message is not found|message can't be forwarded/i.test(e.message);
}
// Only these outgoing calls can create or edit a message in the current bot.
const chatMethods=new Set(['sendMessage','sendPhoto','sendDocument','sendVideo','forwardMessage','copyMessage','editMessageText','editMessageMedia','editMessageCaption','editMessageReplyMarkup']);
const chatInterval=1050;
const globalInterval=50;
const missingInterval=250;
export function telegram(token,{fetcher=fetch,now=()=>performance.now(),delay=sleep,chatSchedule=new Map()}={}) {
  const base='https://api.telegram.org/bot'+token+'/';
  let tail=Promise.resolve();
  let floodUntil=0,nextGlobal=0;
  const nextChat=chatSchedule;
  async function request(method,body,signal) {
    let response;
    try { response=await fetcher(base+method,{method:'POST',body:body instanceof FormData?body:JSON.stringify(body),headers:body instanceof FormData?{}:{'Content-Type':'application/json'},signal:signal??AbortSignal.timeout(65000)}); }
    catch { throw new Error('Telegram network request failed'); }
    const result=await response.json();
    if(!result.ok)throw new TelegramError(result.error_code??response.status,result.description??'Telegram error',result.parameters?.retry_after);
    return result.result;
  }
  function destination(method,body) {
    if(!chatMethods.has(method))return null;
    const id=body instanceof FormData?body.get('chat_id'):body.chat_id;
    return id==null?null:String(id);
  }
  async function outgoing(method,body,signal) {
    const chat=destination(method,body);
    for(let attempt=0;;attempt++){
      while(true){
        signal?.throwIfAborted();
        const wait=Math.max(nextGlobal,floodUntil,chat===null?0:(nextChat.get(chat)??0))-now();
        if(wait<=0)break;
        if(signal)await abortableDelay(Math.ceil(wait),undefined,{signal});else await delay(Math.ceil(wait));
      }
      const started=now();
      nextGlobal=started+globalInterval; // 20 outgoing API calls/s maximum, not including long polling
      if(chat!==null){
        // Drop expired entries so the limiter doesn't grow with the user base.
        if(nextChat.size>=1000)for(const [key,until] of nextChat)if(until<=started)nextChat.delete(key);
        nextChat.set(chat,started+chatInterval);
      }
      try{return await request(method,body,signal?AbortSignal.any([signal,AbortSignal.timeout(65000)]):undefined);}
      catch(e){
        // Explicitly rejected forwards did not create a post. Keep a slower probe
        // pace, but don't impose the full message interval on empty ID ranges.
        if(chat!==null&&method==='forwardMessage'&&isMissingForward(e)&&nextChat.get(chat)===started+chatInterval)nextChat.set(chat,started+missingInterval);
        if(e.code!==429)throw e;
        const retry=Number(e.retryAfter);
        floodUntil=Math.max(floodUntil,now()+((Number.isFinite(retry)&&retry>0?retry:5)+1)*1000);
        // Always retain cooldown, even when this request has exhausted retries.
        if(attempt>=4)throw e;
      }
    }
  }
  function call(method,body={},signal) {
    if(method==='getUpdates')return request(method,body,signal?AbortSignal.any([signal,AbortSignal.timeout(70000)]):AbortSignal.timeout(70000));
    const task=tail.then(()=>outgoing(method,body,signal));tail=task.catch(()=>{});return task;
  }
  return {call,async download(id){
    const f=await call('getFile',{file_id:id});
    const response=await fetcher('https://api.telegram.org/file/bot'+token+'/'+f.file_path,{signal:AbortSignal.timeout(65000)});
    if(!response.ok)throw new Error('Backup download failed');
    return Buffer.from(await response.arrayBuffer());
  }};
}
