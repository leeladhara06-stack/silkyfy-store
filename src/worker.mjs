import {catalog} from './catalog.mjs';
import {createChallenge,googleLogin,getSession,logout,randomHex,sha256,now} from './auth.mjs';
import {credentialsReady,makePaymentLink,verifiedTransaction,parseCallback,safePaymentUrl,formHash,jsonHash} from './tapay.mjs';

const PRODUCTS = new Map(catalog.products.map(p=>[p.id,p]));
const STATES = new Set(['andhra pradesh','arunachal pradesh','assam','bihar','chhattisgarh','goa','gujarat','haryana','himachal pradesh','jharkhand','karnataka','kerala','madhya pradesh','maharashtra','manipur','meghalaya','mizoram','nagaland','odisha','punjab','rajasthan','sikkim','tamil nadu','telangana','tripura','uttar pradesh','uttarakhand','west bengal','delhi','jammu and kashmir','ladakh','puducherry','chandigarh','andaman and nicobar islands','lakshadweep','dadra and nagar haveli and daman and diu']);
const json = (body,status=200,cookies=[])=>{
  const headers=new Headers({'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer'});
  for(const c of cookies) headers.append('set-cookie',c);
  return new Response(JSON.stringify(body),{status,headers});
};
class HttpError extends Error {constructor(status,message){super(message);this.status=status;}}
const fail=(status,message)=>{throw new HttpError(status,message);};
const enabled=env=>env.PAYMENTS_ENABLED==='true'&&credentialsReady(env);
function origin(env){
  const url=new URL(env.PUBLIC_ORIGIN);
  if(url.protocol!=='https:'||url.origin!==env.PUBLIC_ORIGIN) throw Error('Invalid PUBLIC_ORIGIN');
  return url.origin;
}
function sameOrigin(req,env){
  if(req.headers.get('origin')!==origin(env)) fail(403,'Please submit this request from the SilkyChain website.');
}
async function body(req){
  if(!(req.headers.get('content-type')||'').includes('application/json'))fail(415,'Expected JSON request.');
  if(Number(req.headers.get('content-length')||0)>30000)fail(413,'Request too large.');
  if(!req.body)fail(400,'Missing request body.');
  const reader=req.body.getReader(); const chunks=[];let size=0;
  try{while(true){const {value,done}=await reader.read();if(done)break;size+=value.length;if(size>30000){await reader.cancel();fail(413,'Request too large.');}chunks.push(value);}}
  finally{reader.releaseLock();}
  const all=new Uint8Array(size);let offset=0;for(const c of chunks){all.set(c,offset);offset+=c.length;}
  try{const b=JSON.parse(new TextDecoder().decode(all));if(!b||typeof b!=='object'||Array.isArray(b))throw Error();return b;}catch{fail(400,'Invalid request.');}
}
async function requireUser(req,env){
  const user=await getSession(req,env);
  if(!user)fail(401,'Please sign in with Google to pay online.');
  return user;
}
const publicUser = user => user ? {name:user.name,email:user.email,picture:user.picture} : null;
const money=n=>'₹'+(n/100).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2});
function clean(v,max,field){
  if(typeof v!=='string')fail(400,'Enter a valid '+field+'.');
  const s=v.trim().replace(/\r?\n/g,' ');
  if(!s||s.length>max||/[|\x00-\x1f]/.test(s))fail(400,'Enter a valid '+field+'.');
  return s;
}
export function validateCart(cart) {
  if(!Array.isArray(cart)||cart.length===0||cart.length>50)fail(400,'Your cart is empty or too large.');
  const normalized=new Map();
  for(const item of cart){
    if(!item||typeof item.id!=='string'||typeof item.size!=='string'||!Number.isInteger(item.qty)||item.qty<1||item.qty>10)fail(400,'Invalid cart item.');
    const product=PRODUCTS.get(item.id);
    if(!product||!product.sizes.includes(item.size))fail(400,'Product or size is unavailable.');
    const key=product.id+':'+item.size;
    const qty=(normalized.get(key)?.qty||0)+item.qty;
    if(qty>10)fail(400,'Maximum ten units per size.');
    normalized.set(key,{id:product.id,sku:product.sku,name:product.name,price:product.price,image:product.image,size:item.size,qty});
  }
  const items=[...normalized.values()].sort((a,b)=>(a.id+':'+a.size).localeCompare(b.id+':'+b.size));
  if(items.reduce((sum,i)=>sum+i.qty,0)>50)fail(400,'Maximum fifty items per order.');
  const subtotal=items.reduce((sum,i)=>sum+i.price*100*i.qty,0);
  const shipping=subtotal>=catalog.shipping.threshold*100?0:catalog.shipping.fee*100;
  return {items,subtotal,shipping,total:subtotal+shipping};
}
function customerDetails(input,user){
  if(!input||typeof input!=='object')fail(400,'Delivery details are required.');
  const phone=clean(input.phone,10,'phone number');
  const pincode=clean(input.pincode,6,'PIN code');
  const state=clean(input.state,100,'state');
  if(!/^[6-9]\d{9}$/.test(phone)||!/^\d{6}$/.test(pincode)||!STATES.has(state.toLowerCase()))fail(400,'Enter a valid Indian phone number, PIN code and state.');
  return {name:clean(input.name,255,'name'),email:clean(user.email,255,'Google account email'),phone,address:clean(input.address,255,'address'),city:clean(input.city,100,'city'),state,pincode};
}
const findOrder=(env,id)=>env.DB.prepare('SELECT * FROM orders WHERE id=?').bind(id).first();
const findOwned=(env,id,user)=>env.DB.prepare('SELECT * FROM orders WHERE id=? AND owner_sub=?').bind(id,user.sub).first();
function publicOrder(o){
  const canResume=o.state==='LINK_READY'&&o.payment_expires_at>now();
  return {id:o.id,createdAt:o.created_at,status:o.state==='PAID'?'PAID':canResume?'AWAITING_PAYMENT':'PENDING_VERIFICATION',
    items:JSON.parse(o.items_json),amountMinor:o.amount_minor,subtotalMinor:o.subtotal_minor,shippingMinor:o.shipping_minor,
    canResume,transactionId:o.state==='PAID'?o.gateway_transaction_id:null};
}
async function linkOrPending(env,o){
  if(o.state==='PAID')return {order:publicOrder(o)};
  if(enabled(env)&&o.state==='LINK_READY'&&o.payment_expires_at>now())return {order:publicOrder(o),paymentUrl:safePaymentUrl(o.payment_url)};
  return {order:publicOrder(o),message:'Payment is not confirmed. Check My Orders or contact the store before trying again.'};
}
export async function reconcile(env,id,fetcher=fetch){
  let o=await findOrder(env,id);
  if(!o||o.state==='PAID'||!credentialsReady(env))return o;
  const t=now();
  // Atomic claim gives callbacks, browser refreshes and cron a common throttle.
  const claim=await env.DB.prepare("UPDATE orders SET next_check_at=?,check_count=check_count+1 WHERE id=? AND state<>'PAID' AND next_check_at<=?")
    .bind(t+120,id,t).run();
  if(claim.meta.changes!==1)return await findOrder(env,id);
  try{
    const txn=await verifiedTransaction(env,o,fetcher);
    if(txn){
      await env.DB.prepare("UPDATE orders SET state='PAID',gateway_transaction_id=?,paid_at=?,updated_at=?,payment_url=NULL WHERE id=? AND state<>'PAID'")
        .bind(txn,t,t,id).run();
    }else{
      const next=Math.min(3600,120*2**Math.min(o.check_count||0,5));
      await env.DB.prepare("UPDATE orders SET next_check_at=?,updated_at=? WHERE id=? AND state<>'PAID'").bind(t+next,t,id).run();
    }
  }catch{
    // Never mark paid on a timeout, bad hash, uncertain status or duplicate transaction id.
    await env.DB.prepare("UPDATE orders SET next_check_at=?,updated_at=? WHERE id=? AND state<>'PAID'").bind(t+600,t,id).run();
  }
  return findOrder(env,id);
}
async function begin(req,env,fetcher){
  const user=await requireUser(req,env);
  if(!enabled(env))fail(503,'Online payments are temporarily unavailable.');
  const b=await body(req);
  if(typeof b.key!=='string'||!/^[a-f0-9-]{36}$/.test(b.key))fail(400,'Invalid checkout request.');
  if(b.acceptedTerms!==true)fail(400,'Please accept the store policies.');
  const details=customerDetails(b.customer,user);
  const q=validateCart(b.items);
  if(b.amountMinor!==q.total)fail(409,'The total has changed to '+money(q.total)+'. Please review your cart before paying.');
  const cartHash=await sha256(JSON.stringify(q.items.map(({id,size,qty})=>({id,size,qty}))));
  const requestHash=await sha256(JSON.stringify({cartHash,details,amount:q.total}));
  const previous=await env.DB.prepare('SELECT * FROM orders WHERE owner_sub=? AND idempotency_key=?').bind(user.sub,b.key).first();
  if(previous){
    if(previous.request_hash!==requestHash)fail(409,'A previous order attempt already exists. Check My Orders before retrying.');
    return json(await linkOrPending(env,previous));
  }
  const id=randomHex(15);
  const t=now();
  try{
    await env.DB.prepare("INSERT INTO orders(id,owner_sub,idempotency_key,request_hash,cart_hash,created_at,updated_at,state,customer_json,items_json,subtotal_minor,shipping_minor,amount_minor,next_check_at) VALUES(?,?,?,?,?,?,?,'CREATING',?,?,?,?,?,?)")
      .bind(id,user.sub,b.key,requestHash,cartHash,t,t,JSON.stringify(details),JSON.stringify(q.items),q.subtotal,q.shipping,q.total,t+120).run();
  }catch{
    const duplicate=await env.DB.prepare("SELECT * FROM orders WHERE owner_sub=? AND (idempotency_key=? OR (cart_hash=? AND state IN ('CREATING','LINK_READY','REVIEW'))) ORDER BY created_at DESC LIMIT 1")
      .bind(user.sub,b.key,cartHash).first();
    if(duplicate){
      if(duplicate.request_hash!==requestHash)fail(409,'An existing payment attempt needs review. Open My Orders.');
      return json(await linkOrPending(env,duplicate));
    }
    fail(503,'Could not reserve an order. Please check My Orders before retrying.');
  }
  const order=await findOrder(env,id);
  try{
    const link=await makePaymentLink(env,order,fetcher);
    await env.DB.prepare("UPDATE orders SET state='LINK_READY',payment_url=?,payment_expires_at=?,updated_at=?,next_check_at=? WHERE id=? AND state='CREATING'")
      .bind(link,t+14*60,now(),now()+30,id).run();
  }catch{
    // Creation may have reached TAPay. Do not automatically generate a second link.
    await env.DB.prepare("UPDATE orders SET state='REVIEW',updated_at=?,next_check_at=? WHERE id=? AND state='CREATING'").bind(now(),now()+60,id).run();
  }
  return json(await linkOrPending(env,await findOrder(env,id)));
}
// Temporary, owner-only, read-only payment-status connectivity check.
async function statusProbe(req,env,fetcher){
  if(typeof env.TAPAY_DIAGNOSTIC_EMAIL!=='string'||!env.TAPAY_DIAGNOSTIC_EMAIL.trim())fail(404,'Diagnostic disabled.');
  const user=await requireUser(req,env);
  if(user.email.toLowerCase()!==env.TAPAY_DIAGNOSTIC_EMAIL.trim().toLowerCase())fail(404,'Not found.');
  if(!credentialsReady(env))fail(503,'Merchant credentials not configured.');
  if(env.PAYMENTS_ENABLED!=='false')fail(409,'Disable checkout before probing.');
  // Rate-limit the fixed read-only operation, without accepting any order ID from the browser.
  const key=await sha256('tapay-status-probe:'+user.sub);
  const t=now();
  await env.DB.prepare('DELETE FROM auth_challenges WHERE nonce_hash=? AND expires_at<=?').bind(key,t).run();
  const claim=await env.DB.prepare('INSERT OR IGNORE INTO auth_challenges(nonce_hash,expires_at) VALUES(?,?)').bind(key,t+60).run();
  if(claim.meta.changes!==1)fail(429,'Please wait one minute before checking again.');
  const fields={api_key:env.TAPAY_API_KEY,order_id:randomHex(12)};
  fields.hash=await formHash(fields,env.TAPAY_SALT_KEY);
  try{
    const r=await fetcher('https://api.tapay.in/v2/paymentstatus',{
      method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields),
      redirect:'error',signal:AbortSignal.timeout(12000)
    });
    let data;
    try{data=await r.json();}catch{return json({httpStatus:r.status,jsonReceived:false});}
    const code=Number(data?.error?.code);
    const responseHashVerified=typeof data?.hash==='string'&&/^[a-fA-F0-9]{128}$/.test(data.hash)
      ? (await jsonHash(data,env.TAPAY_SALT_KEY))===data.hash.toUpperCase():null;
    // Only return allowlisted diagnostic labels, never gateway text, credentials, or transaction details.
    const message=typeof data?.error?.message==='string'?data.error.message.toLowerCase():'';
    const hints=[];
    if(/api[ _-]?key|merchant[ _-]?key/.test(message))hints.push('api_key');
    if(/order[ _-]?id/.test(message))hints.push('order_id');
    if(/transaction[ _-]?id/.test(message))hints.push('transaction_id');
    if(/hash|signature|checksum|salt/.test(message))hints.push('signature');
    if(/per[ _-]?page|page[ _-]?number|pagination/.test(message))hints.push('pagination');
    if(/whitelist|ip address|unauthori[sz]ed|forbidden/.test(message))hints.push('access_or_ip');
    if(/invalid param|missing param|required|mandatory/.test(message))hints.push('invalid_or_missing_parameter');
    if(/live[ _-]?mode|test[ _-]?mode/.test(message))hints.push('payment_mode');
    if(/merchant|account/.test(message))hints.push('merchant_account');
    return json({probeVersion:'minimal-v2',httpStatus:r.status,jsonReceived:true,
      apiErrorCode:Number.isSafeInteger(code)?code:null,gatewayHints:hints,
      dataReceived:Array.isArray(data?.data)&&data.data.length>0,responseHashVerified});
  }catch{return json({connectionError:true},502);}
}

