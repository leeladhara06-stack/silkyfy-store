import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {makeWorker,validateCart} from '../src/worker.mjs';
import {catalog} from '../src/catalog.mjs';
import {safePaymentUrl,authorizationProbe,credentialsReady} from '../src/topay.mjs';
import {now,verifyGoogleToken} from '../src/auth.mjs';

function db(){
  const sql=new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../migrations/0001_initial.sql',import.meta.url),'utf8'));
  sql.exec(readFileSync(new URL('../migrations/0002_cod_orders.sql',import.meta.url),'utf8'));
  return {sql,prepare(query){return {bind(...args){return {async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}};},async first(){return sql.prepare(query).get(...args)||null;},async all(){return {results:sql.prepare(query).all(...args)};}};}};}};
}
const ORIGIN='https://www.silkychain.com';
const b64=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
test('Google verification, authenticated checkout, exact totals, deduplication and authenticated TOPay payment status',async()=>{
  const DB=db();
  const env={DB,PUBLIC_ORIGIN:ORIGIN,GOOGLE_CLIENT_ID:'mock-google-client',PAYMENTS_ENABLED:'false',TOPAY_ENVIRONMENT:'uat',TOPAY_API_KEY:'mock-merchant-key',TOPAY_API_SECRET:'mock-merchant-secret',TOPAY_MERCHANT_ID:'mock-merchant-id',TOPAY_WEBHOOK_SECRET:'mock_webhook_secret_for_test_only_12345'};
  const kp=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
  const jwk={...await crypto.subtle.exportKey('jwk',kp.publicKey),kid:'test-key',alg:'RS256',use:'sig'};
  let calls=0, statusMode='wrongAmount', tokenCalls=0, tokenOk=true;
  const orderId='ORD_dzVob5cS2EZiTd-i';
  const link='https://prod-topay-bds.topay.live/checkout/'+orderId;
  const fetcher=async(u,o)=>{
    if(u==='https://www.googleapis.com/oauth2/v3/certs')return Response.json({keys:[jwk]});
    const expectedHost=env.TOPAY_ENVIRONMENT==='uat'?'https://uat-topay-bds.topay.live':'https://prod-topay-bds.topay.live';
    assert(u.startsWith(expectedHost+'/api/v1/'));
    assert.equal(o.redirect,'error');
    if(u.endsWith('/checkout/token')){
      tokenCalls++;assert.equal(o.method,'GET');
      assert.equal(o.headers['x-api-key'],env.TOPAY_API_KEY);
      assert.equal(o.headers['x-api-secret'],env.TOPAY_API_SECRET);
      assert.equal(o.headers['x-merchant-id'],env.TOPAY_MERCHANT_ID);
      return tokenOk?Response.json({success:true,data:{token:'mock.token.123',tokenType:'Bearer',expiresIn:3600}}):Response.json({success:false,code:'ERR_AUTH_TEST'},{status:401});
    }
    assert.equal(o.headers.Authorization,'Bearer mock.token.123');
    assert.equal(o.headers['x-api-secret'],undefined);
    if(u.endsWith('/checkout/initialize')){
      const fields=JSON.parse(o.body);
      calls++;assert.equal(o.method,'POST');assert.equal(fields.currency,'INR');assert.equal(fields.amount,quote.total);
      assert.equal(fields.redirectUrl,ORIGIN+'/api/topay/return');
      assert.equal(fields.maxAttempts,1);
      return Response.json({success:true,data:{merchantOrderId:fields.merchantOrderId,orderId,checkoutUrl:link,amount:fields.amount,currency:'INR',orderStatus:'created',expiresAt:new Date(Date.now()+3600000).toISOString()}},{status:201});
    }
    assert(u.endsWith('/checkout/order/status/'+orderId));
    assert.equal(o.method,'GET');
    const order=DB.sql.prepare('SELECT * FROM orders WHERE payment_url=?').get(link);
    const txn={transactionId:'TXN_abc123',status:'success',amount:order.amount_minor};
    const data={orderId,merchantOrderId:order.id,amount:order.amount_minor,currency:'INR',orderStatus:'payment_success',currentTransaction:txn,transactions:[txn]};
    if(statusMode==='wrongAmount')data.amount=1;
    if(statusMode==='wrongOrder')data.merchantOrderId='unrelated';
    if(statusMode==='wrongGatewayOrder')data.orderId='ORD_unrelated';
    if(statusMode==='pending')data.orderStatus='payment_pending';
    if(statusMode==='duplicateSuccess')data.transactions=[txn,{...txn,transactionId:'TXN_other'}];
    if(statusMode==='badTxnAmount')txn.amount=1;
    if(statusMode==='wrongCurrency')data.currency='USD';
    return Response.json({success:true,data});
  };
  const pending=[];
  const worker=makeWorker(fetcher),ctx={waitUntil(p){pending.push(p);}};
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
  assert.equal((await req('/api/checkout/cod',checkout)).status,401);
  assert.equal((await req('/api/orders/cod')).status,401);
  const a=await login('customer1'),b=await login('customer2');
  assert.equal((await req('/api/checkout/cod',checkout,a,'https://other.example')).status,403);
  assert.equal((await req('/api/checkout/cod',{...checkout,amountMinor:1},a)).status,409);
  assert.equal((await req('/api/checkout/cod',{...checkout,acceptedTerms:false},a)).status,400);
  const cod=await req('/api/checkout/cod',checkout,a);
  assert.equal(cod.status,200,await cod.clone().text());
  const codOrder=(await cod.json()).order;
  assert.equal(codOrder.customer.email,'customer1@gmail.com');
  assert.equal(codOrder.total,quote.total/100);
  assert.equal(codOrder.status,'AWAITING_STORE_CONFIRMATION');
  assert.equal((await (await req('/api/checkout/cod',checkout,a)).json()).order.orderId,codOrder.orderId);
  assert.equal((await req('/api/checkout/cod',{...checkout,customer:{...checkout.customer,city:'New Delhi'}},a)).status,409);
  assert.equal(DB.sql.prepare('SELECT COUNT(*) AS total FROM cod_orders').get().total,1);
  assert.deepEqual(await (await req('/api/orders/cod',undefined,b)).json(),{orders:[]});
  assert.equal((await (await req('/api/orders/cod',undefined,a)).json()).orders[0].orderId,codOrder.orderId);
  assert.equal(calls,0);

  assert.equal((await req('/api/checkout/online',checkout,a)).status,503);
  assert.equal((await req('/api/topay/status-check',undefined,a)).status,404);
  env.TAPAY_DIAGNOSTIC_EMAIL='customer1@gmail.com';
  assert.equal((await req('/api/topay/status-check',undefined,b)).status,404);
  const savedMerchant=env.TOPAY_MERCHANT_ID;delete env.TOPAY_MERCHANT_ID;
  const missing=await req('/api/topay/status-check',undefined,a);
  assert.equal(missing.status,503);assert.deepEqual((await missing.json()).missingSecrets,['TOPAY_MERCHANT_ID']);
  env.TOPAY_MERCHANT_ID=savedMerchant;
  const probe=await req('/api/topay/status-check',undefined,a);
  assert.equal(probe.status,200);
  assert.deepEqual(await probe.json(),{provider:'TOPay',environment:'uat',httpStatus:200,jsonReceived:true,authorized:true,apiErrorCode:null});
  assert.equal(tokenCalls,1);
  assert.equal((await req('/api/topay/status-check',undefined,a)).status,429);
  tokenOk=false;
  const failing=await authorizationProbe(env,fetcher);
  assert.deepEqual(failing,{provider:'TOPay',environment:'uat',httpStatus:401,jsonReceived:true,authorized:false,apiErrorCode:'ERR_AUTH_TEST'});
  tokenOk=true;
  env.PAYMENTS_ENABLED='true';
  assert.equal((await req('/api/topay/status-check',undefined,a)).status,409);
  assert.equal((await req('/api/checkout/online',checkout,a)).status,503);
  env.TOPAY_ENVIRONMENT='production';
  const savedKey=env.TOPAY_API_KEY;env.TOPAY_API_KEY='mk_test_EXAMPLE';
  assert.equal(credentialsReady(env),false);
  assert.equal((await req('/api/checkout/online',checkout,a)).status,503);
  env.TOPAY_API_KEY=savedKey;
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
  const webhook=async(fields,secret=env.TOPAY_WEBHOOK_SECRET)=>worker.fetch(new Request(ORIGIN+'/api/topay/webhook',{method:'POST',headers:{'content-type':'application/json','x-silkychain-webhook-secret':secret},body:JSON.stringify(fields)}),env,ctx);
  const notification={event:'payment.success',data:{merchantOrderId:id,orderId,orderStatus:'payment_success'}};
  assert.equal((await webhook(notification,'incorrect')).status,401);
  assert.equal((await req('/api/topay/return?status=payment_success&orderId='+id,undefined,a)).status,303);
  assert.equal(DB.sql.prepare('SELECT state FROM orders WHERE id=?').get(id).state,'LINK_READY');
  assert.equal((await webhook({event:'test'})).status,200);
  assert.equal((await webhook({...notification,data:{...notification.data,orderId:'ORD_other'}})).status,200);
  assert.equal(pending.length,0);
  for(const state of ['wrongAmount','wrongOrder','wrongGatewayOrder','pending','duplicateSuccess','badTxnAmount','wrongCurrency','valid']){
    statusMode=state;
    DB.sql.prepare('UPDATE orders SET next_check_at=0').run();
    const r=await webhook(notification);
    assert.equal(r.status,200,await r.clone().text());
    await Promise.all(pending.splice(0));
    const status=DB.sql.prepare('SELECT state FROM orders WHERE id=?').get(id).state;
    assert.equal(status,state==='valid'?'PAID':'LINK_READY');
  }
  assert.equal((await (await req('/api/orders',undefined,a)).json()).orders[0].status,'PAID');
  await req('/api/auth/logout',{},a);
  assert.equal((await req('/api/checkout/cod',checkout,a)).status,401);
  assert.equal((await req('/api/orders/cod',undefined,a)).status,401);
  assert.equal((await req('/api/orders',undefined,a)).status,401);
});
test('reject unexpected redirect destinations',()=>{
  const env={TOPAY_ENVIRONMENT:'production'};
  for(const url of ['https://example.com','http://prod-topay-bds.topay.live/checkout/ORD_example','https://prod-topay-bds.topay.live.evil.example/checkout/ORD_example','https://uat-topay-bds.topay.live/checkout/ORD_example','https://prod-topay-bds.topay.live/x','https://prod-topay-bds.topay.live/checkout/ORD_example?next=bad'])assert.throws(()=>safePaymentUrl(env,url));
  assert.equal(safePaymentUrl(env,'https://prod-topay-bds.topay.live/checkout/ORD_example'),'https://prod-topay-bds.topay.live/checkout/ORD_example');
});


