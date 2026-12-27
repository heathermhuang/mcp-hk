'use strict';
const $=id=>document.getElementById(id),zh=new URL(location.href).searchParams.get('lang')==='zh-Hant';
const text=zh?{title:'賽馬賽果',private:'賽馬資料',notice:'查閱實際賽果、退出記錄及參賽者身份。每個賽事日均列明覆蓋範圍及觀測時間。',meeting:'賽事日',race:'第',download:'下載此場賽果 · ZIP',scope:'僅涵蓋本次匯入賽事日的身份及賽果，並非完整馬匹或人物檔案。',headers:['名次／狀態','馬號','馬名','騎師','練馬師','檔位','時間（秒）','來源負磅（磅）','獨贏賠率'],back:'返回賽果'}:{title:'Racing results',private:'Racing data',notice:$('notice').textContent,meeting:'Race meeting',race:'Race',download:'Download this race · ZIP',scope:'Identity and appearances in this imported meeting only; this is not a complete participant profile.',headers:['Place / status','No.','Horse','Jockey','Trainer','Draw','Time (seconds)','Published weight (lb)','Final win odds'],back:'Back to race'};
document.documentElement.lang=zh?'zh-Hant':'en';$('title').textContent=text.title;$('notice').textContent=text.notice;$('meeting-label').textContent=text.meeting;$('download').textContent=text.download;$('back').textContent=text.back;$('language').textContent=zh?'English':'繁中';
if(zh){$('eyebrow').textContent='香港賽馬會 · 事實賽果';document.querySelector('.mhk-skip-link').textContent='跳至賽果';$('races').setAttribute('aria-label','賽事');document.querySelector('.table-scroll').setAttribute('aria-label','賽果');}
const bootProfileId=new URL(location.href).searchParams.get('profileId'),bootProfileVersion=new URL(location.href).searchParams.get('profileVersion');let profilesAvailable=false,profileExports=false;let version,selectedRace,requestSequence=0;const names=p=>zh?p.nameZhHant||p.name:p.name;
const venue=code=>({HV:zh?'跑馬地':'Happy Valley',ST:zh?'沙田':'Sha Tin'})[code]||code;
async function get(path){for(let attempt=0;attempt<3;attempt++){const r=await fetch(path);const body=await r.json();const code=body.error?.code;if(r.status===503&&code==='SERVICE_RECOVERING'&&attempt<2){const raw=r.headers.get('Retry-After'),seconds=raw===null?1:Number(raw);await new Promise(resolve=>setTimeout(resolve,Math.min(5,Math.max(0,Number.isFinite(seconds)?seconds:1))*1000));continue;}if(!r.ok)throw Error(code==='SERVICE_RECOVERING'?(zh?'服務正在恢復，請稍後重試此選項。':'The service is recovering. Please try this selection again shortly.'):code||'REQUEST_FAILED');return body;}}
function cell(parent,value){const td=document.createElement('td');td.textContent=value??'—';parent.append(td);return td;}
function entity(parent,p){const button=document.createElement('button');button.type='button';button.textContent=names(p);button.title=zh?'查看參賽者身份':'View participant identity';button.onclick=()=>participant(p.id);cell(parent,'').append(button);}
async function loadMeeting(){const seq=++requestSequence;version=$('meeting').value;$('detail').hidden=true;$('participant').hidden=true;$('message').textContent=zh?'載入賽事…':'Loading races…';try{const body=await get('/api/v1/racing/races?version='+encodeURIComponent(version));if(seq!==requestSequence)return;if(!body.data.items.length){$('races').replaceChildren();$('message').textContent=zh?'所選版本沒有可顯示的已接納賽果，請選擇其他賽事日或查看來源狀態。':'No accepted race results are available in this version. Choose another meeting or check source status.';return;}const c=body.coverage;$('coverage').textContent=zh?`${c.observedRaces}/${c.expectedRaces} 場賽果 · ${c.resultRows} 行賽果 · 排位名單尚未獨立核對 · 非完整馬季`:`${c.observedRaces}/${c.expectedRaces} result races · ${c.resultRows} result rows · declarations not independently reconciled · not a complete season`;$('races').replaceChildren();for(const race of body.data.items){const b=document.createElement('button');b.textContent=zh?`第 ${race.number} 場`:`Race ${race.number}`;b.type='button';b.dataset.race=race.id;b.onclick=()=>showRace(race.id);$('races').append(b);}const requested=new URL(location.href).searchParams.get('race');await showRace(body.data.items.find(r=>r.id===requested)?.id||body.data.items[0].id);}catch(e){if(seq===requestSequence)$('message').textContent=e.message;}}
async function showRace(id){const seq=++requestSequence;selectedRace=id;$('message').textContent=zh?'載入賽果…':'Loading results…';$('participant').hidden=true;try{const body=await get('/api/v1/racing/races/'+encodeURIComponent(id)+'/results?version='+encodeURIComponent(version));if(seq!==requestSequence)return;const race=body.data;$('race-title').textContent=`${zh?'第 '+race.number+' 場':'Race '+race.number} · ${zh?race.nameZhHant:race.name}`;$('race-info').textContent=`${race.distanceM}m · ${zh?race.goingZhHant:race.goingRaw} · ${zh?race.courseZhHant:race.courseRaw}`;$('head').replaceChildren();const h=document.createElement('tr');for(const label of text.headers){const th=document.createElement('th');th.scope='col';th.textContent=label;h.append(th);}$('head').append(h);$('rows').replaceChildren();for(const r of race.results){const tr=document.createElement('tr');cell(tr,r.status==='finished'?r.placingRaw:((zh?{not_reported:'來源未列',took_no_part:'未出賽',race_void:'賽事無效',withdrawn:'退出',unseated:'墮馬',did_not_finish:'未完成',disqualified:'取消資格',pulled_up:'拉停',fell:'跌倒'}:{not_reported:'Not reported',took_no_part:'Took no part',race_void:'Void race',withdrawn:'Withdrawn',unseated:'Unseated',did_not_finish:'Did not finish',disqualified:'Disqualified',pulled_up:'Pulled up',fell:'Fell'})[r.status]||r.status)+(r.placingRaw?' ('+r.placingRaw+')':''));cell(tr,r.horseNumber);entity(tr,r.horse);if(r.jockey===null&&r.placingRaw==='WV'){cell(tr,zh?'未列騎師':'No jockey listed');}else{entity(tr,r.jockey);}entity(tr,r.trainer);cell(tr,r.draw);cell(tr,r.timeSeconds);cell(tr,r.weightLb);cell(tr,r.winOddsFinal);$('rows').append(tr);}$('caption').textContent=zh?`賽果：${race.results.length} 行`:`Published results: ${race.results.length} rows`;$('download').href='/api/v1/racing/exports?version='+encodeURIComponent(version)+'&raceId='+encodeURIComponent(id);$('provenance').textContent=(zh?'觀測時間：':'Observed: ')+race.provenance[0].observed+' · '+(zh?'版本：':'Version: ')+version;renderDividends(race);
const withdrawals=race.results.filter(row=>['withdrawn','scratched','non_runner'].includes(row.status)).length;
$('race-info').append(document.createTextNode(zh?` · 已收錄 ${race.results.length} 行，其中 ${withdrawals} 行標記退出`:` · ${race.results.length} captured rows, ${withdrawals} marked withdrawn`));$('detail').hidden=false;$('message').textContent='';for(const b of $('races').children)b.setAttribute('aria-current',String(b.dataset.race===id));const u=new URL(location.href);u.searchParams.set('race',id);u.searchParams.set('version',version);history.replaceState(null,'',u);}catch(e){if(seq===requestSequence){$('detail').hidden=true;$('message').textContent=e.message;}}}
async function participant(id){const seq=++requestSequence;$('message').textContent=zh?'載入參賽者…':'Loading participant…';try{const body=await get('/api/v1/racing/participants/'+encodeURIComponent(id)+'?version='+encodeURIComponent(version));if(seq!==requestSequence)return;$('message').textContent='';$('detail').hidden=true;$('participant').hidden=false;$('participant-title').textContent=names(body.data.identity);$('participant-scope').textContent=text.scope;$('appearances').replaceChildren();for(const a of body.data.appearances){const b=document.createElement('button');b.textContent=`${text.race} ${a.raceNumber} · ${names(a.horse)} · ${a.placing??a.status}`;b.onclick=()=>showRace(a.raceId);$('appearances').append(b);}$('participant-title').tabIndex=-1;$('participant-title').focus();await profileObservation(id,seq);}catch(e){if(seq===requestSequence)$('message').textContent=e.message;}}
$('meeting').onchange=loadMeeting;$('back').onclick=()=>showRace(selectedRace);
(async()=>{try{const body=await get('/api/v1/racing/status');
for(const gap of body.data.isolatedTimeouts || []){
  $('notice').append(' ',zh
    ? gap.day+' '+venue(gap.venue)+' 的賽果因連線逾時而暫未核實。'
    : 'Results for '+venue(gap.venue)+' on '+gap.day+' remain unverified after a connection timeout.');
}
for(const gap of body.data.isolatedLayouts || []){
  $('notice').append(' ',zh
    ? gap.day+' '+venue(gap.venue)+' 第'+gap.race+'場的賽果格式未能識別，當日賽果暫未核實。'
    : 'Results for '+venue(gap.venue)+' on '+gap.day+' remain unverified because the format of race '+gap.race+' was not recognized.');
}
profilesAvailable=Boolean(body.data.profileObservations?.available&&body.data.profileObservations?.modes?.browser);profileExports=Boolean(body.data.profileObservations?.modes?.export);for(const m of body.data.meetings){const o=document.createElement('option');o.value=m.version;o.textContent=`${m.meeting.date} · ${venue(m.meeting.venue)}`;if(new URL(location.href).searchParams.get('race')?.startsWith(m.meeting.id+':'))o.selected=true;$('meeting').append(o);}const pinned=new URL(location.href).searchParams.get('version');if(pinned){if(![...$('meeting').options].some(o=>o.value===pinned)){const selected=await get('/api/v1/racing/races?version='+encodeURIComponent(pinned));const o=document.createElement('option');o.value=pinned;o.textContent=selected.data.meeting.date+' · '+selected.data.meeting.venue;$('meeting').append(o);}$('meeting').value=pinned;}if(!$('meeting').options.length){$('message').textContent=zh?'目前沒有可用的已接納賽事日。請查看來源狀態；缺少觀察不代表沒有賽事。':'No accepted meetings are currently available. Check source status; missing observations do not establish that no racing took place.';return;}await loadMeeting();if(bootProfileId)await participant(bootProfileId);}catch(e){$('message').textContent=e.message;}})();

