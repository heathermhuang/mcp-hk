import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';
class Element {
  constructor(tag){this.tag=tag;this.children=[];this.listeners={};this.textContent='';this.disabled=false;this.open=false;this.modal=false;this.isConnected=true;}
  focus(options){if(this.ownerDocument)this.ownerDocument.activeElement=this;this.focusOptions=options;}
  append(...els){this.children.push(...els);}setAttribute(){}addEventListener(name,fn){this.listeners[name]=fn;}show(){this.open=true;this.modal=false;this.focus();}showModal(){this.open=true;this.modal=true;this.focus();}close(){this.open=false;this.modal=false;}
}
async function browser({early,stored=null,id='G-TEST123456',url='https://mcp.hk/coverage?q=private-query#secret',gpc=false,dnt=false}={}){
  let saved=stored,reloaded=false;const button=new Element('button'),body=new Element('body'),head=new Element('head'),calls=[];
  const document={body,head,cookie:'',activeElement:null,createElement:tag=>Object.assign(new Element(tag),{ownerDocument:document}),querySelector:()=>null,addEventListener:(name,fn)=>{button.listeners[name]=()=>fn({target:{closest:()=>button}});}};
  const initialFocus=document.createElement('input');document.activeElement=initialFocus;
  const location=new URL(url);location.reload=()=>{reloaded=true;};
  const listeners={};
  const context=vm.createContext({document,location,navigator:{globalPrivacyControl:gpc,doNotTrack:dnt?'1':null},localStorage:{getItem:()=>saved,setItem:(k,v)=>{saved=v;}},fetch:async url=>{calls.push(url);return {ok:true,json:async()=>({googleAnalyticsId:id})};},Date,URL});
  context.window=context;context.Event=Event;context.dispatchEvent=event=>listeners[event.type]?.(event);context.addEventListener=(name,fn)=>{listeners[name]=fn;};context.MhkI18n={t:key=>key,locale:'zh-Hant'};
  vm.runInContext(readFileSync(new URL('../../src/mcp_open_data_hk/web/analytics.js',import.meta.url),'utf8'),context);
  early?.(context,body.children[0]);
  await new Promise(resolve=>setImmediate(resolve));
  const dialog=body.children[0];return {context,listeners,document,initialFocus,dialog,button,head,calls,reloaded:()=>reloaded,saved:()=>saved,reject:dialog.children[4],accept:dialog.children[5]};
}
test('Google starts automatically without a choice and an explicit opt-out stops it',async()=>{
  const b=await browser();assert.equal(b.head.children.length,1);assert.ok(b.context.dataLayer);assert.equal(b.saved(),null);assert.deepEqual(b.calls,['/assets/site-config.json']);assert.equal(b.dialog.open,false);assert.equal(b.dialog.children[2].textContent,'analyticsAutomatic');
  let optedOut=false;
  b.context.addEventListener('mhk:privacy',()=>{optedOut=b.context.mhkAnalyticsDisabled;});
  b.reject.listeners.click();assert.equal(optedOut,true);assert.equal(b.context['ga-disable-G-TEST123456'],true);assert.equal(JSON.parse(b.saved()).allowed,false);
  b.button.listeners.click();assert.equal(b.dialog.open,true);assert.equal(b.dialog.modal,true);
});
test('automatic collection sends sanitized page views without search, fragment or advertising consent',async()=>{
  const b=await browser();b.accept.listeners.click();assert.equal(b.head.children.length,1);assert.match(b.head.children[0].src,/googletagmanager\.com\/gtag\/js\?id=G-TEST123456/);
  const commands=b.context.dataLayer.map(args=>Array.from(args));
  const config=commands.find(args=>args[0]==='config');assert.equal(config[2].send_page_view,false);assert.equal(config[2].allow_google_signals,false);
  const event=commands.find(args=>args[0]==='event');assert.equal(event[2].page_location,'https://mcp.hk/coverage');assert.equal(event[2].page_referrer,'');
  assert.doesNotMatch(JSON.stringify(commands),/private-query|secret/);assert.equal(commands[1][2].ad_user_data,'denied');
  b.document.cookie='_ga=old; _ga_TEST123456=old';b.reject.listeners.click();assert.equal(b.context['ga-disable-G-TEST123456'],true);assert.equal(b.reloaded(),true);assert.match(b.document.cookie,/Max-Age=0/);
});
test('saved consent, expiration, browser opt-out, disabled config and previews are enforced',async()=>{
  const saved=JSON.stringify({version:1,allowed:true,at:Date.now()});
  assert.equal((await browser({stored:saved})).head.children.length,1);
  for(const options of [{stored:saved,gpc:true},{stored:saved,dnt:true},{id:''},{url:'http://127.0.0.1:8765/'},{url:'https://mcp-hk.measurable.workers.dev/'}]){
    const b=await browser(options);assert.equal(b.head.children.length,0);assert.equal(b.accept.disabled,true);
  }
  const expired=await browser({stored:JSON.stringify({version:1,allowed:true,at:Date.now()-180*86400000})});assert.equal(expired.head.children.length,1);assert.equal(expired.dialog.children[2].textContent,'analyticsAutomatic');assert.equal(expired.dialog.open,false);
});

