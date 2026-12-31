/* No model calls or demo fixtures: every displayed record comes from the API. */
(() => {
  const root = document.getElementById('mhk-preview');
  let state = {screen: location.pathname === '/plates' ? 'plates' : location.pathname === '/sources' ? 'sources' : location.pathname === '/demo' ? 'explore' : location.pathname === '/connect' ? 'connect' : 'home', lang: MhkI18n.lang, radius: 500, code: 'http'};
  const clients=['codex','chatgpt','claude','cursor','other'];
  const clientFromUrl=()=>{const value=new URLSearchParams(location.search).get('client');return clients.includes(value)?value:'codex';};
  let clientKind=clientFromUrl();
  let selected = null, response = null, population = null, requestQuery = '', pending = false;
  let generation = 0, districtGeneration=0, districtId='', districtOptions=null, districtRead=false, populationError=false;
  let plateResult = null, platePending = false, plateError = '', plateRequest = null;
  let plateGeneration = 0;
  const $ = selector => root.querySelector(selector);
  const label = value => value?.[state.lang === 'en' ? 'en' : 'zhHant'] || value?.en || value?.zhHant || '—';


  function error(message) { $('#mhk-error').hidden = !message; $('#mhk-error').textContent = message || ''; }
  async function api(path, signal) {
    const {fetchPublicJson} = await import('./http.js');
    return fetchPublicJson(path,undefined,{signal});
  }
  // Private configuration files only. Do not put an ID in a CLI command,
  // URL, analytics event, page text or persistent browser storage.
  const repeat = $('#mhk-repeat');
  const setupIds = new Map();
  function canOfferReporting() {
    if (state.screen !== 'connect' || !['codex','cursor'].includes(clientKind)
        || !window.isSecureContext || !window.crypto?.randomUUID || !navigator.clipboard?.writeText
        || navigator.globalPrivacyControl === true || navigator.doNotTrack === '1'
        || window.mhkAnalyticsDisabled) return false;
    try {
      if (/(?:^|;\s*)__Host-mhk_analytics=off(?:;|$)/.test(document.cookie)) return false;
      return JSON.parse(localStorage.getItem('mhk-analytics-choice'))?.allowed !== false;
    } catch { return false; }
  }
  function refreshReporting(){
    if(!repeat)return;
    repeat.hidden=!canOfferReporting();
    if (repeat.hidden) setupIds.clear();
    if (repeat.hidden || repeat.dataset.reportingClient!==clientKind) {
      repeat.open=false;
      $('#mhk-repeat-status').textContent='';
    }
    repeat.dataset.reportingClient=clientKind;
  }
  $('#mhk-repeat-copy')?.addEventListener('click',async()=>{
    if(!repeat?.open || !canOfferReporting())return refreshReporting();
    const status=$('#mhk-repeat-status');
    try {
      const id=setupIds.get(clientKind) || crypto.randomUUID();
      setupIds.set(clientKind,id);
      let config=$('#mhk-install').textContent;
      if(clientKind==='codex') config+='\nhttp_headers = { "X-Mcp-Usage-Installation" = "'+id+'", "X-Mcp-Usage-External" = "declared" }';
      else {
        const parsed=JSON.parse(config);
        parsed.mcpServers['mcp.hk'].headers={'X-Mcp-Usage-Installation':id,'X-Mcp-Usage-External':'declared'};
        config=JSON.stringify(parsed,null,2);
      }
      await navigator.clipboard.writeText(config);
      status.textContent=MhkI18n.t('repeatCopied');
      window.mhkSetupEvent?.('setup_config_copied');
    } catch { status.textContent=MhkI18n.t('repeatFailed'); }
  });
  window.addEventListener('storage',refreshReporting);
  window.addEventListener('mhk:privacy',refreshReporting);
  function render() {
    root.querySelectorAll('[data-page]').forEach(e => e.hidden = e.dataset.page !== state.screen);
    root.querySelectorAll('[data-screen]').forEach(e => { if (e.dataset.screen === state.screen) e.setAttribute('aria-current', 'page'); else e.removeAttribute('aria-current'); });
    MhkI18n.apply();
    if (document.documentElement?.dataset?.discovery !== 'true') document.title = MhkI18n.t(state.screen + 'PageTitle');
    renderCoverage();
    renderStatus();
    if (state.screen === 'sources' && !statusStarted) { statusStarted = true; status(); }
    const endpoint = location.origin + '/mcp';
    $('[data-dynamic=endpoint]').textContent = endpoint;
    const examples = {chatgpt: endpoint, codex: `[mcp_servers."mcp.hk"]\nurl = "${endpoint}"\nstartup_timeout_sec = 120`, claude: `claude mcp add --transport http mcp-hk ${endpoint}`, other: 'https://mcp.hk/mcp', cursor: JSON.stringify({mcpServers: {'mcp.hk': {url: endpoint}}}, null, 2)};
    $('#mhk-install').textContent = examples[clientKind];
    refreshReporting();
    $('#mhk-client-help').textContent = MhkI18n.t('help_' + clientKind);
    root.querySelectorAll('[data-client]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.client === clientKind)));
    $('#mhk-radius').value = String(state.radius);
    $('#mhk-address-form button').disabled = pending;
    $('.mhk-found').hidden = !selected;
    if (selected) {
      $('[data-dynamic=address]').textContent = label(selected.address);
      const district= districtOptions?.find(row=>row.id===selected.districtId);
      const districtName = district ? label(district.name) : selected.districtId || MhkI18n.t('districtUnavailable');
      $('.mhk-found small').textContent = districtName;
    }
    $('.mhk-explore-grid').hidden = !selected;
    if(state.screen==='explore'&&districtOptions===null&&!districtRead){
      districtRead=true;
      api('/api/v1/districts').then(result=>{districtOptions=result.items;render();}).catch(()=>{districtOptions=[];render();});
    }
    const districtPicker=$('#mhk-district');
    if(districtPicker){
      const first=document.createElement('option');first.textContent=MhkI18n.t('chooseDistrict');first.value='';
      districtPicker.replaceChildren();districtPicker.append(first);
      for(const district of districtOptions||[]){
        const option=document.createElement('option');option.textContent=label(district.name);option.value=district.id;districtPicker.append(option);
      }
      districtPicker.value=districtId;districtPicker.disabled=!districtOptions?.length;
    }
    const list = $('.mhk-results'); list.replaceChildren();
    for (const [i, record] of (response?.data.items || []).entries()) {
      const row = document.createElement('div'); row.className = 'mhk-result';
      const index = document.createElement('span'); index.className = 'mhk-index'; index.textContent = String(i + 1).padStart(2, '0');
      const names = document.createElement('div');
      const name = document.createElement('div'); name.className = 'mhk-result-name'; name.textContent = record.quality?.sourceNameMissing ? `${MhkI18n.t('sourceNameMissing')} · ${record.id}` : label(record.name);
      const detail = document.createElement('div'); detail.className = 'mhk-result-sub'; detail.textContent = `${record.licenceType} · ${label(record.address)}`;
      names.append(name, detail);
      const d = document.createElement('span'); d.className = 'mhk-distance'; d.textContent = record.distanceM == null ? '—' : `${Math.round(record.distanceM)} m`;
      row.append(index, names, d); list.append(row);
    }
    if (response && !response.data.items.length) {
      const empty = document.createElement('p'); empty.textContent = state.lang === 'en' ? 'No licence records in this radius.' : '此範圍內沒有牌照記錄。'; list.append(empty);
    }
    const summary = response?.data.summary;
    $('[data-dynamic=count]').textContent = summary ? `${summary.totalMatched} ${state.lang === 'en' ? 'matching licences · straight-line distance' : '項符合條件的牌照 · 直線距離'}${response.meta.truncated ? ' · ' + response.data.items.length + (state.lang === 'en' ? ' shown' : ' 項已顯示') : ''}` : pending ? MhkI18n.t('loading') : '';
    if (summary?.spatialCoverage.unlocatedCount) $('[data-dynamic=count]').textContent += ` · ${summary.spatialCoverage.unlocatedCount} ${MhkI18n.t('unlocated')}`;
    const more = $('#mhk-more'); more.hidden = !response?.meta.nextCursor; more.disabled = pending;
    more.textContent = state.lang === 'en' ? 'Load more' : '載入更多';
    $('[data-dynamic=groups]').textContent = (summary?.byLicenceType || []).map(g => `${g.licenceType}: ${g.count}`).join(' · ');
    const warnings = [...(response?.warnings || []), ...(population?.warnings || [])];
    $('#mhk-warnings').hidden = !warnings.length;
    $('#mhk-warnings').textContent = warnings.map(w => `${w.code}: ${w.message}`).join(' · ');
    $('.mhk-pop-value').textContent = population ? population.data.population.toLocaleString(state.lang === 'en' ? 'en-HK' : 'zh-HK') + ' ' + MhkI18n.t('populationUnitText') : '—';
    $('[data-dynamic=year]').textContent = population?.data.referencePeriod || '—';
    const districtFacts=$('#mhk-district-facts');
    districtFacts?.replaceChildren();
    if(population&&districtFacts){
      districtFacts.append(document.createTextNode(`${label(population.data.name)} · ${population.data.areaKm2} km² · ${population.data.populationDensity.toLocaleString()} ${MhkI18n.t('personsKm')}`));
      const source=population.provenance?.[0];
      if(source?.sourceUrl){const link=document.createElement('a');link.href=source.sourceUrl;link.textContent=source.attribution||MhkI18n.t('originalSource');link.rel='noreferrer';districtFacts.append(document.createTextNode(' · '),link);}
    }else if(populationError&&districtFacts)districtFacts.textContent=MhkI18n.t('districtUnavailable');
    root.querySelectorAll('[data-code]').forEach(e => e.setAttribute('aria-pressed', String(e.dataset.code === state.code)));
    let code = `GET ${location.origin}/api/v1/restaurants?${requestQuery || 'lat=…&lon=…&includeSummary=true'}`;
    if (state.code === 'mcp') code = JSON.stringify({tool: 'hk_restaurant_search', arguments: selected ? {lat: selected.latitude, lon: selected.longitude, radiusM: state.radius, includeSummary: true, lang: state.lang === 'en' ? 'en' : 'zh-Hant'} : {}}, null, 2);
    if (state.code === 'json') code = JSON.stringify(response || {state: MhkI18n.t('chooseAddress')}, null, 2);
    $('[data-dynamic=code]').textContent = code;
    const provenance = [ ...(response?.provenance || []), ...(population?.provenance || []) ];
    const sourceBox = $('.mhk-code-source'); sourceBox.replaceChildren();
    for (const p of provenance) {
      const line = document.createElement('p');
      const a = document.createElement('a'); a.href = p.sourceUrl; a.textContent = p.attribution; a.rel = 'noreferrer';
      const stamp = document.createElement('span'); stamp.textContent = ` · ${MhkI18n.t('checked')} ${p.lastCheckedAt}${p.stale ? ' · ' + MhkI18n.t('stale') : ''}${p.referencePeriod ? ` · ${MhkI18n.t('year')} ${p.referencePeriod}` : ''}`;
      line.append(a, stamp); sourceBox.append(line);
    }
    if (!provenance.length) sourceBox.textContent = translations[state.lang].provenanceLabel;
    renderPlates();
  }

  function renderPlates() {
    const data = plateResult?.data;
    $('#mhk-plate-form').querySelectorAll('button').forEach(b => b.disabled = platePending);
    const msg = $('#mhk-plate-message');
    msg.textContent = plateError || (platePending ? (state.lang === 'en' ? 'Reading Plate.hk…' : '正在讀取 Plate.hk…') : '');
    const box = $('#mhk-plate-results'); box.replaceChildren();
    if (data) {
      const summary = document.createElement('p');
      summary.textContent = data.method ? `${data.sampleSize ?? '—'} ${state.lang === 'en' ? 'comparable plates' : '個相近車牌'} · ${MhkI18n.recordDate(data.dateFrom)} → ${MhkI18n.recordDate(data.dateTo)}` : `${data.total} ${state.lang === 'en' ? 'historical records' : '項歷史紀錄'} · ${data.query}`;
      box.append(summary);
      if (data.method) {
        const method = document.createElement('p'); method.className = 'mhk-note'; method.textContent = data.method;const scope=document.createElement('p');scope.className='mhk-note';scope.textContent=MhkI18n.t('plateCohortNote');box.append(method,scope);
        const stats = document.createElement('p');
        stats.textContent = data.statistics ? `${MhkI18n.t('historicalHkd')} · ${MhkI18n.t('percentile25')} ${data.statistics.p25.toLocaleString()} · ${MhkI18n.t('median')} ${data.statistics.median.toLocaleString()} · ${MhkI18n.t('percentile75')} ${data.statistics.p75.toLocaleString()}` : (state.lang === 'en' ? 'No qualified historical price distribution.' : '未有足夠成交紀錄作比較。');
        box.append(stats);
      }
      for (const record of data.items) {
        const row = document.createElement('article'); row.className = 'mhk-plate-record';
        const mark = document.createElement('strong');
        mark.textContent = Array.isArray(record.double_line) ? record.double_line.join('\n') : record.double_line || record.single_line;
        const context = document.createElement('p');
        const dateLabel = record.auction_date_label || (record.date_precision === 'year_range' ? record.year_range : record.auction_date);
        context.textContent = [MhkI18n.plateCell('auction_date_label',dateLabel),MhkI18n.plateCell('dataset_key',record.dataset_key),MhkI18n.plateCell('result_status',record.result_status)].join(' · ');
        const amount = document.createElement('span');
        amount.textContent = record.amount_hkd == null ? (state.lang === 'en' ? 'No recorded amount' : '未有記錄金額') : `HK$${record.amount_hkd.toLocaleString()}`;
        const links = document.createElement('p');
        for (const [url, title] of [[record.pdf_url || record.source_url, state.lang === 'en' ? 'Original source ↗' : '原始來源 ↗'], [record.detailUrl, 'Plate.hk ↗']]) {
          if (!url) continue;
          const a = document.createElement('a'); a.href = url; a.textContent = title; a.rel = 'noreferrer'; links.append(a, ' ');
        }
        row.append(mark, amount, context, links); box.append(row);
      }
      if (!data.items.length) {
        const empty = document.createElement('p'); empty.textContent = state.lang === 'en' ? 'No historical records matched. This does not establish availability.' : '找不到相關拍賣紀錄，並不代表此車牌可供購買。'; box.append(empty);
      }
    }
    const more = $('#mhk-plate-more'); more.hidden = !data?.nextPage; more.disabled = platePending;
    if (plateRequest) {
      const {kind, params} = plateRequest;
      $('#mhk-plate-code').textContent = `GET ${location.origin}/api/v1/plates/${kind}?${new URLSearchParams(params)}\n\nMCP: ${kind === 'search' ? 'hk_plate_search' : 'hk_plate_comparables'}(${JSON.stringify(params, null, 2)})`;
    }
    const p = plateResult?.provenance[0];
    $('#mhk-plate-source').textContent = p ? `${p.attribution} · ${MhkI18n.t('checked')} ${p.lastCheckedAt} · ${MhkI18n.t('fiveMinuteCache')}` : '';
  }

  function plateUrl(push=true){if(!plateRequest)return;const u=new URL(location.href);for(const key of ['q','mode','dataset','page','pageSize','sort','plateMode'])u.searchParams.delete(key);u.searchParams.set('plateMode',plateRequest.kind);for(const [k,v]of Object.entries(plateRequest.params))u.searchParams.set(k,v);u.searchParams.set('lang',MhkI18n.locale);history[push?'pushState':'replaceState'](null,'',u.pathname+u.search);}
  function restorePlates(){if(state.screen!=='plates')return;const p=new URL(location.href).searchParams;if(!p.get('q'))return;const kind=p.get('plateMode')==='comparables'?'comparables':'search',params={q:p.get('q'),page:Math.max(1,Math.min(100,Number(p.get('page'))||1)),pageSize:5};$('#mhk-plate-query').value=params.q;if(kind==='search'){params.mode=p.get('mode')==='contains'?'contains':'exact';params.dataset=p.get('dataset')||'all';params.sort='date_desc';$('#mhk-plate-mode').value=params.mode;$('#mhk-plate-dataset').value=params.dataset;}loadPlates(kind,params,false);}
  async function loadPlates(kind, params, push=true) {
    const token = ++plateGeneration;
    plateRequest = {kind, params};if(push)plateUrl();$('#mhk-plate-form .mhk-plate-filters').hidden=kind!=='search';$('#mhk-plate-form').querySelectorAll('[data-kind]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.kind===kind))); platePending = true; plateResult = null; plateError = ''; renderPlates();
    try { const result = await api('/api/v1/plates/' + kind + '?' + new URLSearchParams(params)); if (token === plateGeneration) plateResult = result; }
    catch (e) { if (token === plateGeneration) plateError = e.message; }
    finally { if (token === plateGeneration) { platePending = false; renderPlates(); } }
  }
  $('#mhk-plate-form').addEventListener('submit', e => {
    e.preventDefault();
    const kind = e.submitter?.dataset.kind || 'search';
    const params = {q: $('#mhk-plate-query').value, page: 1, pageSize: 5};
    if (kind === 'search') Object.assign(params, {dataset: $('#mhk-plate-dataset').value, mode: $('#mhk-plate-mode').value, sort: 'date_desc'});
    loadPlates(kind, params);
  });
  $('#mhk-plate-more').addEventListener('click', () => {
    if (!platePending && plateResult?.data.nextPage && plateRequest) loadPlates(plateRequest.kind, {...plateRequest.params, page: plateResult.data.nextPage});
  });

  async function loadNearby() {
    const token = ++generation;
    if (!selected) return;
    if (selected.latitude == null || selected.longitude == null) { error(MhkI18n.t('noCoordinates')); return; }
    pending = true; response = null; error(''); render();
    requestQuery = new URLSearchParams({lat: selected.latitude, lon: selected.longitude, radiusM: state.radius, includeSummary: 'true', lang: state.lang === 'en' ? 'en' : 'zh-Hant'}).toString();
    try {
      const result=await api('/api/v1/restaurants?'+requestQuery);
      if(token===generation)response=result;
    }catch(reason){if(token===generation)error(reason.message);}
    finally{if(token===generation){pending=false;render();}}
  }

  async function loadPopulation(id){
    const token=++districtGeneration;
    districtId=id||'';population=null;populationError=false;render();
    if(!id)return;
    try{
      const result=await api('/api/v1/districts/'+encodeURIComponent(id)+'/statistics');
      if(token===districtGeneration)population=result;
    }catch{if(token===districtGeneration)populationError=true;}
    finally{if(token===districtGeneration)render();}
  }

  $('#mhk-district')?.addEventListener('change',event=>loadPopulation(event.target.value));
  $('#mhk-change-address')?.addEventListener('click',()=>{
    ++generation;selected=null;response=null;pending=false;error('');render();$('#mhk-query').focus();
  });

  $('#mhk-more').addEventListener('click', async () => {
    if (!response?.meta.nextCursor || pending) return;
    const token = generation, previous = response; pending = true; render();
    try {
      const next = await api('/api/v1/restaurants?' + requestQuery + '&cursor=' + encodeURIComponent(previous.meta.nextCursor));
      if (token !== generation) return;
      response = {...next, data: {...next.data, items: [...previous.data.items, ...next.data.items]}};
    } catch (e) { if (token === generation) error(e.message); }
    finally { if (token === generation) { pending = false; render(); } }
  });
  $('#mhk-address-form').addEventListener('submit', async e => {
    e.preventDefault();
    const token = ++generation;
    selected = null; response = null; pending = true; error(''); render();
    $('#mhk-candidates').replaceChildren();
    try {
      const result = await api('/api/v1/addresses/search?' + new URLSearchParams({q: $('#mhk-query').value, limit: '5'}));
      if (token !== generation) return;
      if (!result.data.items.length) error(state.lang === 'en' ? 'No source address matched. Try a building name or street number.' : '找不到符合地址，請試用大廈名稱或街道門牌。');
      for (const item of result.data.items) {
        const button = document.createElement('button'); button.type = 'button'; button.textContent = label(item.address);
        button.addEventListener('click', () => { selected = item; $('#mhk-candidates').replaceChildren(); loadPopulation(item.districtId);loadNearby(); });
        $('#mhk-candidates').append(button);
      }
    } catch (e) { if (token === generation) error(e.message); }
    finally { if (token === generation) { pending = false; render(); } }
  });
  function screenFromPath() { return {'/demo':'explore','/connect':'connect','/plates':'plates','/sources':'sources'}[location.pathname] || 'home'; }
  root.querySelectorAll('[data-screen],[data-go]').forEach(b => b.addEventListener('click', e => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault(); state.screen = b.dataset.screen || b.dataset.go;
    const path = {home:'/',explore:'/demo',connect:'/connect',plates:'/plates',sources:'/sources'}[state.screen];
    if (document.documentElement?.dataset?.discovery === 'true') { location.assign(path + '?lang=' + MhkI18n.locale); return; }
    history.pushState(null, '', path + '?lang=' + MhkI18n.locale); render(); window.dispatchEvent(new Event('mhk:navigate'));
  }));
  window.addEventListener('popstate', () => { state.screen = screenFromPath();clientKind=clientFromUrl();render();restorePlates(); });
  window.addEventListener('mhk:language', () => { state.lang = MhkI18n.lang; render(); });
  $('#mhk-radius').addEventListener('change', e => { state.radius = Number(e.target.value); loadNearby(); });
  root.querySelectorAll('[data-code]').forEach(b => b.addEventListener('click', () => { state.code = b.dataset.code; render(); }));

  let sourceStatus = null, transportStatus = null, statusError = false, statusStarted = false, inventory = null, inventoryError = false;
  function renderStatus() {
    renderTransportStatus();
    const box = $('#mhk-status'); box.replaceChildren();
    if (!sourceStatus) { box.textContent = MhkI18n.t(statusError ? 'statusUnavailable' : 'loading'); return; }
    for (const source of sourceStatus.sources) {
      const item = document.createElement('article');
      const name = document.createElement('h2'); name.textContent = `${(source.title ? (state.lang === 'en' ? source.title : source.titleZhHant || source.title) : MhkI18n.t('source_' + source.sourceId).startsWith('source_') ? (source.attribution || source.sourceId) : MhkI18n.t('source_' + source.sourceId))} · ${MhkI18n.t(source.providerType === 'independent' ? 'independent' : 'government')}`;
      const status = document.createElement('p'); status.textContent = MhkI18n.t(source.statusUrl || source.observationStatusUrl || source.availability === 'checked_on_query' ? 'viewSpecificStatus' : source.refreshHealth?.state === 'degraded' ? 'refreshDegraded' : source.sourceId==='enigma' ? 'archiveQueryable' : !source.lastSuccess ? 'noSuccessfulRead' : source.stale ? 'noRecentCheck' : 'recentCheck') + (source.recordCount ? ` · ${source.recordCount.toLocaleString()} ${MhkI18n.t('records')}` : '');
      const detail = document.createElement('p'); detail.className = 'mhk-small';
      const attempt=[source.lastSuccess, source.lastFailure].filter(Boolean).sort().at(-1);
      detail.textContent = [
        MhkI18n.t('lastAttempt')+' · '+MhkI18n.date(attempt),
        MhkI18n.t('lastSuccess')+' · '+MhkI18n.date(source.lastSuccess),
        source.refreshHealth?.nextDueAt?MhkI18n.t('nextExpectedCheck')+' · '+MhkI18n.date(source.refreshHealth.nextDueAt):'',
        source.lastError?MhkI18n.t('lastError')+' · '+source.lastError:'',
      ].filter(Boolean).join(' · ');
      const link = document.createElement('a'); link.href = source.sourceUrl; link.textContent = MhkI18n.t(source.providerType === 'independent' ? 'providerData' : 'officialDataset'); link.rel = 'noreferrer';
      item.append(name, status);
      if (!source.statusUrl && !source.observationStatusUrl && source.availability !== 'checked_on_query') item.append(detail);
      item.append(link);
      const statusPath=source.statusUrl||source.observationStatusUrl;
      if(statusPath){const a=document.createElement('a'),target=new URL(source.statusPage||statusPath,location.origin);if(source.statusPage)target.searchParams.set('lang',MhkI18n.locale);a.href=target.pathname+target.search+target.hash;a.textContent=MhkI18n.t('coverageAndStatus');item.append(document.createTextNode(' · '),a);}
      box.append(item);
    }
  }
  function renderCoverage() { for (const id of ['#mhk-coverage', '#mhk-source-coverage']) MhkI18n.coverageSummary($(id), inventory, inventoryError); }
  function renderTransportStatus() {
    const box=$('#mhk-feed-status');box.replaceChildren();
    if(!transportStatus){box.textContent=MhkI18n.t(statusError?'statusUnavailable':'loading');return;}
    const groups=new Map();for(const r of transportStatus.resources||[]){const states=groups.get(r.operator)||[];states.push(MhkI18n.t(r.status==='stale'?'transportRefreshDue':r.status));groups.set(r.operator,states);}
    const searches={'KMB/LWB':'KMB','Green minibuses':'GMB','Hong Kong & Kowloon Ferry':'HKKF','New Lantao Bus':'NLB'};
    for(const [operator,states] of groups){const row=document.createElement('article'),h=document.createElement('h3'),p=document.createElement('p'),a=document.createElement('a');h.textContent=operator;p.textContent=[...new Set(states)].join(' · ');a.href='/coverage?'+new URLSearchParams({q:searches[operator]||operator,access:'sources',lang:MhkI18n.locale});a.textContent=MhkI18n.t('sourceStatusLink');row.append(h,p,a);box.append(row);}
  }
  async function status() {
    const outcomes=await Promise.allSettled([api('/api/v1/status'),api('/api/v1/coverage')]);
    if(outcomes[0].status==='fulfilled')sourceStatus=outcomes[0].value;else statusError=true;
    if(outcomes[1].status==='fulfilled')transportStatus=outcomes[1].value.realtimeTransport;else statusError=true;
    renderStatus();
  }
  async function coverage() {
    try { inventory = await api('/assets/overview.json'); } catch { inventoryError = true; }
    renderCoverage();
  }
  root.querySelectorAll('[data-client]').forEach(b => b.addEventListener('click', () => { clientKind=b.dataset.client;
    const target=new URL(location.href);target.searchParams.set('client',clientKind);
    history.replaceState(null,'',target.pathname+target.search+target.hash);
    $('#mhk-copy-status').textContent='';render(); }));
  async function copySetup(value, status, message, event) {
    try {
      await navigator.clipboard.writeText(value);
      status.textContent = message;
      window.mhkSetupEvent?.(event);
    } catch { status.textContent = MhkI18n.t('copyFallback'); }
  }
  $('#mhk-copy').addEventListener('click', () => copySetup(
    $('#mhk-install').textContent, $('#mhk-copy-status'),
    state.lang === 'en' ? ' Copied' : ' 已複製', 'setup_config_copied'));
  $('#mhk-copy-check').addEventListener('click', () => copySetup(
    MhkI18n.t('connectionSuccess'), $('#mhk-check-status'),
    MhkI18n.t('checkCopied'), 'setup_prompt_copied'));
  const compare = $('#mhk-compare');
  compare.addEventListener('click', async () => {
    const output = $('#mhk-reference');
    compare.disabled = true;
    output.textContent = MhkI18n.t('checkWait');
    try {
      const {data, provenance} = await api('/api/v1/districts/central-western/statistics');
      const url = new URL(provenance[0].sourceUrl);
      if (url.origin !== 'https://data.gov.hk' || data.districtId !== 'central-western' ||
          !Number.isInteger(data.population) || !Number.isInteger(data.referencePeriod)) throw Error();
      const source = document.createElement('a');
      source.href = url.href;
      source.textContent = MhkI18n.t('checkSource');
      output.replaceChildren(label(data.name) + ' · ' + data.referencePeriod + ' · ' +
        data.population.toLocaleString('en-HK') + ' · ', source);
      window.mhkSetupEvent?.('setup_reference_viewed');
    } catch { output.textContent = MhkI18n.t('checkError'); }
    finally { compare.disabled = false; }
  });
  window.addEventListener('mhk:language', () => {
    $('#mhk-reference').textContent = '';
    $('#mhk-check-status').textContent = '';
  });
  render(); coverage();restorePlates();
})();