$('meeting-search').onsubmit=async event=>{event.preventDefault();const seq=++requestSequence;$('detail').hidden=true;$('participant').hidden=true;try{const body=await get('/api/v1/racing/races?'+new URLSearchParams({day:$('racing-day').value,venue:$('racing-venue').value}));if(seq!==requestSequence)return;let option=[...$('meeting').options].find(o=>o.value===body.meta.version);if(!option){option=document.createElement('option');option.value=body.meta.version;option.textContent=body.data.meeting.date+' · '+venue(body.data.meeting.venue);$('meeting').append(option);}$('meeting').value=body.meta.version;await loadMeeting();}catch(e){if(seq===requestSequence)$('message').textContent=zh?'所選日期及馬場尚未有已驗證資料。請查看覆蓋範圍。':'No accepted data for that date and venue. Check the stated coverage.';}};

async function profileObservation(id,seq){
 $('observed-profile').hidden=true;
 if(!profilesAvailable)return;
 const match=/^hkjc:(horse|jockey|trainer):([A-Z0-9_]+)$/.exec(id);
 if(!match)return;
 const path='/api/v1/racing/profiles/'+encodeURIComponent(match[1])+'/'+encodeURIComponent(match[2]);
 const pinned=id===bootProfileId?bootProfileVersion:null;
 $('profile-fields').replaceChildren();$('profile-history').replaceChildren();$('profile-next').hidden=true;$('profile-download').hidden=true;
 $('profile-heading').textContent=zh?'有日期的檔案觀測':'Dated profile observation';
 $('profile-caption').textContent=zh?'來源所列專業資料':'Professional profile facts';
 $('profile-field-label').textContent=zh?'欄位':'Field';$('profile-value-label').textContent=zh?'來源值':'Source value';
 $('profile-state').textContent=zh?'載入檔案觀測…':'Loading profile observation…';$('profile-dates').textContent='';$('profile-history-scope').textContent='';$('observed-profile').hidden=false;
 try{
  const body=await get(path+(pinned?'?version='+encodeURIComponent(pinned):''));if(seq!==requestSequence)return;
  const selected=body.meta.version,profile=body.data;
  for(const values of Object.values(profile.attributes)){
   const field=zh?values.zhHant||values.en:values.en||values.zhHant;
   if(!field)continue;const tr=document.createElement('tr');cell(tr,field.sourceLabel);cell(tr,field.raw);$('profile-fields').append(tr);
  }
  const cutoff=profile.statisticsCutoff.value||(zh?'來源未列明':'not supplied');
  $('profile-dates').textContent=(zh?'統計截止：':'Statistics cutoff: ')+cutoff+' · '+(zh?'觀測：':'Observed: ')+(zh?profile.observations.zhHant:profile.observations.en)+' · '+(zh?'生效日期未提供；現值不套用至過往賽事。':'Effective date not supplied; current values are not applied to past races.');
  for(const capture of profile.provenance){const link=document.createElement('a');link.href=capture.url;link.textContent=capture.url.includes('/zh-hk/')?'來源（繁中）':'Source (English)';link.rel='noopener';$('profile-dates').append(document.createTextNode(' · '),link);}
  const u=new URL(location.href);u.searchParams.set('profileId',id);u.searchParams.set('profileVersion',selected);history.replaceState(null,'',u);
  await profileHistory(path,selected,null,seq);
 }catch(e){if(seq===requestSequence)$('profile-state').textContent=zh?'此參賽者尚未有可用的已驗證檔案觀測。賽事身份及出賽記錄仍可查閱。':'No accepted profile observation is available for this participant. Meeting identity and appearances remain available.';}
}

