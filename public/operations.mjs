// Render only the server's redacted, fixed-shape observation contract.
// All notes remain in the pre-existing authenticated workspace; never touch note bodies here.
const doc = document;
const byId = id => doc.getElementById(id);
const $ = (tag, cls, value) => {
  const el = doc.createElement(tag);
  if (cls) el.className = cls;
  if (value !== undefined) el.textContent = String(value);
  return el;
};
const cases = [
  [1,'normal','공개 가상 자료 조회','GET /data.json','당시 공개 샘플을 정상 조회',null],
  [1,'forbidden','실제 학생 자료 접근','GET 실제 개인 메모','원본 민감정보를 공개하지 않음',null],
  [2,'normal','정적 자료 비노출','GET /data.json','현행 배포에서 빈 공개 자료 확인','static_redaction'],
  [2,'forbidden','이전 공개 API 재검증','GET /api/notes','과거 단계의 공개 약점 여부는 해당 배포에서 확인 필요',null],
  [3,'normal','로그인 후 메모 조회','GET /api/notes','유효한 세션과 본인 소유권 확인',null],
  [3,'forbidden','무로그인 메모 조회','GET /api/notes','401 UNAUTHORIZED','anonymous_notes'],
  [4,'normal','소유자 메모 변경','PUT /api/notes/:id','본인 소유 메모만 허용',null],
  [4,'forbidden','타인 메모 변경','PUT /api/notes/:id','타인 소유 메모 변경 거부',null],
  [5,'normal','인증된 자료 API 읽기','GET /api/notes','HTTP 200 및 memo 영역','authenticated_notes'],
  [5,'forbidden','원본 Data API 우회','GET /rest/v1/learning_notes','직접 테이블 접근 거부',null],
  [6,'normal','등록된 기기 읽기','GET /notes/:id','등록 사실을 엔진이 확인하면 allow',null],
  [6,'forbidden','미등록 기기 읽기','GET /notes/:id','device_not_registered / deny',null],
  [7,'normal','추가 인증 완료','GET /notes/:id','신뢰된 추가 인증 성공 시 allow',null],
  [7,'forbidden','위험 신호 확인 요구','GET /notes/:id','검증 안 된 추가 인증은 step_up',null],
  [8,'normal','소유 자원 접근','GET /api/notes/:id','서버에서 소유권 재검사 후 허용',null],
  [8,'forbidden','강사 공지 수정 시도','PUT /api/announcements/:id','학생의 공지 수정 차단',null],
  [9,'normal','임계값 이하 탐지','엔진 검증 GET 사건','10분 120건 이하는 observe',null],
  [9,'forbidden','과도한 조회','엔진 검증 GET 사건','10분 120건 초과 회수 제안, 실제 집행은 별도',null],
  [10,'normal','검증 백업 복구','POST /api/restore/notes/:id','실복구·읽기 재확인 필요',null],
  [10,'forbidden','무인증 복구 시도','GET /api/restore/notes/:id','인증 거부 또는 준비 전 보류','anonymous_restore'],
  [11,'normal','11단계 정상 요청','공식 계약 확인 필요','Git 저장소에서 11단계 계약을 확인하지 못함',null],
  [11,'forbidden','11단계 금지 요청','공식 계약 확인 필요','기대 판정 미확인 — 검증 불가',null],
].map(([stage,mode,title,request,expected,probeId],i)=>({
  id:'S'+String(stage).padStart(2,'0')+'-'+mode+'-'+String(i).padStart(2,'0'),
  stage,mode,title,request,expected,probeId,
}));
const fmtTime = value => {
  if (!value) return '미기록';
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toLocaleString('ko-KR',{timeZone:'Asia/Seoul',hour12:false}) : '미기록';
};
const modeLabel = mode => mode === 'normal' ? '정상' : '금지';
const outcomeLabel = status => ({
  verified:'HTTP 일치',failed:'응답 불일치',inconclusive:'판정 보류',unrun:'미실행'
})[status] || '미실행';
const outcomes = ['verified','failed','inconclusive','unrun'];
const isText = value => typeof value === 'string';
const nullableText = pattern => value => value === null || (isText(value) && pattern.test(value));

