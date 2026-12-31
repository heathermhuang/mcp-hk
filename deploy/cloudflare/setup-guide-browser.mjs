import assert from 'node:assert/strict';
import {chromium} from 'playwright';

const origin=process.env.MCP_HK_TEST_ORIGIN||'http://127.0.0.1:8765';
const browser=await chromium.launch({headless:true,...(process.env.MCP_HK_CHROME?{executablePath:process.env.MCP_HK_CHROME}:{})});
try{
  for(const width of [390,1280])for(const lang of ['en','zh-Hant']){
    const context=await browser.newContext({viewport:{width,height:900},permissions:['clipboard-read','clipboard-write']});
    // Keep generated private settings off the real clipboard and test logs.
    await context.addInitScript(()=>{
      if(location.pathname==='/connect'){
        Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{window.copied=value;}}});
      }
    });
    const page=await context.newPage(),errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await context.route('https://hk.app/**',route=>route.abort());
    await context.route('https://www.googletagmanager.com/**',route=>route.abort());
    await page.goto(origin+'/guides/connect-ai-to-hong-kong-data?lang='+lang,{waitUntil:'domcontentloaded'});
    const guide=page.locator('#article'),locations={};
    assert.match(await guide.innerText(),/hk_district_statistics.*central-western/);
    for(const client of ['codex','chatgpt','claude','cursor','other']){
      const target=guide.locator('a[href^="/connect?client='+client+'"]');
      locations[client]=await target.getAttribute('href');
      assert.equal(new URL(locations[client],origin).hash,'#client-settings');
    }
    for(const [client,location] of Object.entries(locations)){
      await page.goto(origin+location,{waitUntil:'domcontentloaded'});
      const selected=page.locator('[data-client="'+client+'"]');
      assert.equal(await selected.getAttribute('aria-pressed'),'true');
      assert.match(await page.locator('[data-i18n=connectionSuccess]').innerText(),/hk_district_statistics.*central-western/);
      assert.ok((await page.locator('#mhk-install').innerText()).includes('/mcp'));
      assert.equal(new URL(page.url()).searchParams.get('lang'),lang);
      const optional=page.locator('#mhk-repeat');
      assert.equal(await optional.isVisible(),['cursor','codex'].includes(client));
      await page.locator('#mhk-copy').click();
      assert.ok(await page.evaluate(()=>!window.copied.includes('X-Mcp-Usage-Installation')));
      if (client==='chatgpt'){
        assert.equal(await page.evaluate(()=>window.copied),origin+'/mcp');
        assert.match(await page.locator('#mhk-client-help').innerText(),/ChatGPT/);
        await page.locator('#mhk-copy-check').click();
        assert.equal(await page.evaluate(()=>window.copied),await page.locator('[data-i18n=connectionSuccess]').innerText());
        await page.route('**/api/v1/districts/central-western/statistics', r=>r.fulfill({json:{data:{districtId:'central-western',referencePeriod:2024,population:232200,name:{en:'Central and Western',zhHant:'中西區'}},provenance:[{sourceUrl:'https://data.gov.hk/en-data/dataset/example'}]}}));
        await page.locator('#mhk-compare').click();
        await page.locator('#mhk-reference a').waitFor({timeout:5000});
        assert.match(await page.locator('#mhk-reference').innerText(),/2024.*232,200/);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      }
      if(await optional.isVisible()){
        await optional.locator('summary').click();
        await page.locator('#mhk-repeat-copy').click();
        assert.ok(await page.evaluate(()=>{
          const field='X-Mcp-Usage-Installation', text=window.copied || '';
          const id=text.match(/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}/)?.[0];
          return id && text.includes('X-Mcp-Usage-External') && text.includes('declared') && text.includes(field) && ![location.href,document.body.textContent,JSON.stringify(localStorage),JSON.stringify(sessionStorage)].some(v=>v.includes(id));
        }));
        await page.evaluate(()=>{window.firstSettings=window.copied;});
        await page.locator('#mhk-repeat-copy').click();
        assert.ok(await page.evaluate(()=>window.firstSettings===window.copied));
        await page.evaluate(()=>{localStorage.setItem('mhk-analytics-choice',JSON.stringify({version:1,allowed:false}));window.dispatchEvent(new Event('storage'));});
        assert.equal(await optional.isVisible(),false);
        await page.evaluate(()=>localStorage.removeItem('mhk-analytics-choice'));
      }
    }
    await page.locator('[data-client=cursor]').press('Enter');
    assert.equal(new URL(page.url()).searchParams.get('client'),'cursor');
    await page.reload({waitUntil:'domcontentloaded'});
    assert.equal(await page.locator('[data-client=cursor]').getAttribute('aria-pressed'),'true');
    await page.goto(origin+'/guides/hong-kong-open-data-api?lang='+lang,{waitUntil:'domcontentloaded'});
    const copy=page.locator('#article .mhk-example-actions button').first();
    await copy.press('Enter');
    assert.match(await page.evaluate(()=>navigator.clipboard.readText()),/central-western\/statistics/);
    const operation=page.locator('#article a[href*="operation-POST"][href$="query"]');
    await operation.first().press('Enter');
    const details=page.locator('details.docs-operation[open]').filter({hasText:'/api/v1/resources/{resourceId}/query'}).first();
    await details.waitFor();
    assert.match(await details.innerText(),/temperature\/data/);
    assert.match(await details.innerText(),/provenance/);
    await details.locator('.mhk-example-actions button').press('Enter');
    const command=await page.evaluate(()=>navigator.clipboard.readText());
    assert.match(command,/curl -fsS.*temperature\/data.*\/query/);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    assert.deepEqual(errors,[]);await context.close();
  }
  console.log('Client links, district success check, copyable examples and HTTP deep links passed in both locales and widths.');
}finally{await browser.close();}
