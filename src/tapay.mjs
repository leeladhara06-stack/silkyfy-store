import {hex} from './auth.mjs';
const BASE = 'https://api.tapay.in';
const encoder = new TextEncoder();
const SHA512 = async (s) => hex(await crypto.subtle.digest('SHA-512', encoder.encode(s))).toUpperCase();
function equalHash(a,b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !/^[a-f0-9]{128}$/i.test(a) || !/^[a-f0-9]{128}$/i.test(b)) return false;
  a=a.toUpperCase(); b=b.toUpperCase(); let diff=0;
  for(let i=0;i<a.length;i++) diff |= a.charCodeAt(i)^b.charCodeAt(i);
  return diff===0;
}
export async function formHash(params,salt) {
  return SHA512([salt,...Object.keys(params).filter(k=>k!=='hash').sort().map(k=>params[k]).filter(v=>v!==null&&v!==undefined&&String(v).length>0).map(v=>String(v).trim())].join('|'));
}
export async function jsonHash(result,salt) {
  const {hash,...body}=result;
  // PHP compact JSON, unescaped slashes, escaped non-ASCII (documented algorithm).
  return SHA512(salt+JSON.stringify(body).replace(/[\u0080-\uffff]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0')));
}
export const credentialsReady = env => Boolean(typeof env.TAPAY_API_KEY==='string'&&env.TAPAY_API_KEY.trim()&&typeof env.TAPAY_SALT_KEY==='string'&&env.TAPAY_SALT_KEY.trim());
export function minor(v) {
  const s=String(v??'');
  if(!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [w,f='']=s.split('.');
  const n=Number(w)*100+Number(f.padEnd(2,'0'));
  return Number.isSafeInteger(n)?n:null;
}
export function safePaymentUrl(value) {
  if (typeof value !== 'string') throw Error('Invalid payment link');
  const u=new URL(value);
  if(u.origin!==BASE||u.username||u.password||u.search||u.hash||
    !/^\/v2\/executepaymentrequesturl\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(u.pathname)) throw Error('Unexpected payment URL');
  return u.href;
}
async function post(env,path,params,fetcher) {
  if(!credentialsReady(env)) throw Error('Gateway credentials not configured');
  const fields={...params,api_key:env.TAPAY_API_KEY};
  fields.hash=await formHash(fields,env.TAPAY_SALT_KEY);
  const r=await fetcher(BASE+path,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields),redirect:'error',signal:AbortSignal.timeout(12000)});
  if(!r.ok) throw Error('Gateway unavailable');
  const response=await r.json();
  if(!response||typeof response!=='object') throw Error('Invalid gateway response');
  return response;
}
export async function makePaymentLink(env,order,fetcher=fetch) {
  const c=JSON.parse(order.customer_json);
  const returnURL=env.PUBLIC_ORIGIN+'/api/tapay/return';
  const data=await post(env,'/v2/getpaymentrequesturl',{
    order_id:order.id,
    mode:'LIVE',
    amount:(order.amount_minor/100).toFixed(2),
    currency:'INR',
    name:c.name,email:c.email,phone:c.phone,description:'SilkyChain order '+order.id,
    address_line_1:c.address,city:c.city,state:c.state,country:'IND',zip_code:c.pincode,
    return_url:returnURL,return_url_failure:returnURL,return_url_cancel:returnURL,expiry_in_minutes:'15'
  },fetcher);
  if(data.error||String(data.data?.order_id)!==order.id) throw Error('Gateway refused order');
  if(data.hash!=null&&!equalHash(data.hash,await jsonHash(data,env.TAPAY_SALT_KEY))) throw Error('Gateway response signature mismatch');
  return safePaymentUrl(data.data.url);
}
export async function verifiedTransaction(env, order, fetcher=fetch) {
  const result=await post(env,'/v2/paymentstatus',{order_id:order.id,per_page:'50'},fetcher);
  // Positive payment confirmation always requires a valid signed status response.
  if(result.error || !Array.isArray(result.data)||!equalHash(result.hash,await jsonHash(result,env.TAPAY_SALT_KEY))) return null;
  if(Number(result.page?.last_page||1)>1) return null; // ambiguous / multiple pages require merchant review.
  const paid=result.data.filter(x=>x.order_id===order.id&&String(x.response_code)==='0'&&String(x.response_message).toUpperCase()==='SUCCESS');
  if(paid.length!==1) return null;
  const record=paid[0]; const auth=record.authorization_staus??record.authorization_status;
  // Reject surcharge, partial captures, refunds or ambiguous amounts for manual review.
  if (record.currency!=='INR'||minor(record.amount)!==order.amount_minor||
    minor(record.amount_orig??record.amount)!==order.amount_minor||
    (auth&&String(auth).toLowerCase()!=='captured')||
    Number(record.refund_details?.refund_amount||0)!==0||
    typeof record.transaction_id!=='string'||!/^[a-zA-Z0-9]{1,30}$/.test(record.transaction_id)) return null;
  return record.transaction_id;
}
export async function parseCallback(req,env) {
  if(!credentialsReady(env)) return null;
  const ct=req.headers.get('content-type')||'';
  if(!req.body) return null;
  const reader=req.body.getReader(), decoder=new TextDecoder();
  let raw='',size=0;
  try {
    while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>40000){await reader.cancel();return null;}raw+=decoder.decode(value,{stream:true});}
    raw+=decoder.decode();
  }finally{reader.releaseLock();}
  if(!raw) return null;
  let fields={};
  try {
    let entries;
    if(ct.includes('application/x-www-form-urlencoded')) entries=[...new URLSearchParams(raw)];
    else if(ct.includes('application/json')) {const parsed=JSON.parse(raw); if(!parsed||Array.isArray(parsed)||typeof parsed!=='object')return null;entries=Object.entries(parsed);}
    else return null;
    for (const [k,v] of entries) {
      if(!/^[A-Za-z0-9_]+$/.test(k)||Object.hasOwn(fields,k)||['__proto__','constructor','prototype'].includes(k)||!(v===null||['string','number'].includes(typeof v)))return null;
      fields[k]=v===null?'':String(v);
    }
  } catch{return null;}
  if(!/^[a-f0-9]{30}$/.test(fields.order_id||'')||!equalHash(fields.hash,await formHash(fields,env.TAPAY_SALT_KEY))) return null;
  return fields;
}