async function profileHistory(path,selected,cursor,seq){
 const params=new URLSearchParams({version:selected,language:zh?'zhHant':'en',limit:'20'});if(cursor)params.set('cursor',cursor);
 try{
  const body=await get(path+'/history?'+params);if(seq!==requestSequence)return;
  $('profile-history').replaceChildren();
  for(const row of body.data.items){const p=document.createElement('p');p.textContent=row.race?`${row.race.date} · ${row.race.venue} · ${text.race} ${row.race.raceNumber}`:(zh?'來源年度場次：':'Source annual index: ')+row.sourceAnnualIndex;const details=document.createElement('p');details.textContent=Object.entries(row.fields).map(([key,value])=>key+': '+value).join(' · ');$('profile-history').append(p,details);}
  $('profile-history-scope').textContent=zh?`來源所顯示的往績，本頁 ${body.meta.returnedCount} 行；並非完整生涯記錄。`:`Source-displayed form history: ${body.meta.returnedCount} rows on this page; not complete career history.`;
  $('profile-state').textContent=(zh?'檔案版本：':'Profile version: ')+selected;
  $('profile-next').textContent=zh?'下一頁往績':'Next history page';$('profile-next').hidden=!body.meta.nextCursor;$('profile-next').onclick=()=>profileHistory(path,selected,body.meta.nextCursor,++requestSequence);
  $('profile-download').textContent=zh?'下載此檔案及本頁往績 · ZIP':'Download this profile and history page · ZIP';$('profile-download').href=path+'/export?'+params;$('profile-download').hidden=!profileExports;
 }catch(e){if(seq===requestSequence)$('profile-state').textContent=zh?'往績頁暫未能載入，現有資料仍保留。':'The history page could not be loaded. Existing data is retained.';}
}

