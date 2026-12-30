// TOPay Standard Checkout API. All credentials and bearer tokens stay on the Worker.
const HOSTS = Object.freeze({
  uat:'https://uat-topay-bds.topay.live',
  production:'https://prod-topay-bds.topay.live'
});
const CREDENTIALS=['TOPAY_API_KEY','TOPAY_API_SECRET','TOPAY_MERCHANT_ID'];
const validHeader=v=>typeof v==='string'&&v.length>0&&v.length<=2048&&v===v.trim()&&!/[\r\n\x00-\x1f\x7f]/.test(v);
export function missingCredentials(env){return CREDENTIALS.filter(k=>!validHeader(env[k]));}
export const validEnvironment=env=>Object.hasOwn(HOSTS,env.TOPAY_ENVIRONMENT);
export const credentialsReady=env=>validEnvironment(env)&&missingCredentials(env).length===0&&
  !(env.TOPAY_ENVIRONMENT==='production'&&(/^(mk|sk)_test_/i.test(env.TOPAY_API_KEY)||/^(mk|sk)_test_/i.test(env.TOPAY_API_SECRET)));
export const productionReady=env=>env.TOPAY_ENVIRONMENT==='production'&&credentialsReady(env);
const gatewayOrderId=v=>typeof v==='string'&&/^ORD_[A-Za-z0-9_-]{1,120}$/.test(v);
const gatewayTransactionId=v=>typeof v==='string'&&/^TXN_[A-Za-z0-9_-]{1,120}$/.test(v);
const safeCode=value=>typeof value==='string'&&/^ERR_[A-Z0-9_]{1,80}$/.test(value)?value:null;
function apiHost(env){if(!validEnvironment(env))throw Error('Invalid TOPay environment');return HOSTS[env.TOPAY_ENVIRONMENT];}
function paymentDestination(env,value,expectedOrderId){
  if(typeof value!=='string')throw Error('Invalid checkout link');
  const u=new URL(value);
  if(u.origin!==apiHost(env)||u.username||u.password||u.search||u.hash)throw Error('Unexpected payment origin');
  const m=/^\/checkout\/(ORD_[A-Za-z0-9_-]{1,120})$/.exec(u.pathname);
  if(!m||(expectedOrderId!==undefined&&m[1]!==expectedOrderId))throw Error('Unexpected payment link');
  return {url:u.href,orderId:m[1]};
}
export const safePaymentUrl=(env,value)=>paymentDestination(env,value).url;
async function request(env,path,options,fetcher){
  return fetcher(apiHost(env)+'/api/v1'+path,{...options,redirect:'error',signal:AbortSignal.timeout(12000)});
}
async function tokenResponse(env,fetcher){
  if(!credentialsReady(env))throw Error('TOPay credentials not configured');
  const response=await request(env,'/checkout/token',{method:'GET',headers:{
    'Content-Type':'application/x-www-form-urlencoded',
    'x-api-key':env.TOPAY_API_KEY,
    'x-api-secret':env.TOPAY_API_SECRET,
    'x-merchant-id':env.TOPAY_MERCHANT_ID
  }},fetcher);
  let body;
  try{body=await response.json();}catch{return {httpStatus:response.status,jsonReceived:false,authorized:false,apiErrorCode:null};}
  const data=body?.data;
  const authorized=response.ok&&body?.success===true&&data?.tokenType==='Bearer'&&
    typeof data.token==='string'&&/^[A-Za-z0-9._~+/=-]{1,8192}$/.test(data.token)&&
    Number.isSafeInteger(data.expiresIn)&&data.expiresIn>0;
  return {httpStatus:response.status,jsonReceived:true,authorized,apiErrorCode:safeCode(body?.code),token:authorized?data.token:null};
}
async function accessToken(env,fetcher){
  const result=await tokenResponse(env,fetcher);
  if(!result.authorized)throw Error('TOPay authorization failed');
  return result.token;
}
export async function authorizationProbe(env,fetcher=fetch){
  const {httpStatus,jsonReceived,authorized,apiErrorCode}=await tokenResponse(env,fetcher);
  return {provider:'TOPay',environment:env.TOPAY_ENVIRONMENT,httpStatus,jsonReceived,authorized,apiErrorCode};
}
async function authenticatedRequest(env,path,options,fetcher){
  const token=await accessToken(env,fetcher);
  const response=await request(env,path,{...options,headers:{...options.headers,Authorization:'Bearer '+token}},fetcher);
  if(!response.ok)throw Error('TOPay request rejected');
  const body=await response.json();
  if(body?.success!==true||!body.data||typeof body.data!=='object'||Array.isArray(body.data))throw Error('Invalid TOPay response');
  return body.data;
}
export async function makePaymentLink(env,order,fetcher=fetch){
  if(!productionReady(env)||!Number.isSafeInteger(order.amount_minor)||order.amount_minor<=100)throw Error('Checkout configuration invalid');
  // No customer PII needs to be sent to the checkout initialization API.
  const data=await authenticatedRequest(env,'/checkout/initialize',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({merchantOrderId:order.id,amount:order.amount_minor,currency:'INR',
      description:'SilkyChain order '+order.id,redirectUrl:env.PUBLIC_ORIGIN+'/api/topay/return',maxAttempts:1})
  },fetcher);
  if(!gatewayOrderId(data.orderId)||data.merchantOrderId!==order.id||data.amount!==order.amount_minor||
    data.currency!=='INR'||data.orderStatus!=='created')throw Error('Unexpected TOPay checkout response');
  const payment=paymentDestination(env,data.checkoutUrl,data.orderId);
  const expiresAt=typeof data.expiresAt==='string'?Math.floor(Date.parse(data.expiresAt)/1000):NaN;
  if(!Number.isSafeInteger(expiresAt)||expiresAt<=Math.floor(Date.now()/1000))throw Error('Invalid checkout expiry');
  // A validated checkout URL contains the gateway order ID. Persist that URL before returning it.
  return {url:payment.url,expiresAt};
}
export async function verifiedTransaction(env,order,fetcher=fetch){
  if(!productionReady(env)||!order?.payment_url)return null;
  const {orderId}=paymentDestination(env,order.payment_url);
  const data=await authenticatedRequest(env,'/checkout/order/status/'+encodeURIComponent(orderId),{method:'GET'},fetcher);
  // A successful authenticated HTTPS status response, not the browser or webhook, is authoritative.
  if(data.orderId!==orderId||data.merchantOrderId!==order.id||data.amount!==order.amount_minor||
     data.currency!=='INR'||data.orderStatus!=='payment_success')return null;
  const txn=data.currentTransaction;
  if(!txn||txn.status!=='success'||txn.amount!==order.amount_minor||!gatewayTransactionId(txn.transactionId)||
     (data.currentTransactionId!==undefined&&data.currentTransactionId!==txn.transactionId)||
     !Array.isArray(data.transactions))return null;
  const successful=data.transactions.filter(t=>t?.status==='success');
  if(successful.length!==1||successful[0].transactionId!==txn.transactionId||successful[0].amount!==order.amount_minor)return null;
  // Refund/chargeback information, if supplied, must not contradict a paid result.
  if([data,txn,successful[0]].some(x=>x.refundStatus||x.refundAmount||x.chargebackStatus))return null;
  return txn.transactionId;
}
export function webhookAuthorized(req,env){
  const expected=env.TOPAY_WEBHOOK_SECRET;
  const supplied=req.headers.get('x-silkychain-webhook-secret');
  if(!validHeader(expected)||expected.length<32||!supplied||supplied.length!==expected.length)return false;
  let mismatch=0;for(let i=0;i<expected.length;i++)mismatch|=expected.charCodeAt(i)^supplied.charCodeAt(i);
  return mismatch===0;
}
export function matchesWebhookOrder(env,order,data){
  if(!order?.payment_url||data?.merchantOrderId!==order.id)return false;
  try{return paymentDestination(env,order.payment_url).orderId===data.orderId;}catch{return false;}
}
