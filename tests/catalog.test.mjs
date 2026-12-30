import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import vm from 'node:vm';
import {catalog} from '../src/catalog.mjs';
const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
const start=html.indexOf('    const COMPANY = {');
const end=html.indexOf('</script>',start);
const script=html.slice(start,end);
function frontend(){
  const elements=new Map();
  function element(id){
    if(!elements.has(id))elements.set(id,{classList:{add(){},remove(){},toggle(){}},style:{},checked:false,textContent:'',innerHTML:'',value:''});
    return elements.get(id);
  }
  const storage=new Map([['slk_user','{"name":"Forged Guest","email":"fake@example.com"}'],['slk_orders','[{"orderId":"FORGED"}]']]);
  const localStorage={getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)};
  const context=vm.createContext({
    localStorage,window:{addEventListener(){},location:{hash:'#/shop'}},
    document:{addEventListener(){},getElementById:element,querySelectorAll(){return[]},querySelector(){return element('cod')}},
    setTimeout(){},clearTimeout(){},URL,console
  });
  new vm.Script(script).runInContext(context);
  return {context,element,run:code=>vm.runInContext(code,context)};
}
test('all product data matches the backend, explicit gender categories and text for each listing',()=>{
  const {run}=frontend();
  const products=JSON.parse(run('JSON.stringify(ALL_PRODUCTS)'));
  assert.equal(products.length,100);
  assert.equal(new Set(products.map(p=>p.id)).size,100);
  assert.equal(products.filter(p=>p.gender==='MEN').length,50);
  assert.equal(products.filter(p=>p.gender==='WOMEN').length,50);
  assert.ok(products.every(p=>typeof p.image==='string' && p.image.length>0));
  const generated=products.filter(p=>p.image.startsWith('/product-references/'));
  assert.equal(generated.length,80);
  assert.equal(new Set(generated.map(p=>p.image)).size,80);
  for(const p of generated){
    assert.equal(p.image,'/product-references/'+p.sku+'.webp');
    const bytes=readFileSync(new URL('../public'+p.image,import.meta.url));
    assert.equal(bytes.toString('ascii',0,4),'RIFF');
    assert.equal(bytes.toString('ascii',8,12),'WEBP');
  }
  const womenProducts = products.filter(p=>p.gender==='WOMEN');
  assert.equal(womenProducts.length,50);
  assert.ok(womenProducts.every(p=>p.image==='/product-references/'+p.sku+'.webp'));
  assert.equal(new Set(womenProducts.map(p=>p.image)).size,50);
  // Verify actual file bytes differ, not just their filenames.
  const hashes=womenProducts.map(p=>createHash('sha256').update(readFileSync(new URL('../public'+p.image,import.meta.url))).digest('hex'));
  assert.equal(new Set(hashes).size,50);
  const menImages=new Set(products.filter(p=>p.gender==='MEN'&&p.image).map(p=>p.image));
  const womenImages=new Set(products.filter(p=>p.gender==='WOMEN'&&p.image).map(p=>p.image));
  assert.equal([...menImages].filter(i=>womenImages.has(i)).length,0);
  for(const p of products){
    assert.equal(p.gender,p.id.startsWith('SLK-M-')?'MEN':'WOMEN');
    assert.ok(p.subCategory.startsWith(p.gender==='MEN'?"Men's":"Women's"));
    assert.ok(p.desc.includes('Available sizes: '+p.sizes.join(', ')));
    assert.doesNotMatch(p.desc, /\b(?:AI|customer care|contact the store|before ordering|listed colour|listed sizes)\b/i);
    assert.ok(p.desc.length > 90);
    assert.equal('fabric' in p,false);
    const server=catalog.products.find(x=>x.id===p.id);
    assert.deepEqual(server,Object.fromEntries(['id','sku','name','gender','subCategory','price','sizes','image','desc'].map(k=>[k,p[k]])));
  }
  assert.equal(new Set(products.map(p=>p.desc)).size,100);
  for(const p of products){
    run('openProductModal('+JSON.stringify(p.id)+')');
    const modal=run('document.getElementById("productModalContent").innerHTML');
    assert.doesNotMatch(modal, /\b(?:AI|customer care|contact the store|before ordering)\b/i);
    assert.match(modal, /data-reference-label[^>]*>Illustrative image<\/span>/);
    assert.match(modal, /not an actual product photograph/);
    assert.doesNotMatch(modal, /actual product and colour may differ|Illustrative image for style reference/);
  }
  for(const gender of ['MEN','WOMEN']){
    const filtered=JSON.parse(run(`state.category="${gender}";state.subCategory="ALL";JSON.stringify(getFiltered())`));
    assert.equal(filtered.length,50);
    assert.ok(filtered.every(p=>p.gender===gender));
  }
  assert.match(run('cardHTML(ALL_PRODUCTS.find(p=>!isGeneratedReference(p.image)))'),/Style reference/);
  assert.match(run('cardHTML(ALL_PRODUCTS.find(p=>isGeneratedReference(p.image)))'),/Illustrative image/);
  assert.match(run('productPicture(null,"Missing","product-img")'),/Product photo pending/);
  run('state.cart=[{id:"SLK-M-004",size:"M",qty:1,image:null}];normalizeCart()');
  assert.equal(run('state.cart[0].image'),'/product-references/SLK-M-004.webp');
});
test('browser-local profiles and receipts do not grant order access',async()=>{
  const {run,element}=frontend();
  assert.equal(run('state.user'),null);
  assert.equal(run('state.orders.length'),0);
  run('sessionReady=true;state.user={name:"Forged Guest"};updatePaymentChoice()');
  assert.equal(element('submitCheckoutButton').type,'button');
  assert.match(element('submitCheckoutButton').textContent,/Sign in with Google/);
  run('signInForCheckout=()=>{returnAfterGoogle="/cart";}');
  await run('submitCheckout({preventDefault(){}})');
  assert.equal(run('returnAfterGoogle'),'/cart');
  assert.equal(run('state.orders.length'),0);
  run('verifiedUser={name:"Verified",email:"verified@example.com"};updatePaymentChoice()');
  assert.equal(element('submitCheckoutButton').type,'submit');
  assert.match(element('submitCheckoutButton').textContent,/Confirm Cash on Delivery/);
});
