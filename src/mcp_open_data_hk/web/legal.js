/* Checked-in policies; source terms and original dataset rights still apply. */
(() => {
  const policies = {
    en: {
      terms: [
        ['Using mcp.hk','These terms apply to the mcp.hk website, HTTP API and MCP service. By using the service, you agree to these terms. If you do not agree, stop using it. The service is currently free, public and read-only; access does not give you an exclusive right to it.'],
        ['Sources and permitted reuse','mcp.hk is an independent project, not a Hong Kong government or transport-operator service. Each response identifies its sources where available. Source providers retain their rights; their licences, attribution requirements and terms govern reuse of their data. The open-source software licence does not relicense third-party data. Check the linked source terms before redistribution or commercial use.'],
        ['Coverage and accuracy','A catalogue listing does not mean its records are accessible. Coverage, freshness, historical reference periods, provider remarks and limitations must be read with each result. Real-time arrivals are predictions, may be delayed or unavailable, and do not guarantee a departure. Schedules are not live predictions. Historical plate auction results are not current valuations or evidence of ownership or availability. Property advertisements and observed asking-price changes are not completed transactions or verified availability. Verify important decisions with the original provider.'],
        ['Fair use and rate limits','Do not bypass safeguards, overload the service, exploit vulnerabilities, scrape private information or use the service unlawfully. Send one JSON-RPC operation per MCP request. The public service currently permits 60 backend requests per network IP per UTC minute, with shared budgets of 50,000 admitted requests and 10,000 address requests per UTC day, and a 64 KiB request-body cap. Limits may change; GET /api/v1/limits is the current machine-readable policy. A 429 response includes Retry-After. Shared networks share an IP allowance. Use caching and bounded pagination; contact the project before sustained bulk use.'],
        ['Availability and responsibility','The service is provided as available, without a service-level commitment. We may restrict abusive use, change features or suspend access for maintenance, safety or provider restrictions. To the extent permitted by law, we do not warrant continuous availability, completeness, accuracy or fitness for a particular purpose, and are not liable for loss arising from reliance on the service. Nothing here excludes rights or liabilities that cannot lawfully be excluded.'],
        ['Privacy and changes','The privacy policy explains necessary service measurement, query processing and automatic Google Analytics. Material changes will be reflected in the effective date on this page. These terms are governed by Hong Kong law, subject to mandatory rights that apply to you. General questions can be directed to the project maintainers through the source repository; do not post personal information in public issues.'],
      ],
      privacy: [
        ['Scope','This policy explains how the mcp.hk project processes information when you use its website, HTTP API and MCP service. No account is required. We do not ask for your name or email to query public data.'],
        ['Queries and source providers','We process your request and source parameters to return the data you ask for. Address searches are sent to the government address service; resource parameters are sent to the indicated provider when a source read is needed; plate queries are sent to Plate.hk; property searches and selected building IDs are sent to SeeHouse. Providers may process these requests under their own policies. Do not submit secrets, sensitive personal information or confidential prompts. An AI client connecting to MCP also processes your conversation under its own policies; mcp.hk receives the tool calls it sends, not necessarily the whole conversation.'],
        ['Necessary usage and security measurement','Our durable counters group backend requests by UTC day, protocol, operation, public dataset/resource identifier, HTTP status and outcome. They count requests, request-body bytes, streamed response-body bytes, returned items when inspectable, and request duration. They support reliability, source-demand planning, cost control and abuse prevention. These are request and volume metrics, not unique people, billing records or a history of what a person asked. We do not store query text, raw arguments, response records, user-agent strings or IP addresses in these counters.'],
        ['Private MCP usage attribution','We count signed operator tests, managed agent calls, other tool calls and building lookups in private operational reports. We keep the known client family you report or that we infer from your client software, together with aggregate call outcomes. An optional random installation ID from your client is stored only as a keyed hash with recent active days. For external reporting we retain daily counts by keyed hash and evidence type to measure repeat use and exclude internal activity. Private attribution is retained for 30 UTC days and keeps no raw IP, user-agent string, prompts or query arguments. DNT, GPC and explicit opt-out suppress client family and installation measurement.'],
        ['Network identity and retention','Cloudflare processes network IP addresses, request URLs and security metadata to deliver and protect the service under its own terms and policies. Our limiter derives a daily HMAC identifier from the network IP and keeps quota buckets covering up to three minutes; expired entries are pruned on the next backend request or hourly scheduled maintenance. It does not store the raw IP in those buckets. Usage aggregates are retained for 90 UTC days and daily budget counters for up to three days. Cleanup runs on activity and scheduled maintenance. Operational counters cannot be switched off because they are needed to run and protect the public service.'],
        ['Service caches and backups','Query processing and source caching are separate from usage counters. Address cache keys are hashed; cached public address results are reusable for up to 24 hours. Resource caches contain source records, schemas and resolved source URLs, which may include the source parameters supplied for that resource; they are bounded and evicted by cache policy. Accepted public-data snapshots and source-check receipts may be kept for operation and recovery. Recovery backups are retained for 30 days. We do not create an account-linked query history.'],
        ['Optional agent accounts','Anonymous public-data access stays available. Optional hosted agent accounts store opaque owner/registration IDs, recovery-key and claim-secret hashes, OAuth client redirect addresses, revocation state and service signing keys in separate Cloudflare Durable Object storage. No email or name is requested, and these accounts do not create a query history. A necessary Secure, HttpOnly, SameSite=Strict session cookie lasts one hour. Owner accounts last 90 days; unclaimed registrations and identity assertions up to one day; claimed registrations up to 30 days within the owner lifetime; access tokens up to 15 minutes; claim attempts 10 minutes; authorization codes one minute; dynamic OAuth clients 30 days; credential-free security audit events 7 days. Auth limiter keys use daily IP HMACs. Expired records are removed on activity and hourly while state remains. Cloudflare storage recovery may retain deleted versions for up to 30 days. Auth state is separate from public-data recovery archives. You can revoke agent access on the account page and sign out to remove the session cookie.'],
        ['hk.app footer badge',"Our website footer loads a linked badge image from hk.app. Its service counts aggregate image loads and bot categories; a load is not a verified view or person. The image sets no cookies and needs no analytics script. Unique-client estimates require a fresh visitor consent choice on hk.app. GPC, DNT and available explicit declines are respected. See the hk.app badge privacy notice for retention and choices. https://hk.app/privacy#badge-analytics"],
        ['Automatic Google Analytics','When configured, Google Analytics starts automatically on public pages on https://mcp.hk. Turn it off in Analytics settings without affecting API access. On the connection page we count successful settings copies, test prompt copies and reference views without their contents. We send page paths with search strings and fragments removed, a generic page title and no referrer, query text, location coordinates, plate searches, API arguments or returned records. Advertising features are disabled. Google may receive network and browser information and store Analytics cookies; Google may process data outside Hong Kong under its privacy policy and the Analytics property settings. The GA4 property currently retains event data for 2 months and user data for 14 months, with user retention reset on new activity; aggregate reports can be retained longer. Google Analytics measures browser visits, not MCP/API usage.'],
        ['Your choices','Open Analytics settings on this page or in the footer to allow or reject website analytics. Global Privacy Control and Do Not Track keep Google Analytics off. An explicit rejection stays in this browser until you change it. An explicit Allow preference expires after 180 days, after which the automatic setting applies. Analytics cookies have a configured 180-day lifetime and are removed from this browser when you reject analytics. Your language preference and analytics setting are stored in this browser. Google Analytics stays off on localhost and preview hosts.'],
        ['Access, correction and contact','For general privacy questions, contact the mcp.hk maintainers through the source repository linked below. Do not put personal information into a public issue; request a private contact route before sharing any personal details. We will consider access, correction and deletion requests concerning personal information we hold, subject to applicable law and the limited information retained. Anonymous aggregate counters cannot normally be tied back to an individual request.'],
      ],
    },
    zh: {
      terms: [
        ['使用 mcp.hk','本條款適用於 mcp.hk 網站、HTTP API 及 MCP 服務。使用服務即表示你同意本條款；如不同意，請停止使用。目前服務免費、公開並只供讀取，不提供專有使用權。'],
        ['來源及數據重用','mcp.hk 是獨立項目，並非香港政府或交通營辦商的官方服務。回應會在可行情況下列明數據來源。原始提供者保留其權利，重用數據須遵守各來源的授權、署名要求及條款。軟件的開源授權不會改變第三方數據的授權。重新發布或商業使用前，請先查看原始來源條款。'],
        ['涵蓋範圍及準確性','目錄中有數據集，不代表其紀錄能在此讀取。請一併留意涵蓋範圍、更新時間、統計參考時期、來源備註及限制。即時到站資訊屬預測，可能延誤或暫時無法取得，亦不保證實際開出時間。時間表並非即時預測。車牌歷史拍賣紀錄不代表現時估值、擁有權或可售狀態。重要決定應向原始提供者核實。'],
        ['合理使用及流量限制','不得繞過防護、令服務超出負荷、利用漏洞、擷取私人資料或作違法用途。每個 MCP 請求只可包含一項 JSON-RPC 操作。目前每個網絡 IP 每個 UTC 分鐘最多可發出 60 個後端請求；全體使用者共用每日 50,000 個獲准請求及 10,000 個地址請求的預算，每個請求主體上限為 64 KiB。限制可作調整，現行設定以 GET /api/v1/limits 為準。429 回應附有 Retry-After。共用網絡亦共用 IP 額度。請使用快取及有界分頁；持續大量使用前，請先聯絡項目維護者。'],
        ['供應情況及責任','服務按現況及可供使用情況提供，沒有服務水平承諾。我們可因維護、安全、來源限制或濫用而調整功能、限制或暫停服務。在法律允許範圍內，我們不保證服務持續可用、完整、準確或適合特定用途，亦不對依賴服務所引致的損失負責。本條款不排除法律規定不得排除的權利或責任。'],
        ['私隱及條款更新','私隱政策說明必要服務統計、查詢處理及自動 Google Analytics。重大更新會反映於本頁生效日期。本條款受香港法律管轄，並以適用於你的強制性權利為限。一般問題可透過原始碼儲存庫聯絡項目維護者，請勿在公開議題張貼個人資料。'],
      ],
      privacy: [
        ['政策範圍','本政策說明 mcp.hk 項目如何處理網站、HTTP API 及 MCP 服務的使用資料。查詢公開數據毋須註冊帳戶，亦毋須提供姓名或電郵。'],
        ['查詢及來源提供者','我們處理請求及來源參數，以回傳你所需的數據。地址查詢會傳送至政府地址服務；需要讀取來源時，資源參數會傳送至指定提供者；車牌查詢會傳送至 Plate.hk；物業搜尋及所選大廈的識別碼會傳送至 SeeHouse 睇樓。提供者可按其自身政策處理請求。請勿提交密鑰、敏感個人資料或機密提示詞。連接 MCP 的 AI 客戶端亦按其自身政策處理對話；mcp.hk 接收客戶端發出的工具呼叫，不一定接收完整對話。'],
        ['必要的用量及安全統計','耐久計數器按 UTC 日期、協定、操作、公開數據集或資源識別碼、HTTP 狀態及結果彙總後端請求，記錄請求數、請求主體位元組、串流回應位元組、可讀取時的回傳項目數及處理時間，用於可靠性、來源需求規劃、成本控制及防止濫用。這些數字代表請求及數據量，不代表獨立人數、帳單或個人查詢歷史。計數器不儲存搜尋文字、原始參數、回應紀錄、瀏覽器識別字串或 IP 地址。'],
        ['私人 MCP 用量歸因','我們在私人營運報告統計已簽署的營運測試、內部代理呼叫、其他工具呼叫及大廈查詢。報告保留你提供或由客戶端軟件推斷出的已知客戶端類別，以及匯總呼叫結果。客戶端可選擇提供隨機安裝識別碼。我們儲存其加密雜湊值及最近使用日期。外部使用統計按雜湊值和聲明或確認類別保留每日次數，以統計重複使用並排除內部活動。私人歸因資料保留 30 個 UTC 日，不保留原始 IP、客戶端識別字串、提示詞或查詢參數。我們在收到 DNT、GPC 或明確拒絕訊號時停止記錄客戶端類別及安裝資料。'],
        ['網絡識別及保留期限','Cloudflare 按其條款及政策處理網絡 IP、請求網址及安全資料，以提供及保護服務。我們的限制器以網絡 IP 產生每日更換的 HMAC 識別碼，額度計數涵蓋最多三分鐘；過期紀錄於下一次後端請求或每小時排程維護時移除，不在該計數器儲存原始 IP。用量彙總保留 90 個 UTC 日，每日預算計數保留最多三日，並於使用或排程維護時清理。必要計數用於維持及保護公開服務，不能關閉。'],
        ['服務快取及備份','查詢處理及來源快取與用量計數分開。地址快取的鍵值經雜湊處理，公開地址結果可重用最多 24 小時。資源快取包含來源紀錄、結構及實際來源網址；網址可能包含該資源所提交的來源參數。快取有容量及移除政策。服務可保留已接受的公開數據快照及來源檢查紀錄，以供營運及復原。復原備份保留 30 日。我們不建立與帳戶連結的查詢歷史。'],
        ['可選的代理帳戶','公開數據仍可匿名使用。可選的託管代理帳戶會在獨立的 Cloudflare Durable Object 儲存匿名帳戶及登記識別碼、復原金鑰及認領憑證的雜湊值、OAuth 回傳網址、撤銷狀態及服務簽署金鑰。毋須姓名或電郵，亦不建立帳戶查詢歷史。必要的登入 Cookie 設有 Secure、HttpOnly 及 SameSite=Strict，保留一小時。帳戶保留 90 日；未認領登記及身份斷言最多一日；已認領登記在帳戶有效期內最多 30 日；存取權杖最多 15 分鐘；認領程序 10 分鐘；授權碼一分鐘；OAuth 用戶端 30 日；不含憑證的安全事件 7 日。限制器使用每日更換的 IP HMAC。過期紀錄於使用時及仍有狀態時每小時清理；Cloudflare 復原機制可保留已刪除版本最多 30 日。身份驗證狀態不會放入公開數據備份。你可在帳戶頁撤銷代理權限，登出會移除登入 Cookie。'],
        ['港產app 頁尾徽章',"網站頁尾會由 hk.app 載入徽章圖片連結。服務會匯總圖片載入同機械人類別；載入唔等於有人見到，亦唔代表一個真人。圖片唔會設定 Cookie，亦唔需要分析程式。獨立訪客估算需要訪客喺 港產app 重新明確同意。服務會尊重 GPC、DNT 同收到嘅明確拒絕選擇。保留期同選擇詳情請睇 港產app 徽章私隱說明。 https://hk.app/privacy#badge-analytics"],
        ['自動 Google Analytics','完成設定後，Google Analytics 會喺 https://mcp.hk 嘅公開頁面自動啟用。你可以喺「分析數據設定」關閉，唔會影響 API 使用。連線頁會統計成功複製設定、複製測試提示詞及查看參考結果的次數，不會傳送其內容。我們傳送移除了查詢字串及片段的網頁路徑、通用標題及空白來源網址，不傳送搜尋字詞、座標、車牌查詢、API 參數或回應紀錄，並停用廣告功能。Google 可接收網絡及瀏覽器資料並儲存分析 Cookie，亦可按其私隱政策及分析資源設定在香港以外處理資料。目前 GA4 資源的事件資料保留 2 個月，使用者資料保留 14 個月，並會於新活動時重設使用者保留期限；彙總報告可保留更久。Google Analytics 用於網站瀏覽統計，不用於 MCP 或 API 用量統計。'],
        ['你的選擇','可喺本頁或頁尾開啟「分析數據設定」，允許或拒絕網站分析。收到 Global Privacy Control 或 Do Not Track 訊號時，Google Analytics 會保持關閉。拒絕嘅設定會喺此瀏覽器保留，直到你更改。明確允許嘅設定於 180 日後失效，之後會採用自動設定。分析 Cookie 設定為保留 180 日，拒絕分析時會從此瀏覽器移除。語言偏好及分析設定儲存於此瀏覽器。localhost 及預覽網址不會啟用 Google Analytics。'],
        ['查閱、更正及聯絡','一般私隱問題可透過下方原始碼儲存庫聯絡 mcp.hk 維護者。請勿在公開議題提供個人資料，應先要求私人聯絡途徑。我們會按適用法律及實際保留的有限資料，考慮查閱、更正及刪除所持個人資料的要求。匿名彙總計數通常無法追溯至個別請求。'],
      ],
    },
  };
  function render() {
    const kind=location.pathname === '/terms' ? 'terms' : 'privacy', lang=MhkI18n.lang;
    const root=document.getElementById('mhk-legal'), title=document.createElement('h1'); title.textContent=MhkI18n.t(kind+'Title'); root.replaceChildren(title);
    document.title=title.textContent+' · mcp.hk';
    const effective=document.createElement('p');effective.className='mhk-note';
    effective.textContent=lang==='en'?'Effective 5 November 2026':'2026 年 11 月 5 日生效';
    root.append(effective);
    const summary=document.createElement('p');
    summary.textContent=kind==='privacy'
      ? (lang==='en'?'Public reads require no account. Website analytics starts automatically when configured. You can turn it off in Analytics settings.':'公開讀取毋須帳戶。完成設定後，網站分析會自動啟用。你可以喺「分析數據設定」關閉。')
      : (lang==='en'?'Public reads require no account. Source rights and service limits apply.':'公開讀取毋須帳戶，仍須遵守來源權利及流量限制。');
    root.append(summary);
    const toc=document.createElement('nav');toc.setAttribute('aria-label',lang==='en'?'On this page':'本頁目錄');policies[lang][kind].forEach(([heading],i)=>{const a=document.createElement('a');a.href='#policy-'+i;a.textContent=heading;toc.append(a,document.createTextNode(' · '));});root.append(toc);
    if(kind==='privacy'){
      const table=document.createElement('table');
      const [headers,...rows]=lang==='en'?[
        ['Request or choice','Recipient / use','Retention or control'],
        ['Address, resource, plate and property requests','Indicated source provider. AI clients apply their own policies.','See service caches and backups below.'],
        ['Necessary service counters','mcp.hk measures reliability and protects the service.','90 UTC days. No raw search terms or returned records.'],
        ['Private MCP usage attribution','mcp.hk measures client families and repeat installation activity in private reports.','30 UTC days. DNT, GPC and explicit opt-outs suppress client and installation measurement.'],
        ['Automatic website analytics','Google Analytics starts on configured production pages.','Reject in Analytics settings. DNT and GPC keep it off. See Google retention below.'],
        ['Language and website analytics settings','Stored in this browser.','Rejection stays until changed. An explicit Allow preference expires after 180 days.'],
      ]:[
        ['請求或選擇','接收者／用途','保留期或控制'],
        ['地址、資源、車牌及物業請求','指定來源提供者。AI 客戶端另有政策。','請參閱下文嘅服務快取及備份。'],
        ['必要服務計數','mcp.hk 統計服務可靠性及防止濫用。','保留 90 個 UTC 日，不儲存原始搜尋文字或回傳紀錄。'],
        ['私人 MCP 用量歸因','mcp.hk 喺私人營運報告統計客戶端類別及重複使用情況。','保留 30 個 UTC 日。DNT、GPC 或明確拒絕會停止記錄客戶端類別及安裝資料。'],
        ['自動網站分析','已設定嘅正式網站頁面會啟用 Google Analytics。','可喺「分析數據設定」拒絕。DNT 或 GPC 會保持分析關閉。Google 保留期見下文。'],
        ['語言及網站分析設定','儲存於此瀏覽器。','拒絕設定會保留到你更改為止。明確允許嘅設定於 180 日後失效。'],
      ];
      const head=table.createTHead().insertRow();
      for(const label of headers){const cell=document.createElement('th');cell.scope='col';cell.textContent=label;head.append(cell);}
      const body=table.createTBody();
      for(const values of rows){
        const row=body.insertRow(),label=document.createElement('th');
        label.scope='row';label.textContent=values[0];row.append(label);
        for(const value of values.slice(1))row.insertCell().textContent=value;
      }
      root.append(table);
    }
    let index=0;
    for(const [heading,text] of policies[lang][kind]) { const h=document.createElement('h2'),p=document.createElement('p');h.id='policy-'+index++;h.textContent=heading;p.textContent=text;root.append(h,p);
      if(kind==='terms'&&h.id==='policy-1'){
        const terms=document.createElement('a');terms.href='https://data.gov.hk/en/terms-and-conditions';terms.textContent='DATA.GOV.HK';root.append(terms);
      }
      if(kind==='terms'&&h.id==='policy-3'){
        const limits=document.createElement('a');limits.href='/api/v1/limits';limits.textContent=MhkI18n.t('requestLimits');root.append(limits);
      }
      if(kind==='privacy' && /^(Your choices|你的選擇)$/.test(heading)){const b=document.createElement('button');b.type='button';b.textContent=MhkI18n.t('analyticsSettings');b.dataset.analyticsSettings='';b.className='mhk-button mhk-secondary';root.append(b);} }
    const links=document.createElement('p');
    for(const [href,label] of [['/terms',MhkI18n.t('termsTitle')],['/privacy',MhkI18n.t('privacyTitle')],['https://data.gov.hk/en/terms-and-conditions','DATA.GOV.HK'],['https://policies.google.com/privacy','Google'],['https://www.cloudflare.com/privacypolicy/','Cloudflare'],['https://github.com/heathermhuang/mcp-hk/issues','mcp.hk GitHub']]) {const a=document.createElement('a');a.href=href;a.textContent=label;links.append(a,document.createTextNode(' · '));}
    root.append(links); MhkI18n.apply();
  }
  window.addEventListener('mhk:language',render);render();
})();