export function makeWorker(fetcher=fetch){
  return {async fetch(req,env,ctx){
    const url=new URL(req.url);
    if(!url.pathname.startsWith('/api/'))return env.ASSETS.fetch(req);
    try{
      if(url.origin!==origin(env))fail(403,'Use the configured SilkyChain domain.');
      const path=url.pathname,method=req.method;
      if(path==='/api/tapay/return'||path==='/api/tapay/webhook'){
        if(method!=='POST')fail(405,'POST required.');
        if(Number(req.headers.get('content-length')||0)>40000)fail(413,'Callback too large.');
        const fields=await parseCallback(req,env);
        // Even an unrecognized browser return can safely redirect to authenticated order history.
        if(path.endsWith('/return')){
          if(fields)ctx.waitUntil(reconcile(env,fields.order_id,fetcher).catch(()=>{}));
          return new Response(null,{status:303,headers:{location:origin(env)+'/#/orders','cache-control':'no-store','referrer-policy':'no-referrer'}});
        }
        if(!fields)fail(400,'Invalid callback.');
        const o=await reconcile(env,fields.order_id,fetcher);
        if(!o)fail(404,'Unknown order.');
        return o.state==='PAID'?json({received:true}):json({received:true,verification:'pending'},202);
      }
      if(method==='POST')sameOrigin(req,env);
      if(path==='/api/tapay/status-check'&&method==='GET')return await statusProbe(req,env,fetcher);
      if(path==='/api/auth/session'&&method==='GET'){
        return json({user:publicUser(await getSession(req,env)),onlineAvailable:enabled(env),googleClientId:env.GOOGLE_CLIENT_ID});
      }
      if(path==='/api/auth/challenge'&&method==='POST'){
        const challenge=await createChallenge(env);return json({nonce:challenge.nonce,clientId:env.GOOGLE_CLIENT_ID},200,[challenge.cookie]);
      }
      if(path==='/api/auth/google'&&method==='POST'){
        const b=await body(req);
        try{
          const result=await googleLogin(req,env,b.credential,fetcher);
          return json({user:publicUser(result.user),onlineAvailable:enabled(env)},200,result.cookies);
        }catch{fail(401,'Google sign-in could not be verified. Reopen sign-in and try again.');}
      }
      if(path==='/api/auth/logout'&&method==='POST')return json({success:true},200,[await logout(req,env)]);
      if(path==='/api/checkout/online'&&method==='POST')return await begin(req,env,fetcher);
      if(path==='/api/orders'&&method==='GET'){
        const user=await requireUser(req,env);
        const rows=await env.DB.prepare('SELECT * FROM orders WHERE owner_sub=? ORDER BY created_at DESC LIMIT 100').bind(user.sub).all();
        return json({orders:rows.results.map(publicOrder)});
      }
      const m=/^\/api\/orders\/([a-f0-9]{30})\/(refresh|resume)$/.exec(path);
      if(m&&method==='POST'){
        const user=await requireUser(req,env);
        const o=await findOwned(env,m[1],user);
        if(!o)fail(404,'Order not found.');
        if(m[2]==='resume')return json(await linkOrPending(env,o));
        return json({order:publicOrder(await reconcile(env,o.id,fetcher))});
      }
      fail(404,'Not found.');
    }catch(e){
      // Only fixed, user-safe errors go to the client; no secrets or PII logging.
      if(e instanceof HttpError)return json({error:e.message},e.status);
      return json({error:'The service is temporarily unavailable. Please try again later.'},503);
    }
  },async scheduled(event,env,ctx){
    ctx.waitUntil((async()=>{
      const t=now();
      await env.DB.prepare('DELETE FROM auth_challenges WHERE expires_at<=?').bind(t).run();
      await env.DB.prepare('DELETE FROM sessions WHERE expires_at<=?').bind(t).run();
      if(!credentialsReady(env))return;
      // Persisted retries also reconcile customers who closed the payment browser.
      const rows=await env.DB.prepare("SELECT id FROM orders WHERE state<>'PAID' AND next_check_at<=? AND created_at>? ORDER BY next_check_at LIMIT 8").bind(t,t-7*86400).all();
      for(const row of rows.results)await reconcile(env,row.id,fetcher).catch(()=>{});
    })());
  }};
}
export default makeWorker();
