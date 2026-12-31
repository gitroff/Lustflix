import {createHash,createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
const key=master=>createHash('sha256').update('lustflix:delivery-token:v1\0').update(master).digest();
export function sealToken(token,master){
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key(master),iv);
  const ciphertext=Buffer.concat([cipher.update(token,'utf8'),cipher.final()]);
  return [iv,cipher.getAuthTag(),ciphertext].map(b=>b.toString('base64url')).join('.');
}
export function openToken(sealed,master){
  const [iv,tag,data]=sealed.split('.').map(x=>Buffer.from(x,'base64url'));
  const decipher=createDecipheriv('aes-256-gcm',key(master),iv);decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data),decipher.final()]).toString('utf8');
}