test('in-app navigation is counted once per path and never includes queries',async()=>{
  const b=await browser();b.accept.listeners.click();
  b.context.location.pathname='/connect';b.context.location.search='?token=private';b.listeners['mhk:navigate']();b.listeners.popstate();
  const events=b.context.dataLayer.map(args=>Array.from(args)).filter(args=>args[0]==='event');
  assert.equal(events.length,2);assert.equal(events[1][2].page_location,'https://mcp.hk/connect');assert.doesNotMatch(JSON.stringify(events),/token|private/);
});

test('settings opens an explicit localized modal without starting suppressed analytics',async()=>{
 const b=await browser({gpc:true});b.button.listeners.click();
 assert.equal(b.dialog.open,true);assert.equal(b.dialog.modal,true);
 assert.equal(b.head.children.length,0);assert.equal(b.dialog.children[3].href,'/privacy?lang=zh-Hant');
 assert.equal(b.dialog.children[2].textContent,'analyticsOptOut');
});

test('the asynchronous passive notice preserves an already focused search control',async()=>{
 const b=await browser();assert.equal(b.document.activeElement,b.initialFocus);
 assert.equal(b.dialog.modal,false);assert.equal(b.head.children.length,1);
});

test('playground intent and result data never enter analytics',async()=>{
 const b=await browser({url:'https://mcp.hk/playground?lang=en#p=private-address-record-identifier'});b.context.document.title='selected-result-data';b.context.document.body.textContent='returned-result-data';b.context.location.pathname='/coverage';b.listeners['mhk:navigate']();assert.ok(b.context.dataLayer);assert.equal(b.saved(),null);const commands=b.context.dataLayer.map(args=>Array.from(args));assert.doesNotMatch(JSON.stringify(commands),/private-address|record-identifier|lang=en|#p=|result-data/);const event=commands.find(args=>args[0]==='event');assert.equal(event[2].page_location,'https://mcp.hk/playground');
});

test('expired explicit opt-outs remain off after the automatic default change',async()=>{
 const b=await browser({stored:JSON.stringify({version:1,allowed:false,at:Date.now()-181*86400000})});
 assert.equal(b.head.children.length,0);assert.equal(b.dialog.open,false);
 assert.equal(b.dialog.children[2].textContent,'analyticsDisabled');
 b.accept.listeners.click();assert.equal(b.head.children.length,1);assert.equal(JSON.parse(b.saved()).allowed,true);
});

test('setup events use a closed list, honor opt-outs and never include settings or prompt data',async()=>{
  for (const options of [{},{dnt:true},{gpc:true},{stored:JSON.stringify({version:1,allowed:false})},{url:'https://mcp.hk/'}]){
    const b=await browser({url:'https://mcp.hk/connect?client=private#secret',...options});
    const names=['setup_config_copied','setup_prompt_copied','setup_reference_viewed'];
    for (const name of [...names,'private-input']) b.context.mhkSetupEvent(name);
    const events=(b.context.dataLayer||[]).filter(args=>args[0]==='event' && args[1]!=='page_view');
    assert.deepEqual(Array.from(events,args=>args[1]),Object.keys(options).length?[]:names);
    assert.doesNotMatch(JSON.stringify(events),/private|secret|Installation/);
    if(!Object.keys(options).length){
      b.reject.listeners.click();
      const size=b.context.dataLayer.length;
      b.context.mhkSetupEvent(names[0]);
      assert.equal(b.context.dataLayer.length,size);
    }
  }
});

test('a copy before config loads is counted once, with no replay after a privacy refusal',async()=>{
  for (const refuse of [false,true]){
    const b=await browser({url:'https://mcp.hk/connect?secret#private',early:(context,dialog)=>{
      context.mhkSetupEvent('setup_config_copied');
      context.mhkSetupEvent('secret');
      if(refuse) dialog.children[4].listeners.click();
    }});
    if (refuse) b.accept.listeners.click();
    const events=Array.from(b.context.dataLayer||[],a=>a[1]).filter(v=>typeof v==='string'&&v.startsWith('setup'));
    assert.deepEqual(events,refuse?[]:['setup_config_copied']);
    assert.doesNotMatch(JSON.stringify(b.context.dataLayer),/secret|private/);
  }
});
