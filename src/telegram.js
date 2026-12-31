export const sleep=ms=>new Promise(r=>setTimeout(r,ms));
export class TelegramError extends Error {
  constructor(code,description,retryAfter){super(description);this.code=code;this.retryAfter=retryAfter;}
}
export function telegram(token) {
  const base='https://api.telegram.org/bot'+token+'/';
  // Separate long polling from outgoing traffic; no token in logs.
  let tail=Promise.resolve();
  let floodUntil=0;
  async function request(method,body,signal) {
    let response;
    try { response=await fetch(base+method,{method:'POST',body:body instanceof FormData?body:JSON.stringify(body),headers:body instanceof FormData?{}:{'Content-Type':'application/json'},signal:signal??AbortSignal.timeout(65000)}); }
    catch { throw new Error('Telegram network request failed'); }
    const result=await response.json();
    if(!result.ok)throw new TelegramError(result.error_code??response.status,result.description??'Telegram error',result.parameters?.retry_after);
    return result.result;
  }
  async function outgoing(method,body) {
    for(let attempt=0;;attempt++){
      const wait=floodUntil-Date.now();if(wait>0)await sleep(wait);
      try{return await request(method,body);}
      catch(e){if(e.code!==429||!e.retryAfter||attempt>=4)throw e;floodUntil=Math.max(floodUntil,Date.now()+(e.retryAfter+1)*1000);}
    }
  }
  return {call(method,body={}) {
    if(method==='getUpdates')return request(method,body,AbortSignal.timeout(70000));
    const task=tail.then(()=>outgoing(method,body));tail=task.catch(()=>{});return task;
  },async download(id){
    const f=await outgoing('getFile',{file_id:id});
    const response=await fetch('https://api.telegram.org/file/bot'+token+'/'+f.file_path,{signal:AbortSignal.timeout(65000)});
    if(!response.ok)throw new Error('Backup download failed');
    return Buffer.from(await response.arrayBuffer());
  }};
}
