import {pagePackage} from './company-export.js';
import {fetchPublicJson} from './http.js';
const $=id=>document.getElementById(id),t=(k,v)=>window.MhkI18n.t(k,v);
let generation=0,version,currentPage,pages=[null],page=0,selected={};
const value=x=>x==null?t('hkexUnknown'):String(x);
function text(tag,v){const n=document.createElement(tag);n.textContent=value(v);return n;}
function button(v,fn){const n=text('button',v);n.type='button';n.className='mhk-button mhk-secondary';n.addEventListener('click',fn);return n;}
async function request(path,params={}){const u=new URL('/api/v1/hkex/latest/'+path,location.origin);for(const [k,v] of Object.entries(params))if(v!=null&&v!=='')u.searchParams.set(k,v);return fetchPublicJson(u);}
function clear(){currentPage=null;$('daily-list').replaceChildren();$('daily-detail').replaceChildren();$('daily-detail-section').hidden=true;$('daily-export').disabled=true;$('daily-export-status').textContent='';$('daily-next').hidden=true;$('daily-previous').hidden=true;$('daily-gaps').textContent='';$('daily-unscheduled').textContent='';}
function clock(v){if(!v)return t('hkexUnknown');return new Intl.DateTimeFormat(window.MhkI18n.locale,{timeZone:'Asia/Hong_Kong',dateStyle:'medium',timeStyle:'short'}).format(new Date(v));}
async function status(){const turn=++generation;clear();version=null;$('daily-workspace').hidden=true;$('daily-coverage').textContent='';$('daily-update').textContent='';try{const r=await request('status');if(turn!==generation)return;if(r.state!=='available'){$('daily-status').textContent=t('dailyNotReady');return;}version=r.version;$('daily-workspace').hidden=false;$('daily-status').textContent=t('dailyReady');$('daily-coverage').textContent=t('dailyCoverage',{date:r.coverage.latestSummaryDate,rows:r.coverage.rows.toLocaleString()});const u=r.updater;$('daily-update').textContent=t('dailyChecks',{checked:clock(u.lastChecked),success:clock(u.lastSuccessfulRead)});$('daily-warning').textContent=u.holdCode||u.lastRun?.state==='failed'?t('dailyUpdaterHeld'):u.pendingVersion?t('dailyPending'):'';selected={stockCode:$('daily-stock').value.trim()||undefined,start:$('daily-start').value||undefined,end:$('daily-end').value||undefined};pages=[null];page=0;if(Boolean(selected.start)!==Boolean(selected.end)){$('daily-message').textContent=t('dailyBothDates');return;}await load();}catch{if(turn===generation)$('daily-status').textContent=t('dailyUnavailable');}}
async function load() {
  const turn = ++generation;
  clear();
  $('daily-message').textContent = t('dailyLoading');
  try {
    const result = await request('disclosures', {...selected, version, cursor: pages[page], limit: 20});
    if (turn !== generation) return;
    currentPage = result;
    const coverage = result.meta.queryCoverage;
    const scheduledClosures = coverage?.noReportScheduledDates || [];
    const missingDates = [...new Set((coverage?.unobservedReports || []).map(entry => entry.summaryDate))];
    $('daily-unscheduled').textContent = scheduledClosures.length
      ? t('dailyUnscheduled', {dates: scheduledClosures.join(', ')}) : '';
    $('daily-gaps').textContent = missingDates.length
      ? t('dailyGaps', {dates: missingDates.join(', ')}) : '';
    const items = result.data.items;
    $('daily-list').replaceChildren(...items.map(item => button(
      `${item.summary_date} · ${item.stock_code} ${item.issuer_name} · ${item.discloser} · ${item.form}`,
      () => detail(item.id),
    )));
    $('daily-message').textContent = items.length ? t('dailyPage', {rows: items.length}) : t('dailyNoRows');
    $('daily-next').hidden = !result.meta.nextCursor;
    $('daily-previous').hidden = page === 0;
    $('daily-export').disabled = !items.length;
    $('daily-list-title').focus();
  } catch {
    if (turn === generation) $('daily-message').textContent = t('dailyFailed');
  }
}
async function detail(id){const turn=++generation;$('daily-detail-section').hidden=true;try{const p=await request('disclosures/'+encodeURIComponent(id),{version});if(turn!==generation)return;const r=p.data;$('daily-detail-section').hidden=false;$('daily-detail-title').textContent=r.discloser+' · '+r.serial;const box=$('daily-detail');box.replaceChildren();const dl=document.createElement('dl');for(const [key,v] of [['dailyIssuer',`${r.stock_code} ${r.issuer_name}`],['dailyForm',r.form],['dailySummaryDate',r.summary_date],['hkexEvent',r.event_date],['hkexFiled',r.filed_date],['dailyClass',r.share_class||r.associated_corporation],['webbReason',r.reason_as_disclosed],['dailyInvolved',r.shares_involved_as_disclosed],['dailyPrice',r.average_price_as_disclosed]])dl.append(text('dt',t(key)),text('dd',v));if(r.currency_as_disclosed)dl.append(text('dt',t('dailyCurrency')),text('dd',r.currency_as_disclosed));box.append(dl);for(const phase of ['before','after']){box.append(text('h4',t(phase==='before'?'webbBefore':'webbAfter')));const balance=r.debenture_balances_as_disclosed?.[phase];if(r.category===4&&typeof balance==='string')box.append(text('p',t('dailyDebentureBalance')+' · '+balance));for(const x of r.interests.filter(x=>x.phase===phase))box.append(text('p',`${t({long:'hkexLong',short:'hkexShort',lending_pool:'hkexLending'}[x.position]||'hkexUnknown')} · ${value(x.shares)} · ${value(x.percentage)}%`));}if(r.revision.remarks)box.append(text('p',r.revision.remarks));box.append(text('p',t('dailyScope')));const a=text('a',t('dailySource'));a.href=r.source_url;box.append(a);$('daily-detail-title').focus();}catch{if(turn===generation)$('daily-message').textContent=t('dailyFailed');}}
$('daily-search').addEventListener('submit',e=>{e.preventDefault();const start=$('daily-start').value,end=$('daily-end').value;if(Boolean(start)!==Boolean(end)){$('daily-message').textContent=t('dailyBothDates');return;}selected={stockCode:$('daily-stock').value.trim()||undefined,start:start||undefined,end:end||undefined};pages=[null];page=0;load();});
$('daily-refresh').addEventListener('click',status);
$('daily-next').addEventListener('click',()=>{if(!currentPage?.meta.nextCursor)return;pages=pages.slice(0,page+1);pages.push(currentPage.meta.nextCursor);page++;load();});
$('daily-previous').addEventListener('click',()=>{if(page){page--;load();}});
$('daily-export').addEventListener('click',async()=>{const p=currentPage,selection={...selected};if(!p?.data.items.length)return;try{const r=await fetch('/api/v1/hkex/latest/notice');if(!r.ok)throw Error('notice');const out=await pagePackage(p,{family:'daily-disclosures',...selection},await r.text()),url=URL.createObjectURL(out.blob),a=document.createElement('a');a.href=url;a.download=`hkex-${p.meta.version}-page.zip`;a.click();setTimeout(()=>URL.revokeObjectURL(url),5000);if(currentPage===p)$('daily-export-status').textContent=t('webbExported',{rows:p.data.items.length,sha:out.sha256});}catch{if(currentPage===p)$('daily-export-status').textContent=t('dailyFailed');}});
window.addEventListener('mhk:language',status);status();
