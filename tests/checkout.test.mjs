import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {makeWorker,validateCart} from '../src/worker.mjs';
import {catalog} from '../src/catalog.mjs';
import {formHash,jsonHash,safePaymentUrl} from '../src/tapay.mjs';
import {now,verifyGoogleToken} from '../src/auth.mjs';

function db(){
  const sql=new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../migrations/0001_initial.sql',import.meta.url),'utf8'));
  return {sql,prepare(query){return {bind(...args){return {async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}};},async first(){return sql.prepare(query).get(...args)||null;},async all(){return {results:sql.prepare(query).all(...args)};}};}};}};
}
const ORIGIN='https://www.silkychain.com';
const b64=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
test('Google verification, authenticated checkout, exact totals, deduplication and signed payment status',async()=>{
  const DB=db();
  const env={DB,PUBLIC_ORIGIN:ORIGIN,GOOGLE_CLIENT_ID:'mock-google-client',PAYMENTS_ENABLED:'false',TAPAY_API_KEY:'mock-merchant-key',TAPAY_SALT_KEY:'mock-merchant-salt'};
  const kp=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
  const jwk={...await crypto.subtle.exportKey('jwk',kp.publicKey),kid:'test-key',alg:'RS256',use:'sig'};
  let calls=0, statusMode='wrongAmount';
  const link='https://api.tapay.in/v2/executepaymentrequesturl/12345678-abcd-abcd-abcd-123456789abc';
  const fetcher=async(u,o)=>{
    if(u==='https://www.googleapis.com/oauth2/v3/certs')return Response.json({keys:[jwk]});
    const fields=Object.fromEntries(o.body);
    assert.equal(fields.hash,await formHash(fields,env.TAPAY_SALT_KEY));
    if(u.endsWith('/getpaymentrequesturl')){
      calls++;assert.equal(fields.mode,'LIVE');assert.equal(fields.currency,'INR');
      return Response.json({data:{order_id:fields.order_id,url:link}});
    }
    assert(u.endsWith('/paymentstatus'));
    const order=DB.sql.prepare('SELECT * FROM orders WHERE id=?').get(fields.order_id);
    const amount=(order.amount_minor/100).toFixed(2);
    const result={data:[{order_id:order.id,response_code:0,response_message:'SUCCESS',currency:'INR',amount:statusMode==='wrongAmount'?'0.01':amount,amount_orig:amount,transaction_id:'TX10001',authorization_status:'captured'}]};
    result.hash=statusMode==='badHash'?'0'.repeat(128):await jsonHash(result,env.TAPAY_SALT_KEY);
    return Response.json(result);
  };
  const worker=makeWorker(fetcher),ctx={waitUntil(){}};
  const req=(path,body,cookie='',origin=ORIGIN)=>worker.fetch(new Request(ORIGIN+path,{method:body===undefined?'GET':'POST',headers:{origin,cookie,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})}),env,ctx);
  const sign=async(payload)=>{
    const h=b64({alg:'RS256',kid:'test-key'}),p=b64(payload);
    return h+'.'+p+'.'+Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',kp.privateKey,new TextEncoder().encode(h+'.'+p))).toString('base64url');
  };
  async function login(sub){
    const ch=await req('/api/auth/challenge',{});
    assert.equal(ch.status,200);
    const cookie=ch.headers.getSetCookie()[0].split(';')[0],{nonce}=await ch.json();
    const payload={iss:'https://accounts.google.com',aud:env.GOOGLE_CLIENT_ID,sub,email:sub+'@gmail.com',email_verified:true,iat:now(),exp:now()+3600,nonce,name:'Test Customer'};
    await assert.rejects(verifyGoogleToken(await sign({...payload,aud:'wrong'}),env.GOOGLE_CLIENT_ID,nonce,fetcher));
    await assert.rejects(verifyGoogleToken(await sign({...payload,exp:now()-10}),env.GOOGLE_CLIENT_ID,nonce,fetcher));
    await assert.rejects(verifyGoogleToken(await sign({...payload,nonce:'wrong'}),env.GOOGLE_CLIENT_ID,nonce,fetcher));
    await assert.rejects(verifyGoogleToken(await sign({...payload,email_verified:false}),env.GOOGLE_CLIENT_ID,nonce,fetcher));
    const credential=await sign(payload);
    const invalid=await req('/api/auth/google',{credential:credential.slice(0,credential.lastIndexOf('.')+1)+'AAAA'},cookie);
    assert.equal(invalid.status,401);
    const res=await req('/api/auth/google',{credential},cookie);
    assert.equal(res.status,200);
    const replay=await req('/api/auth/google',{credential},cookie);
    assert.equal(replay.status,401);
    return res.headers.getSetCookie()[0].split(';')[0];
  }
  const p=catalog.products[0],items=[{id:p.id,size:p.sizes[0],qty:1,price:0.01}];
  const quote=validateCart(items);
  assert.equal(quote.subtotal,p.price*100);
  assert.equal(quote.total,(p.price+(p.price>=999?0:79))*100);
  assert.throws(()=>validateCart([{id:'not-real',size:'S',qty:1}]));
  const checkout={items,customer:{name:'Test Customer',phone:'9876543210',address:'Test Street',city:'Visakhapatnam',state:'Andhra Pradesh',pincode:'530001'},amountMinor:quote.total,acceptedTerms:true,key:crypto.randomUUID()};
  assert.equal((await req('/api/checkout/online',checkout)).status,401);
  const a=await login('customer1'),b=await login('customer2');
  assert.equal((await req('/api/checkout/online',checkout,a)).status,503);
  env.PAYMENTS_ENABLED='true';
  assert.equal((await req('/api/checkout/online',checkout,a,'https://other.example')).status,403);
  assert.equal((await req('/api/checkout/online',{...checkout,amountMinor:1},a)).status,409);
  const first=await req('/api/checkout/online',checkout,a);
  assert.equal(first.status,200,await first.clone().text());
  const result=await first.json();
  assert.equal(result.paymentUrl,link);
  assert.equal(result.order.status,'AWAITING_PAYMENT');
  const id=result.order.id;
  assert.equal(calls,1);
  const duplicate=await (await req('/api/checkout/online',{...checkout,key:crypto.randomUUID()},a)).json();
  assert.equal(duplicate.order.id,id);assert.equal(calls,1);
  assert.equal((await req('/api/orders/'+id+'/refresh',{},b)).status,404);
  assert.deepEqual(await (await req('/api/orders',undefined,b)).json(),{orders:[]});
  const webhook=async(fields)=>worker.fetch(new Request(ORIGIN+'/api/tapay/webhook',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields)}),env,ctx);
  assert.equal((await webhook({order_id:id,hash:'0'.repeat(128)})).status,400);
  for(const state of ['wrongAmount','badHash','valid']){
    statusMode=state;
    DB.sql.prepare('UPDATE orders SET next_check_at=0').run();
    const fields={order_id:id,response_code:'0',response_message:'SUCCESS'};
    fields.hash=await formHash(fields,env.TAPAY_SALT_KEY);
    const r=await webhook(fields);
    assert.equal(r.status,state==='valid'?200:202,await r.clone().text());
    const status=DB.sql.prepare('SELECT state FROM orders WHERE id=?').get(id).state;
    assert.equal(status,state==='valid'?'PAID':'LINK_READY');
  }
  assert.equal((await (await req('/api/orders',undefined,a)).json()).orders[0].status,'PAID');
  await req('/api/auth/logout',{},a);
  assert.equal((await req('/api/orders',undefined,a)).status,401);
});
test('reject unexpected redirect destinations',()=>{
  for(const url of ['https://example.com','http://api.tapay.in/v2/executepaymentrequesturl/12345678-abcd-abcd-abcd-123456789abc','https://api.tapay.in.evil.example/v2/executepaymentrequesturl/12345678-abcd-abcd-abcd-123456789abc','https://api.tapay.in/x'])assert.throws(()=>safePaymentUrl(url));
});