function renderDividends(race){
 const value=race.dividends;$('dividend-title').textContent=zh?'來源所報最終派彩':'Reported final dividends';$('dividend-rows').replaceChildren();$('dividend-head').replaceChildren();$('dividend-table').hidden=true;
 if(!value||value.state!=='observed'){$('dividend-scope').textContent=zh?'此已接納版本未有已核對的派彩表。這不代表沒有派彩。':'No reconciled dividend table was captured in this accepted version. This does not establish that no dividend existed.';return;}
 $('dividend-scope').textContent=zh?'來源所報港元金額；所擷取表格未列明投注單位，並非按注額標準化的回報。':'Source-quoted HKD amounts. The captured table does not state its stake basis; these are not stake-normalized returns.';
 if(value.deferredNonmonetaryRows)$('dividend-scope').textContent+=zh?` 另有 ${value.deferredNonmonetaryRows} 行只提供詳情連結，未有擷取金額。`:` Another ${value.deferredNonmonetaryRows} rows link to details; no amount was captured for those rows.`;
 const header=document.createElement('tr');for(const name of (zh?['彩池','勝出組合','所報金額（港元）']:['Pool','Winning combination','Quoted amount (HKD)'])){const cell=document.createElement('th');cell.scope='col';cell.textContent=name;header.append(cell);}$('dividend-head').append(header);
 for(const quote of value.quotes){const source=quote.sources[zh?'zhHant':'en'],row=document.createElement('tr');for(const value of [source.pool,source.combination,source.amount]){const cell=document.createElement('td');cell.textContent=value;row.append(cell);}$('dividend-rows').append(row);}
 $('dividend-caption').textContent=zh?`來源所報派彩：${value.quotes.length} 行`:`Quoted dividends: ${value.quotes.length} rows`;$('dividend-table').hidden=false;
}