// The download preserves the whole accepted snapshot. Validate every present
// field against the v1 producer, including its explicit limits on live evidence.
function publicFields(fields) {
  return object => object !== null && typeof object === 'object' && !Array.isArray(object)
    && Object.entries(object).every(([key,value]) => {
      if (!Object.hasOwn(fields,key)) return false;
      const rule = fields[key];
      return typeof rule === 'function' ? rule(value) : value === rule;
    });
}

const publicSnapshot = publicFields({
  schema:'aleph.operations.snapshot.v1',
  target:nullableText(/^https:\/\/[a-z0-9.-]+$/iu), deployCommit:nullableText(/^[a-f0-9]{40}$/iu),
  policy:publicFields({source:'student_decider_code', rules:value=>Array.isArray(value) && value.every(isText),
    liveEngineDecisions:null, verifiedByEngine:false}),
  detection:publicFields({source:'student_detector_code', rule:'burst_read', condition:isText, eventCount:null, liveEventObserved:false}),
  revocation:publicFields({source:'ALEPH_SDP_engine_not_connected_to_snapshot', executed:null, effectiveAt:null}),
  recovery:publicFields({verifiedBackupVersion:null, restoredVersion:null, readbackVerified:false, liveRestored:false}),
  verdict:publicFields({stagesVerified:0, stagesRequired:12, attackTypesVerified:0, attackTypesRequired:41,
    officialJudgeEvidence:false, complete:false}),
  summary:publicFields({verified:Number.isSafeInteger, failed:Number.isSafeInteger, inconclusive:Number.isSafeInteger,
    unrun:Number.isSafeInteger, observed:Number.isSafeInteger, httpCount:Number.isSafeInteger}),
  records:Array.isArray,
});

const publicRecord = publicFields({
  id:isText, stage:value=>Number.isInteger(value) && value>=1 && value<=12,
  mode:value=>value==='normal' || value==='forbidden', method:'GET', path:isText, expected:isText,
  httpStatus:value=>value===null || (Number.isInteger(value) && value>=100 && value<=599),
  requestId:nullableText(/^[A-Za-z0-9:._-]{1,160}$/u), errorCode:nullableText(/^[A-Z][A-Z0-9_]{2,63}$/u),
  checkedAt:value=>value===null || (isText(value) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) && Number.isFinite(Date.parse(value))),
  outcome:value=>outcomes.includes(value), source:isText,
});

function validateSnapshot(body) {
  if (!publicSnapshot(body) || !body.schema || !body.records || !body.policy?.rules
      || typeof body.detection?.condition !== 'string' || !body.revocation || !body.recovery || !body.summary
      || body.verdict?.stagesVerified !== 0 || body.verdict.attackTypesVerified !== 0
      || body.verdict.stagesRequired !== 12 || body.verdict.attackTypesRequired !== 41) {
    throw Error('INVALID_EVIDENCE_CONTRACT');
  }
  const counts = {verified:0,failed:0,inconclusive:0,unrun:0,httpCount:0};
  const ids = new Set();
  for (const record of body.records) {
    if (!publicRecord(record) || !record.id || ids.has(record.id) || !record.outcome || !record.method || !record.path
        || (record.source !== undefined && record.source !== (record.httpStatus == null ? 'not_observed' : 'server_http_response'))
        || (record.outcome === 'verified' && record.httpStatus == null)
        || (record.outcome === 'unrun' && record.httpStatus != null)) {
      throw Error('INVALID_EVIDENCE_CONTRACT');
    }
    ids.add(record.id);
    counts[record.outcome]++;
    if (record.httpStatus != null) counts.httpCount++;
  }
  if (!Object.entries(counts).every(([key,value]) => value === body.summary[key])
      || (body.summary.observed !== undefined && body.summary.observed !== body.records.length - counts.unrun)) {
    throw Error('SERVER_RECORD_COUNT_MISMATCH');
  }
}

function dataCell(tr, cls, value) {
  const cell = $('td', cls);
  cell.setAttribute('role', 'cell');
  if (typeof value === 'string') cell.textContent = value;
  else cell.append(value);
  const label = $('span', 'cell-label');
  label.setAttribute('aria-hidden', 'true');
  label.setAttribute('data-label', ledgerColumns[tr.children.length]);
  cell.append(label);
  tr.append(cell);
}
const ledgerColumns = Array.from(byId('evidence-columns').children, header => header.textContent);

