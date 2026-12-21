'use strict';
/** Web Push (RFC 8291/8292) without external dependencies.
 * VAPID keys: env VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY win; otherwise a
 * per-org pair is generated once and kept in push_vapid_keys (private key
 * is never returned by any API). Subscriptions are per courier user. */
const crypto = require('node:crypto');
const { now } = require('./db');
const { audit } = require('./audit');

const err=(m,c='VALIDATION')=>{const e=new Error(m);e.code=c;return e;};
const b64u=buf=>Buffer.from(buf).toString('base64url');
const fromB64u=s=>Buffer.from(String(s||''),'base64url');

function generateVapidKeys(){
  const {publicKey,privateKey}=crypto.generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const pub=publicKey.export({type:'spki',format:'der'});
  // SPKI DER ends with the 65-byte uncompressed point.
  const point=pub.subarray(pub.length-65);
  const jwk=privateKey.export({format:'jwk'});
  return {public_key:b64u(point),private_key:jwk.d};
}
async function vapidKeys(db,orgId,env=process.env){
  if(env.VAPID_PUBLIC_KEY&&env.VAPID_PRIVATE_KEY)
    return {public_key:env.VAPID_PUBLIC_KEY,private_key:env.VAPID_PRIVATE_KEY,source:'env'};
  let row=await db.prepare('SELECT * FROM push_vapid_keys WHERE org_id=?').get(orgId);
  if(!row){
    const k=generateVapidKeys();
    await db.prepare(`INSERT INTO push_vapid_keys(org_id,public_key,private_key,created_at)
      VALUES(?,?,?,?) ON CONFLICT(org_id) DO NOTHING`).run(orgId,k.public_key,k.private_key,now());
    row=await db.prepare('SELECT * FROM push_vapid_keys WHERE org_id=?').get(orgId);
  }
  return {public_key:row.public_key,private_key:row.private_key,source:'generated'};
}
async function pushConfig(db,user,env=process.env){
  const k=await vapidKeys(db,user.org_id,env);
  const n=Number((await db.prepare('SELECT COUNT(*) n FROM push_subscriptions WHERE org_id=? AND user_id=?')
    .get(user.org_id,user.id)).n);
  return {enabled:true,public_key:k.public_key,subscriptions:n,
    note:'إشعارات Web Push تعمل بعد إذن المندوب وتثبيت التطبيق/المتصفح الداعم؛ عند عدم الدعم يعمل التحديث الدوري والصوت والاهتزاز داخل التطبيق وواتساب يدوي'};
}
function validateSubscription(sub){
  const endpoint=String(sub?.endpoint||'');
  let u; try{u=new URL(endpoint);}catch{throw err('اشتراك إشعارات غير صالح');}
  if(u.protocol!=='https:') throw err('اشتراك الإشعارات يجب أن يكون HTTPS');
  const p256dh=String(sub?.keys?.p256dh||''),auth=String(sub?.keys?.auth||'');
  if(fromB64u(p256dh).length!==65||fromB64u(p256dh)[0]!==4) throw err('مفتاح اشتراك الإشعارات غير صالح');
  if(fromB64u(auth).length<16) throw err('سر اشتراك الإشعارات غير صالح');
  return {endpoint,p256dh,auth};
}
async function subscribe(db,user,sub){
  if(user.role!=='courier') throw err('اشتراك إشعارات المندوب لحساب مندوب فقط','FORBIDDEN');
  const v=validateSubscription(sub);
  await vapidKeys(db,user.org_id);
  await db.prepare(`INSERT INTO push_subscriptions(org_id,user_id,endpoint,p256dh,auth,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET org_id=excluded.org_id,
    user_id=excluded.user_id,p256dh=excluded.p256dh,auth=excluded.auth,updated_at=excluded.updated_at`)
    .run(user.org_id,user.id,v.endpoint,v.p256dh,v.auth,now(),now());
  await audit(db,{orgId:user.org_id,userId:user.id,action:'courier.push.subscribe'});
  return {ok:true,subscribed:true};
}
async function unsubscribe(db,user,endpoint){
  if(user.role!=='courier') throw err('اشتراك إشعارات المندوب لحساب مندوب فقط','FORBIDDEN');
  const r=await db.prepare('DELETE FROM push_subscriptions WHERE org_id=? AND user_id=? AND endpoint=?')
    .run(user.org_id,user.id,String(endpoint||''));
  return {ok:true,removed:Number(r.changes)>0};
}
function vapidJwt(endpoint,keys,env=process.env){
  const aud=new URL(endpoint).origin;
  const header=b64u(JSON.stringify({typ:'JWT',alg:'ES256'}));
  const payload=b64u(JSON.stringify({aud,exp:Math.floor(Date.now()/1000)+12*3600,
    sub:env.VAPID_SUBJECT||'mailto:admin@durat.local'}));
  const data=`${header}.${payload}`;
  const pub=fromB64u(keys.public_key);
  const key=crypto.createPrivateKey({format:'jwk',key:{kty:'EC',crv:'P-256',
    x:b64u(pub.subarray(1,33)),y:b64u(pub.subarray(33,65)),d:keys.private_key}});
  const sig=crypto.sign('sha256',Buffer.from(data),{key,dsaEncoding:'ieee-p1363'});
  return `${data}.${b64u(sig)}`;
}
function hkdf(ikm,salt,info,len){
  const prk=crypto.createHmac('sha256',salt).update(ikm).digest();
  return crypto.createHmac('sha256',prk).update(Buffer.concat([Buffer.from(info),Buffer.from([1])])).digest().subarray(0,len);
}
/** Encrypt payload per RFC 8291 aes128gcm. Exported for tests. */
function encryptPayload(sub,payload){
  const uaPublic=fromB64u(sub.p256dh),authSecret=fromB64u(sub.auth);
  const ecdh=crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const asPublic=ecdh.getPublicKey();
  const shared=ecdh.computeSecret(uaPublic);
  const ikm=hkdf(shared,authSecret,Buffer.concat([
    Buffer.from('WebPush: info\0'),uaPublic,asPublic]),32);
  const salt=crypto.randomBytes(16);
  const cek=hkdf(ikm,salt,'Content-Encoding: aes128gcm\0',16);
  const nonce=hkdf(ikm,salt,'Content-Encoding: nonce\0',12);
  const cipher=crypto.createCipheriv('aes-128-gcm',cek,nonce);
  const plain=Buffer.concat([Buffer.from(payload),Buffer.from([2])]);
  const encrypted=Buffer.concat([cipher.update(plain),cipher.final(),cipher.getAuthTag()]);
  const header=Buffer.alloc(16+4+1);
  salt.copy(header,0); header.writeUInt32BE(4096,16); header[20]=asPublic.length;
  return Buffer.concat([header,asPublic,encrypted]);
}
async function sendToUser(db,{orgId,userId,title,body=null,url='/courier',kind='notification'},env=process.env,fetchImpl=fetch){
  const subs=await db.prepare('SELECT * FROM push_subscriptions WHERE org_id=? AND user_id=?').all(orgId,userId);
  if(!subs.length) return {sent:0,subscriptions:0};
  const keys=await vapidKeys(db,orgId,env);
  const payload=JSON.stringify({title,body:body||'',url,kind,at:now()});
  let sent=0,removed=0,failed=0;
  for(const sub of subs){
    try{
      const r=await fetchImpl(sub.endpoint,{method:'POST',headers:{
        Authorization:`vapid t=${vapidJwt(sub.endpoint,keys,env)}, k=${keys.public_key}`,
        TTL:'3600',Urgency:'high','Content-Encoding':'aes128gcm',
        'Content-Type':'application/octet-stream'},body:encryptPayload(sub,payload)});
      if(r.status===404||r.status===410){
        await db.prepare('DELETE FROM push_subscriptions WHERE id=?').run(sub.id); removed++;
      } else if(r.ok||r.status===201||r.status===202) sent++;
      else failed++;
    }catch(e){ failed++; }
  }
  return {sent,failed,removed,subscriptions:subs.length};
}
module.exports={generateVapidKeys,vapidKeys,pushConfig,validateSubscription,subscribe,unsubscribe,
  vapidJwt,encryptPayload,sendToUser};