test('allow only the two explicitly configured production domains and enforce same-origin requests', async()=>{
  const DB=db();
  const env={DB,PUBLIC_ORIGIN:ORIGIN,PUBLIC_ORIGIN_ALIAS:'https://silkychain.com',GOOGLE_CLIENT_ID:'mock-google-client',PAYMENTS_ENABLED:'false',TOPAY_ENVIRONMENT:'uat'};
  const worker=makeWorker(async()=>{throw Error('Unexpected external request');});
  const ctx={waitUntil(){}};
  for(const host of [ORIGIN,env.PUBLIC_ORIGIN_ALIAS]){
    const session=await worker.fetch(new Request(host+'/api/auth/session'),env,ctx);
    assert.equal(session.status,200);
    assert.deepEqual(await session.json(),{user:null,onlineAvailable:false,googleClientId:'mock-google-client'});
    const challenge=await worker.fetch(new Request(host+'/api/auth/challenge',{method:'POST',headers:{origin:host}}),env,ctx);
    assert.equal(challenge.status,200);
    assert.match(challenge.headers.get('set-cookie'),/HttpOnly; Secure; SameSite=Lax/);
    const different=host===ORIGIN?env.PUBLIC_ORIGIN_ALIAS:ORIGIN;
    assert.equal((await worker.fetch(new Request(host+'/api/auth/challenge',{method:'POST',headers:{origin:different}}),env,ctx)).status,403);
    assert.equal((await worker.fetch(new Request(host+'/api/checkout/cod',{method:'POST',headers:{origin:host}}),env,ctx)).status,401);
    const returned=await worker.fetch(new Request(host+'/api/topay/return'),env,ctx);
    assert.equal(returned.headers.get('location'),host+'/#/orders');
  }
  assert.equal((await worker.fetch(new Request('https://evil.example/api/auth/session'),env,ctx)).status,403);
});