function createChart(onFilter) {
  const svg=byId('outcomes-chart');
  svg.replaceChildren();
  const labels=['HTTP 일치','불일치','보류','미실행'];
  const colors=['#9fd4c8','#e09898','#e2ad72','#8ea0ad'];
  svg.setAttribute('viewBox','0 0 580 240');
  svg.setAttribute('role','group');
  const NS='http://www.w3.org/2000/svg';
  const element=(tag,attrs={},content)=>{const el=doc.createElementNS(NS,tag);
    for(const [k,v] of Object.entries(attrs))el.setAttribute(k,String(v));
    if(content!==undefined)el.textContent=content;return el;};
  const ticks=[];
  for(let j=0;j<=4;j++){
    const y=181-j*31;
    svg.append(element('line',{x1:39,y1:y,x2:566,y2:y,stroke:'#34434d','stroke-width':'.75'}));
    const tick=element('text',{class:'chart-tick',x:7,y:y+4,fill:'#8ea0ad','font-size':'11','font-family':'monospace'});
    ticks.push(tick);svg.append(tick);
  }
  const bars=outcomes.map((outcome,i)=>{
    const x=73+i*125;
    const g=element('g',{class:'bar-column',role:'button',tabindex:'0'});
    const hit=element('rect',{x:x-20,y:30,width:112,height:200,fill:'transparent','pointer-events':'all','aria-hidden':'true'});
    const rect=element('rect',{class:'chart-bar',x,width:72,fill:colors[i],rx:2});
    const value=element('text',{class:'chart-value',x:x+36,fill:colors[i],'text-anchor':'middle','font-size':'13','font-family':'monospace'});
    const label=element('text',{class:'chart-label',x:x+36,y:216,fill:'#9daeb6','text-anchor':'middle','font-size':'12'},labels[i]);
    const title=element('title');
    g.append(hit,rect,label,' ',value,title);
    g.addEventListener('focus',()=>{
      if (!g.matches(':focus-visible')) return;
      const bounds=g.getBoundingClientRect();
      const margin=parseFloat(getComputedStyle(g).scrollMarginTop) || 0;
      const inset=parseFloat(getComputedStyle(doc.documentElement).scrollPaddingTop) || 0;
      if (bounds.top < inset+margin || bounds.bottom+margin > window.innerHeight) {
        // Firefox scrolls an SVG group's origin into view. Center the plot to expose the whole bar.
        svg.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
      }
    });
    g.addEventListener('click',()=>onFilter(outcome,false));
    g.addEventListener('keydown',e=>{
      if(e.key==='Enter'||e.key===' '){
        e.preventDefault();
        onFilter(outcome,true);
      }
    });
    svg.append(g);
    return {g,rect,value,title};
  });
  return snapshot=>{
    const records=new Map(snapshot.records.map(record=>[record.id,record]));
    const states=cases.map(item=>records.get(item.probeId)?.outcome||'unrun');
    const total=outcomes.map(state=>states.filter(value=>value===state).length);
    const max=Math.max(4,Math.ceil(Math.max(...total)/4)*4);
    svg.setAttribute('aria-label',labels.map((v,i)=>v+' '+total[i]+'건').join(', '));
    ticks.forEach((tick,j)=>{tick.textContent=String(Math.round(max*j/4));});
    bars.forEach(({g,rect,value,title},i)=>{
      const count=total[i], h=count/max*124, y=181-h;
      g.setAttribute('aria-label',labels[i]+' '+count+' — 표 필터 적용');
      rect.setAttribute('y',y);rect.setAttribute('height',h);
      value.setAttribute('y',Math.max(13,y-12));value.textContent=String(count);
      title.textContent=labels[i]+' '+count+'건 · 선택하면 증적 표를 필터링';
    });
  };
}
export function initOperations({getToken=()=>null,getDeviceProof=()=>null,requestTimeoutMs=12000}={}) {
  if(!Number.isSafeInteger(requestTimeoutMs)||requestTimeoutMs<1||requestTimeoutMs>60000)throw Error('OPERATIONS_REQUEST_LIMIT_INVALID');
  let snapshot=null;
  let requestNumber=0;
  let activeRequest=null;
  let suspended=false,scheduledRefresh=null;
  const stage=byId('filter-stage'),kind=byId('filter-kind'),outcome=byId('filter-state');
  const table=byId('evidence-body');
  const count=byId('table-count');
  const exportButton=byId('ops-export');
  const exportStatus=byId('ops-export-status');
  const scroller = byId('evidence-scroll');
  const reset = byId('ops-reset');
  for (const control of [stage, kind, outcome, reset, scroller]) {
    control.addEventListener('focus', () => {
      if (control.matches(':focus-visible')) {
        control.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      }
    });
  }
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(() => {
      const scrolls = scroller.scrollHeight > scroller.clientHeight || scroller.scrollWidth > scroller.clientWidth;
      scroller.tabIndex = scrolls ? 0 : -1;
    });
    observer.observe(scroller);
    observer.observe(byId('evidence-table'));
  }
  function rows() {
    const records=new Map(snapshot?.records.map(x=>[x.id,x])||[]);
    const filtered=cases.filter(c=>(stage.value==='all'||String(c.stage)===stage.value)
      &&(kind.value==='all'||kind.value===c.mode)
      &&(outcome.value==='all'||outcome.value===(records.get(c.probeId)?.outcome||'unrun')));
    table.replaceChildren();
    for(const c of filtered){
      const r=records.get(c.probeId);
      const state=r?.outcome||'unrun';
      const tr=$('tr');
      tr.setAttribute('role','row');
      dataCell(tr,'',c.stage.toString().padStart(2,'0'));
      dataCell(tr,'',modeLabel(c.mode));
      const request=$('span','',c.title);
      request.append($('code','request-path',c.request));
      dataCell(tr,'',request);
      dataCell(tr,'',c.expected);
      dataCell(tr,state==='unrun'?'status-unrun':'status-'+state,
        r?.httpStatus==null?(state==='unrun'?'미실행':'응답 없음'):('HTTP '+r.httpStatus+(r.errorCode?' '+r.errorCode:'')));
      dataCell(tr,'status-'+state,outcomeLabel(state));
      dataCell(tr,'data-mono',r?.requestId||'미제공');
      dataCell(tr,'data-mono',fmtTime(r?.checkedAt));
      table.append(tr);
    }
    if (!filtered.length) {
      const row = $('tr');
      row.setAttribute('role','row');
      const message = $('td','table-empty');
      message.setAttribute('role','cell');
      message.append($('span','','조건에 맞는 항목이 없습니다.'));
      message.colSpan = 8;
      row.append(message);
      table.append(row);
    }
    count.textContent=filtered.length+' / '+cases.length+' 항목 · 현재 배포만 관측';
  }
  function applyFilters() {
    rows();
    scroller.scrollTop=0;
  }
  function showRecords(records){
    const root=byId('ops-records');
    root.replaceChildren();
    if (!records.length) root.append($('p','micro','이번 조회에서 받은 서버 기록이 없습니다.'));
    for(const r of records){
      const article=$('article','record');
      const line=$('div','record-line');
      line.append($('code','',r.method+' '+r.path));
      line.append($('span','status-'+r.outcome,outcomeLabel(r.outcome)));
      if(r.httpStatus!=null)line.append($('code','',String(r.httpStatus)));
      const meta=$('p','record-meta',
        'HTTP 식별자 '+(r.requestId||'미제공')+'  ·  '+fmtTime(r.checkedAt)
        +(r.errorCode?'  ·  '+r.errorCode:''));
      article.append(line,meta);root.append(article);
    }
  }
  function render(x) {
    byId('metric-observed').textContent=String(x.summary.httpCount);
    byId('metric-verified').textContent=String(x.summary.verified);
    byId('metric-stages').textContent=String(x.verdict.stagesVerified);
    byId('metric-attacks').textContent=String(x.verdict.attackTypesVerified);
    byId('ops-target').textContent=x.target||'미확인';
    byId('ops-commit').textContent=x.deployCommit?.slice(0,12)||'미확인';
    const latestHTTP = x.records.filter(record => record.httpStatus != null && record.checkedAt)
      .sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt))[0];
    byId('ops-time').textContent=fmtTime(latestHTTP?.checkedAt);
    byId('ops-rules').replaceChildren(...x.policy.rules.map(k=>$('span','chip',k)));
    byId('ops-detection').textContent=x.detection.condition;
    byId('ops-revocation').textContent=x.revocation.executed===true?'회수 집행 증거 필요':'실제 집행 미검증';
    byId('ops-recovery').textContent=x.recovery.restoredVersion||'운영 복구 버전 미검증';
    byId('ops-info').textContent= '서버 HTTP '+x.summary.httpCount+'건 · 불일치 '+x.summary.failed+'건 · 판정보류 '+x.summary.inconclusive+'건';
    snapshot=x;
    paintChart();
    showRecords(x.records);
    rows();
    exportButton.disabled=false;
    byId('ops-state').textContent= '실측 관측 완료 · 공식 심판 판정 별도';
    byId('ops-state').classList.remove('status-failed');
  }
  const button=byId('ops-refresh');
  async function refresh(){
    if(suspended)return;
    const current=++requestNumber;
    activeRequest?.abort();
    const controller=new AbortController();activeRequest=controller;
    let reader,responseBody,onAbort;
    const discarded=new WeakSet();
    const discard=()=>{
      const stream=reader||responseBody;
      if(!stream||(typeof stream!=='object'&&typeof stream!=='function')||discarded.has(stream))return;
      discarded.add(stream);
      const release=()=>{try{stream.releaseLock?.();}catch{}};
      try{const pending=stream.cancel();release();void Promise.resolve(pending).then(release,release);}
      catch{release();}
    };
    const deadline=performance.now()+requestTimeoutMs;
    const check=()=>{
      if(controller.signal.aborted||performance.now()>=deadline)throw Error('OBSERVATION_CANCELLED');
    };
    const stopped=new Promise((_,reject)=>{
      onAbort=()=>reject(Error('OBSERVATION_CANCELLED'));
      controller.signal.addEventListener('abort',onAbort,{once:true});
    });
    const timer=setTimeout(()=>controller.abort(),requestTimeoutMs);
    button.setAttribute('aria-disabled','true');
    byId('ops-state').classList.remove('status-failed');
    byId('ops-state').textContent='HTTP 관측 중 · 완료 전 수치 변경 없음';
    try {
      const token=getToken();
      const headers={Accept:'application/json'};
      if(typeof token==='string'&&token) {
        headers.Authorization='Bearer '+token;
        const proof=getDeviceProof();
        if(typeof proof==='string'&&proof)headers['x-aleph-device-proof']=proof;
      }
      const read=async()=>{
        check();
        const response=await fetch('/api/ops',{
          method:'GET',headers,cache:'no-store',redirect:'error',signal:controller.signal,
        });
        responseBody=response?.body;
        try{
          check();
          if(!response.ok)throw Error('HTTP_'+response.status);
          if(response.redirected||!/^application\/json(?:;|$)/iu.test(response.headers?.get('content-type')||'')
            ||typeof responseBody?.getReader!=='function')throw Error('INVALID_EVIDENCE_CONTRACT');
          const declared=response.headers.get('content-length');
          if(declared!==null&&(!/^\d+$/u.test(declared)||Number(declared)>262144))throw Error('INVALID_EVIDENCE_CONTRACT');
          reader=responseBody.getReader();
          const decoder=new TextDecoder('utf-8',{fatal:true});let text='',size=0;
          while(true){
            const part=await reader.read();check();if(part.done)break;
            size+=part.value.byteLength;if(size>262144)throw Error('INVALID_EVIDENCE_CONTRACT');
            text+=decoder.decode(part.value,{stream:true});
          }
          const body=JSON.parse(text+decoder.decode());check();return body;
        }finally{discard();}
      };
      const body=await Promise.race([read(),stopped]);
      check();
      if(current!==requestNumber)return;
      validateSnapshot(body);
      check();
      render(body);
    }catch(error){
      if(current!==requestNumber)return;
      if(controller.signal.aborted||performance.now()>=deadline){controller.abort();error=Error('OBSERVATION_CANCELLED');}
      const code=/^(?:HTTP_\d{3}|INVALID_EVIDENCE_CONTRACT|SERVER_RECORD_COUNT_MISMATCH)$/u.test(error?.message)
        ? ' ('+error.message+')' : '';
      byId('ops-state').textContent='증적 조회 실패'+code+(snapshot?' · 마지막으로 받은 기록을 표시합니다.':' · 다시 시도할 수 있습니다.');
      byId('ops-state').classList.add('status-failed');
      if(!snapshot)byId('ops-info').textContent='받은 HTTP 기록 없음';
    }finally{
      clearTimeout(timer);controller.signal.removeEventListener('abort',onAbort);controller.abort();discard();
      if(activeRequest===controller)activeRequest=null;
      if(current===requestNumber)button.setAttribute('aria-disabled','false');
    }
  }
  function scheduleRefresh(resume=false){
    if((suspended&&!resume)||scheduledRefresh)return;
    // Invalidate the old identity immediately, but start its replacement in
    // a task after all current lifecycle listeners and microtasks have run.
    requestNumber++;
    activeRequest?.abort();activeRequest=null;
    button.setAttribute('aria-disabled','true');
    const ticket={};scheduledRefresh=ticket;
    ticket.timer=setTimeout(()=>{
      if(scheduledRefresh!==ticket)return;
      scheduledRefresh=null;
      if(resume)suspended=false;
      if(!suspended)void refresh();
    },0);
  }
  const updateChart=createChart((value,keyboard)=>{
    stage.value='all';kind.value='all';outcome.value=value;applyFilters();
    const target=byId(keyboard?'evidence-title':'evidence');
    if (keyboard) target.focus?.({preventScroll:true});
    target.scrollIntoView({block:'start',behavior:keyboard?'instant':'auto'});
  });
  const paintChart=()=>updateChart({records:snapshot?.records||[]});
  for(const item of [stage,kind,outcome])item.addEventListener('change',applyFilters);
  button.addEventListener('click',()=>{
    if(button.getAttribute('aria-disabled')!=='true')scheduleRefresh();
  });
  exportButton.addEventListener('click',()=>{
    if(!snapshot)return;
    let url,link;
    try{
      const data=JSON.stringify(snapshot,null,2)+'\n';
      url=URL.createObjectURL(new Blob([data],{type:'application/json'}));
      link=$('a');link.href=url;link.download='aleph-operations-redacted.json';
      doc.body.append(link);link.click();
      exportStatus.textContent='JSON 저장을 요청했습니다. 브라우저 다운로드 결과를 확인하세요.';
      exportStatus.classList.remove('status-failed');
    }catch{
      exportStatus.textContent='JSON 저장 확인 불가 · 브라우저 파일 저장 권한을 확인하고 다시 시도하세요.';
      exportStatus.classList.add('status-failed');
    }finally{
      try{link?.remove();}catch{}
      if(url)setTimeout(()=>{try{URL.revokeObjectURL(url);}catch{}},5000);
    }
  });
  reset.addEventListener('click',()=>{stage.value='all';kind.value='all';outcome.value='all';applyFilters();});
  window.addEventListener('aleph:session',()=>scheduleRefresh());
  // Cancellation must work in either capture or registration order. A
  // listener that announced a session change earlier can only queue work.
  window.addEventListener('pagehide',()=>{
    suspended=true;requestNumber++;
    const queued=scheduledRefresh;scheduledRefresh=null;
    if(queued)clearTimeout(queued.timer);
    const request=activeRequest;activeRequest=null;
    request?.abort();
    button.setAttribute('aria-disabled','true');
    if(request||queued){
      byId('ops-state').textContent='관측 일시 중지'+(snapshot?' · 마지막으로 받은 기록을 표시합니다.':' · 페이지 복귀 후 다시 조회합니다.');
      byId('ops-state').classList.remove('status-failed');
    }
  },{capture:true});
  window.addEventListener('pageshow',()=>{
    if(suspended)scheduleRefresh(true);
  },{capture:true});
  paintChart();
  rows();refresh();
}
