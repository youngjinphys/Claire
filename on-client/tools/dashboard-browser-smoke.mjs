// Dependency-free Chrome DevTools Protocol smoke test, using synthetic SDP only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createOnServer } from '../src/server.mjs';
import { demoEngine } from '../src/engine.mjs';
import { collectHostObservation } from '../student/collect-host.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, title, maxMs = 15000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await sleep(140);
  }
  throw Error('Browser QA timeout: ' + title);
}

async function main() {
  const server = createOnServer({ engine: demoEngine() });
  let chrome, socket, dir;
  const errors = [];
  let nextId = 0;
  const pending = new Map();
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    dir = await mkdtemp(join(tmpdir(), 'claire-cdp-'));
    chrome = spawn(process.env.CLAIRE_CHROME_BIN || 'google-chrome', [
      '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
      '--disable-extensions', '--no-first-run', '--remote-debugging-port=0',
      '--user-data-dir=' + dir, 'about:blank',
    ], { stdio: 'ignore' });
    let port = 0;
    await until(async () => {
      if (chrome.exitCode !== null) throw Error('Chrome exited before startup.');
      try {
        port = Number((await readFile(join(dir, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
      } catch { /* Chrome still starting. */ }
      return Number.isInteger(port) && port > 0;
    }, 'Chrome ready');
    const tabs = await (await fetch('http://127.0.0.1:' + port + '/json')).json();
    const tab = tabs.find(item => item.type === 'page');
    assert.ok(tab?.webSocketDebuggerUrl);
    socket = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    socket.onmessage = event => {
      const msg = JSON.parse(event.data);
      if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.text);
      if (pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    };
    async function cmd(method, params = {}) {
      const id = ++nextId;
      const data = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(Error('CDP timeout: ' + method)); }, 15000);
        pending.set(id, result => { clearTimeout(timer); resolve(result); });
        socket.send(JSON.stringify({ id, method, params }));
      });
      if (data.error) throw Error('CDP ' + method + ': ' + data.error.message);
      return data.result;
    }
    async function evaluate(expression) {
      const data = await cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (data.exceptionDetails) throw Error('Browser exception: ' + data.exceptionDetails.text);
      return data.result?.value;
    }
    const observed = async (expression, label, timeout) => until(async () => Boolean(await evaluate(expression)), label, timeout);
    await cmd('Page.enable');
    await cmd('Runtime.enable');
    await cmd('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cmd('Page.navigate', { url: origin + '/dashboard.html' });
    await observed("document.readyState === 'complete' && document.querySelectorAll('[data-host-card]').length === 4 && document.querySelectorAll('.metric-card').length === 3", 'four host cards and three resource cards');
    assert.equal(await evaluate("document.getElementById('cpu-value').textContent"), '미측정');
    await observed("document.getElementById('events-origin').textContent.includes('예제 DEMO')", 'DEMO evidence');
    await observed("document.querySelector('#host-report-content').textContent.includes('보고서를 선택하면')", 'empty report guidance after mount');
    await evaluate(`(() => {
      const input = document.querySelector('#integrated-host-root input[type=file]');
      const chooser = document.querySelector('#integrated-host-root button');
      chooser.focus();
      const file = new File(['{}'], 'invalid.json', {type:'application/json'});
      file.text = () => new Promise(resolve => { window.__qaFinishFile = () => resolve('{}'); });
      const files = new DataTransfer(); files.items.add(file);
      input.files = files.files; input.dispatchEvent(new Event('change', {bubbles:true}));
    })()`);
    await observed("document.querySelector('#host-report-content').textContent.includes('확인하고 있습니다')", 'pending report guidance');
    assert.equal(await evaluate("document.activeElement === document.querySelector('#integrated-host-root button')"), true, 'reading must keep keyboard focus');
    await evaluate("document.querySelector('#sample-once').focus(); window.__qaFinishFile(); delete window.__qaFinishFile");
    await observed("document.querySelector('#host-report-content').textContent.includes('다시 선택')", 'invalid report recovery');
    assert.equal(await evaluate("document.activeElement.id"), 'sample-once', 'read completion must respect later focus');
    await evaluate("document.getElementById('sample-once').focus();document.getElementById('sample-once').click()");
    await observed("document.getElementById('cpu-time').textContent !== '미측정' && document.getElementById('sample-once').getAttribute('aria-disabled') === 'false'", 'PC measurement', 20000);
    assert.equal(await evaluate('document.activeElement.id'), 'sample-once', 'one-shot completion must retain keyboard focus');
    assert.equal(await evaluate("document.getElementById('disk-unit').textContent"), 'GiB');
    assert.match(await evaluate("document.querySelector('[data-host-card=sdp]').textContent"), /DEMO/);
    // Explicitly selected synthetic file tests the real student file reader,
    // without any system changes, escalation, network probing or exploit tests.
    const sample = await collectHostObservation({
      platform:'linux', clock:()=>Date.now(),
      networkInterfaces:()=>({test0:[{family:'IPv4',address:'127.0.0.1',internal:true}]}),
      dnsServers:()=>['127.0.0.1'],
      run:async()=>{throw Object.assign(new Error('absent'),{code:'ENOENT'});},
    });
    const sampleLiteral=JSON.stringify(JSON.stringify(sample));
    const loaded=await evaluate("(()=>{const input=document.querySelector('#integrated-host-root input[type=file]');"
      +"if(!input)throw Error('No existing student file reader');"
      +"const files=new DataTransfer();files.items.add(new File(["+sampleLiteral+"],'observation.json',{type:'application/json'}));"
      +"input.files=files.files;input.dispatchEvent(new Event('change',{bubbles:true}));return true})()");
    assert.equal(loaded,true);
    await observed("document.querySelector('[data-host-card=network]').textContent.includes('1개 인터페이스')"
      +" && document.querySelector('#host-report-content').textContent.includes('test0')", 'real student UI reused for file input');
    assert.match(await evaluate("document.querySelector('[data-host-card=sdp]').textContent"), /DEMO/);
    assert.match(await evaluate("document.getElementById('host-report-section').textContent"), /Windows|OS 기록/);
    // Native details/summary should work with the keyboard, not a mouse-only handler.
    const focused = await evaluate("(()=>{const summary=document.querySelector('#host-report-content details summary');summary.focus();return document.activeElement===summary})()");
    assert.equal(focused, true);
    // CDP requires the character event for native <summary> Enter activation.
    // A raw keyDown/keyUp alone is insufficient and would false-fail keyboard QA.
    await cmd('Input.dispatchKeyEvent', { type:'rawKeyDown', key:'Enter', code:'Enter', windowsVirtualKeyCode:13, nativeVirtualKeyCode:13 });
    await cmd('Input.dispatchKeyEvent', { type:'char', text:'\r', unmodifiedText:'\r', windowsVirtualKeyCode:13, nativeVirtualKeyCode:13 });
    await cmd('Input.dispatchKeyEvent', { type:'keyUp', key:'Enter', code:'Enter', windowsVirtualKeyCode:13, nativeVirtualKeyCode:13 });
    await observed("document.querySelector('#host-report-content details').open === true", 'native keyboard details disclosure');
    // Ordinary delayed/failing reads are synthetic fixtures, not probes of a host.
    // The finished identity read must become visible while event loading remains pending.
    await evaluate(`(() => {
      window.__qaFetch = window.fetch;
      window.fetch = (path, options) => path === '/api/events'
        ? new Promise(resolve => { window.__qaReleaseEvents = () => resolve(window.__qaFetch(path, options)); })
        : window.__qaFetch(path, options);
      document.getElementById('refresh-security').focus();
      document.getElementById('refresh-security').click();
    })()`);
    await observed("document.getElementById('sdp-policy-detail').textContent.includes('예제 DEMO') && !document.getElementById('sdp-policy-detail').textContent.includes('조회 중') && document.getElementById('records-panel').getAttribute('aria-busy') === 'true'", 'independent SDP completion');
    await evaluate("document.getElementById('event-filter').value='xdr';document.getElementById('event-filter').dispatchEvent(new Event('change'))");
    assert.match(await evaluate("document.getElementById('events-note').textContent"), /조회 중/);
    await evaluate("window.__qaReleaseEvents();window.fetch=window.__qaFetch;delete window.__qaReleaseEvents;delete window.__qaFetch");
    await observed("document.getElementById('refresh-security').getAttribute('aria-disabled') === 'false'", 'SDP refresh completed');
    assert.equal(await evaluate('document.activeElement.id'), 'refresh-security', 'security refresh must retain keyboard focus');

    // Simulate a disconnected adapter response while keeping the selected local
    // report and keyboard disclosure intact. Restore normal same-origin fetch after it.
    await evaluate(`(() => {
      document.querySelector('#host-report-content details summary').focus();
      window.__qaFetch = window.fetch;
      window.fetch = (path, options) => path === '/api/me'
        ? Promise.resolve(new Response(JSON.stringify({ok:false,error:{code:'ENGINE_NOT_CONNECTED'},meta:{mode:'disconnected',checkedAt:new Date().toISOString()}}),{status:503,headers:{'content-type':'application/json'}}))
        : window.__qaFetch(path, options);
      document.getElementById('refresh-security').click();
    })()`);
    await observed("document.getElementById('refresh-security').getAttribute('aria-disabled') === 'false' && document.querySelector('[data-host-card=sdp]').textContent.includes('SDP 미연결')", 'SDP disconnected independently from report');
    assert.equal(await evaluate("document.querySelector('#host-report-content details').open"), true);
    assert.equal(await evaluate("document.activeElement === document.querySelector('#host-report-content details summary')"), true);
    assert.match(await evaluate("document.querySelector('[data-host-card=network]').textContent"), /1개 인터페이스/);
    await evaluate("window.fetch=window.__qaFetch;delete window.__qaFetch;document.getElementById('refresh-security').click()");
    await observed("document.getElementById('refresh-security').getAttribute('aria-disabled') === 'false' && document.querySelector('[data-host-card=sdp]').textContent.includes('DEMO')", 'manual SDP restoration');

    await evaluate("document.getElementById('start').click()");
    await observed("document.getElementById('stop').getAttribute('aria-disabled') === 'false'", 'start control');
    await observed("Number.parseInt(document.getElementById('sample-count').textContent,10) >= 2", 'sample history', 20000);
    await evaluate("document.getElementById('stop').click()");
    await observed("document.getElementById('start').getAttribute('aria-disabled') === 'false' && document.getElementById('stop').getAttribute('aria-disabled') === 'true'", 'stop control');
    // A blocked local download is reported, without a JS exception or data loss.
    await evaluate(`(() => {
      const original = URL.createObjectURL;
      URL.createObjectURL = () => { throw Error('Synthetic blocked download'); };
      try { document.getElementById('export-measurements').click(); }
      finally { URL.createObjectURL = original; }
    })()`);
    assert.match(await evaluate("document.getElementById('measurement-export-status').textContent"), /저장 확인 불가/);
    const downloads = join(dir, 'qa-downloads');
    await mkdir(downloads, { recursive: true });
    await cmd('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    await evaluate("document.getElementById('export-measurements').click()");
    await until(async () => (await readdir(downloads)).some(name => /^claire-measurements-.*\.json$/u.test(name)), 'measurement JSON actually saved');
    const downloaded = (await readdir(downloads)).find(name => /^claire-measurements-.*\.json$/u.test(name));
    const evidence = JSON.parse(await readFile(join(downloads, downloaded), 'utf8'));
    assert.equal(evidence.schema, 'claire.measurements.v1');
    assert.equal(evidence.includesSecurityRecords, false);
    assert.ok(evidence.records.some(record => record.type === 'sample'));
    assert.ok(evidence.records.some(record => record.type === 'gap'), 'explicit Stop leaves a gap');
    assert.match(await evaluate("document.getElementById('measurement-export-status').textContent"), /저장을 요청/);

    const captures = process.env.CLAIRE_QA_CAPTURE_DIR || join(tmpdir(), 'claire-observatory-qa');
    await mkdir(captures, { recursive: true });
    const desktop = await evaluate("({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,rows:new Set([...document.querySelectorAll('#integrated-host-root [data-host-card]')].map(el=>Math.round(el.getBoundingClientRect().top))).size,hostCards:document.querySelectorAll('#integrated-host-root [data-host-card]').length,heading:!!document.getElementById('host-overview-title')})");
    assert.equal(desktop.width, 1440);
    assert.equal(desktop.hostCards, 4);
    assert.equal(desktop.rows, 1);
    assert.equal(desktop.heading, true);
    assert.ok(desktop.scrollWidth <= desktop.width + 4);
    // The keyboard test legitimately scrolls to the focused details summary.
    // Keep that evidence separately, then capture the actual first viewport.
    const detailShot = await cmd('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(captures, 'desktop-details-demo.png'), Buffer.from(detailShot.data, 'base64'));
    await evaluate("document.activeElement?.blur();window.scrollTo(0,0)");
    await sleep(150);
    const shot = await cmd('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(captures, 'desktop-demo.png'), Buffer.from(shot.data, 'base64'));
    await cmd('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(500);
    const mobile = await evaluate("({viewport:innerWidth, width:document.documentElement.scrollWidth,cards:document.querySelectorAll('[data-host-card]').length,resources:document.querySelectorAll('.metric-card').length,rows:new Set([...document.querySelectorAll('#integrated-host-root [data-host-card]')].map(el=>Math.round(el.getBoundingClientRect().top))).size})");
    assert.equal(mobile.viewport, 390);
    assert.equal(mobile.cards, 4); assert.equal(mobile.resources, 3);
    assert.equal(mobile.rows, 2);
    assert.ok(mobile.width <= mobile.viewport + 4, 'mobile overflow: ' + JSON.stringify(mobile));
    await evaluate("document.activeElement?.blur();window.scrollTo(0,0)");
    await sleep(150);
    const mobileShot = await cmd('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(captures, 'mobile-demo.png'), Buffer.from(mobileShot.data, 'base64'));
    // A 390px preview cannot prove the 320px supported minimum has no overflow.
    await cmd('Emulation.setDeviceMetricsOverride', { width:320, height:720, deviceScaleFactor:1, mobile:true });
    const narrow = await evaluate("({viewport:innerWidth, width:document.documentElement.scrollWidth, cards:document.querySelectorAll('#integrated-host-root [data-host-card]').length})");
    assert.equal(narrow.viewport, 320);
    assert.equal(narrow.cards, 4);
    assert.ok(narrow.width <= narrow.viewport + 4, '320px overflow: ' + JSON.stringify(narrow));
    await evaluate("document.getElementById('event-filter').value='all';document.getElementById('event-filter').dispatchEvent(new Event('change'));document.querySelector('.measurement-log details').open=true");
    for (const width of [320, 390, 768, 1280, 1440]) {
      await cmd('Emulation.setDeviceMetricsOverride', { width, height:900, deviceScaleFactor:1, mobile:false });
      await sleep(200);
      const layout = await evaluate(`(() => {
        const cards = [...document.querySelectorAll('#integrated-host-root [data-host-card]')];
        return {
          hostRows: new Set(cards.map(card => card.offsetTop)).size,
          readings: [...document.querySelectorAll('.metric-card')].map(card => {
            const title = card.querySelector('.metric-top').getBoundingClientRect();
            const value = card.querySelector('.metric-reading').getBoundingClientRect();
            return {sameRow: title.bottom > value.top && value.bottom > title.top, left: title.left, right: value.right};
          }),
        };
      })()`);
      assert.equal(layout.hostRows, width >= 1280 ? 1 : 2, width + 'px host summary rows');
      if (width <= 390) {
        assert.ok(layout.readings.every(row => row.sameRow && row.left >= 0 && row.right <= width),
          width + 'px metric names and values should share a visible row');
      }
      const records = await evaluate(`(() => {
        const region = document.querySelector('.event-table');
        const summary = region.querySelector('tbody td:nth-child(4)');
        const label = summary.firstElementChild;
        return { width: region.clientWidth, overflow: region.scrollWidth > region.clientWidth,
          label: label.textContent, visible: getComputedStyle(label).display !== 'none',
          summary: summary.lastElementChild.textContent };
      })()`);
      assert.equal(records.overflow, false, `${width}px SDP records should fit the region`);
      assert.equal(records.label, '요약');
      assert.equal(records.visible, records.width < 640, `${width}px show field labels only in compact records`);
      assert.ok(records.summary.length > 0);
      await observed("[...document.querySelectorAll('.record-table')].every(region => region.tabIndex === -1)", 'fitting records have no extra tab stop');
      const axis = await evaluate(`(() => {
        const plot = document.getElementById('resource-chart');
        const label = plot.querySelector('text');
        const bounds = plot.getBoundingClientRect();
        const lines = [...plot.querySelectorAll('line')].map(line => {
          const point = new DOMPoint(Number(line.getAttribute('x1')), Number(line.getAttribute('y1')));
          return point.matrixTransform(line.getScreenCTM()).y;
        });
        return { labelSize: Number.parseFloat(getComputedStyle(label).fontSize) * label.getScreenCTM().a,
          plotHeight: Math.max(...lines) - Math.min(...lines), height: bounds.height };
      })()`);
      assert.ok(axis.labelSize >= 11, `${width}px axis lettering is too small: ${JSON.stringify(axis)}`);
      assert.ok(axis.plotHeight >= axis.height - 40, `${width}px plot must use its chart height: ${JSON.stringify(axis)}`);
    }

    // An enlarged table can still be read with arrow keys. Removing that
    // overflow must remove its keyboard stop even if the panel width is unchanged.
    await evaluate("document.querySelector('.event-table table').style.minWidth='2000px'");
    await observed("document.querySelector('.event-table').tabIndex === 0", 'overflowing records enter the tab order');
    await evaluate("document.querySelector('.event-table').focus()");
    await cmd('Input.dispatchKeyEvent', { type:'rawKeyDown', key:'ArrowRight', code:'ArrowRight', windowsVirtualKeyCode:39, nativeVirtualKeyCode:39 });
    await cmd('Input.dispatchKeyEvent', { type:'keyUp', key:'ArrowRight', code:'ArrowRight', windowsVirtualKeyCode:39, nativeVirtualKeyCode:39 });
    await observed("document.querySelector('.event-table').scrollLeft > 0", 'keyboard scrolls an oversized record table');
    await evaluate("document.querySelector('.event-table table').style.removeProperty('min-width')");
    await observed("document.querySelector('.event-table').tabIndex === -1", 'reflowed records leave the tab order');

    // Native Tab focus scrolling must keep up with rapid keyboard navigation.
    // Check the next painted frame, not a timeout long enough to hide smooth-scroll lag.
    await cmd('Emulation.setDeviceMetricsOverride', { width:800, height:600, deviceScaleFactor:1, mobile:false });
    await cmd('Page.navigate', { url: origin + '/' });
    await observed("location.pathname === '/' && document.readyState === 'complete' && !!document.getElementById('nav')", 'reset page before keyboard scroll');
    await cmd('Page.navigate', { url: origin + '/dashboard.html' });
    await observed("location.pathname === '/dashboard.html' && document.readyState === 'complete' && document.querySelectorAll('[data-host-card]').length === 4", 'fresh dashboard for keyboard scroll');
    for (let i = 0; i < 13; i++) {
      await cmd('Input.dispatchKeyEvent', { type:'rawKeyDown', key:'Tab', code:'Tab', windowsVirtualKeyCode:9, nativeVirtualKeyCode:9 });
      await cmd('Input.dispatchKeyEvent', { type:'keyUp', key:'Tab', code:'Tab', windowsVirtualKeyCode:9, nativeVirtualKeyCode:9 });
      const focus = await evaluate(`new Promise(resolve => requestAnimationFrame(() => {
        const element = document.activeElement, rect = element.getBoundingClientRect(), style = getComputedStyle(element);
        const outline = style.outlineStyle === 'none' ? 0
          : Math.max(0, Number.parseFloat(style.outlineOffset) || 0) + (Number.parseFloat(style.outlineWidth) || 0);
        resolve({tag:element.tagName, id:element.id || element.getAttribute('aria-label') || '',
          top:rect.top, bottom:rect.bottom, left:rect.left, right:rect.right,
          elementWidth:rect.width, elementHeight:rect.height,
          margin:Math.max(4, outline), width:innerWidth, height:innerHeight});
      }))`);
      assert.ok(focus.tag !== 'BODY' && focus.bottom > 0 && focus.top < focus.height
        && focus.right > 0 && focus.left < focus.width, `Tab ${i + 1} focus is offscreen: ${JSON.stringify(focus)}`);
      // Very large focusable regions cannot fit in the viewport in that axis;
      // keep the intersection check above for those while requiring the full
      // outline and at least four pixels of breathing room for smaller targets.
      if (focus.elementHeight + 2 * focus.margin <= focus.height) {
        assert.ok(focus.top >= focus.margin && focus.bottom <= focus.height - focus.margin,
          `Tab ${i + 1} focus outline is vertically clipped: ${JSON.stringify(focus)}`);
      }
      if (focus.elementWidth + 2 * focus.margin <= focus.width) {
        assert.ok(focus.left >= focus.margin && focus.right <= focus.width - focus.margin,
          `Tab ${i + 1} focus outline is horizontally clipped: ${JSON.stringify(focus)}`);
      }
    }

    // Capture actual scroll positions until they settle. This distinguishes
    // smooth anchor navigation from reduced-motion instant navigation without
    // depending on a particular animation duration.
    async function prepareScrollTrace() {
      await evaluate(`(() => {
        document.activeElement?.blur(); window.scrollTo({top:0, behavior:'instant'});
        const trace = window.__qaScrollTrace = {positions:[], started:false, done:false};
        let stable = 0, previous = scrollY, begin;
        function frame(now) {
          begin ??= now;
          const position = scrollY;
          trace.positions.push(position);
          if (position !== 0) trace.started = true;
          stable = position === previous ? stable + 1 : 0;
          previous = position;
          if ((trace.started && stable >= 5) || now - begin > 3000) trace.done = true;
          else requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
      })()`);
    }
    async function checkScrollTrace(label, reduced) {
      await observed('window.__qaScrollTrace?.done === true', label + ' scroll settled');
      const trace = await evaluate('window.__qaScrollTrace');
      const end = trace.positions.at(-1);
      assert.ok(trace.started && end > 0, label + ' must reach the section');
      const intermediate = trace.positions.some(position => position > 0 && position < end);
      assert.equal(intermediate, !reduced, label + (reduced ? ' must not animate' : ' should animate'));
    }
    async function clickRecordsAnchor() {
      const point = await evaluate(`(() => { const r=document.querySelector('a[href="#records-panel"]').getBoundingClientRect();
        return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
      await cmd('Input.dispatchMouseEvent', {type:'mousePressed',button:'left',clickCount:1,...point});
      await cmd('Input.dispatchMouseEvent', {type:'mouseReleased',button:'left',clickCount:1,...point});
    }
    await prepareScrollTrace();
    await clickRecordsAnchor();
    await checkScrollTrace('pointer anchor', false);
    await prepareScrollTrace();
    await evaluate("document.querySelector('a[href=\"#records-panel\"]').focus({preventScroll:true})");
    await cmd('Input.dispatchKeyEvent', { type:'rawKeyDown', key:'Enter', code:'Enter', windowsVirtualKeyCode:13, nativeVirtualKeyCode:13 });
    await cmd('Input.dispatchKeyEvent', { type:'char', text:'\r', unmodifiedText:'\r', windowsVirtualKeyCode:13, nativeVirtualKeyCode:13 });
    await cmd('Input.dispatchKeyEvent', { type:'keyUp', key:'Enter', code:'Enter', windowsVirtualKeyCode:13, nativeVirtualKeyCode:13 });
    await checkScrollTrace('keyboard anchor', false);
    await cmd('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value:'reduce'}]});
    await prepareScrollTrace();
    await clickRecordsAnchor();
    await checkScrollTrace('reduced-motion anchor', true);
    await cmd('Emulation.setEmulatedMedia', {features:[]});
    await cmd('Emulation.clearDeviceMetricsOverride');
    await cmd('Page.navigate', { url: origin + '/' });
    await observed("!!document.querySelector('#student-status a[href=\"/dashboard.html\"]')", 'legacy UI navigation');
    // Verify the tablist remains one-dimensional and tells assistive technology
    // the same orientation as its responsive visual layout, including after resize.
    await cmd('Accessibility.enable');
    const navSizes = [[320,900], [390,900], [768,900], [1280,900], [390,900], [1280,900], [720,320]];
    for (const [width, height] of navSizes) {
      await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await sleep(160);
      const nav = await evaluate(`(() => {
        const root = document.getElementById('nav');
        const tabs = [...root.querySelectorAll('[role="tab"]')];
        return { orientation: root.getAttribute('aria-orientation'),
          viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth,
          mainTop: document.querySelector('main').getBoundingClientRect().top,
          tabs: tabs.map(tab => { const r = tab.getBoundingClientRect(); return {
            id: tab.id, left: Math.round(r.left), top: Math.round(r.top),
            right: Math.round(r.right), bottom: Math.round(r.bottom),
            width: r.width, height: r.height,
          }; }) };
      })()`);
      const expectedOrientation = width <= 1023 ? 'horizontal' : 'vertical';
      assert.equal(nav.orientation, expectedOrientation, `${width}px tablist orientation must match its visual layout`);
      assert.equal(nav.viewport, width);
      assert.equal(nav.tabs.length, 3);
      assert.ok(nav.scrollWidth <= width + 1, `${width}px document overflow`);
      for (const tab of nav.tabs) assert.ok(tab.width > 0 && tab.height > 0 && tab.left >= 0 && tab.right <= width + 1, `${width}px tab must be visible`);
      if (expectedOrientation === 'vertical') {
        assert.equal(new Set(nav.tabs.map(tab => tab.left)).size, 1, `${width}px tabs must share one column`);
        assert.ok(nav.tabs[0].bottom <= nav.tabs[1].top && nav.tabs[1].bottom <= nav.tabs[2].top, `${width}px tabs must not overlap`);
      } else {
        assert.equal(new Set(nav.tabs.map(tab => tab.top)).size, 1, `${width}px tabs must share one row`);
        assert.ok(nav.tabs[0].right <= nav.tabs[1].left && nav.tabs[1].right <= nav.tabs[2].left, `${width}px tabs must not overlap`);
      }
      if (height === 320) assert.ok(nav.mainTop < height - 50, 'landscape main content should start within the viewport');
      const axTree = await cmd('Accessibility.getFullAXTree');
      const axNav = axTree.nodes.find(node => node.role?.value === 'tablist');
      assert.equal(axNav?.name?.value, '화면 전환', `${width}px accessibility tree name`);
      assert.equal(axNav?.properties?.find(property => property.name === 'orientation')?.value?.value,
        expectedOrientation, `${width}px accessibility tree orientation`);
      await evaluate("document.getElementById('tab-protection').click();document.getElementById('tab-protection').focus()");
      const [forward, back] = expectedOrientation === 'horizontal' ? ['ArrowRight', 'ArrowLeft'] : ['ArrowDown', 'ArrowUp'];
      for (const [key, expected] of [[forward,'tab-apps'], [forward,'tab-records'], [back,'tab-apps'], [back,'tab-protection']]) {
        await cmd('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: key });
        await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key });
        assert.equal(await evaluate('document.activeElement?.id'), expected, `${width}px ${key} focus`);
        assert.equal(await evaluate("document.activeElement?.getAttribute('aria-selected')"), 'true', `${width}px ${key} selection`);
      }
    }
    // The desktop sidebar can switch panels while the old panel is deeply scrolled.
    await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 600, deviceScaleFactor: 1, mobile: false });
    await evaluate("document.getElementById('tab-protection').focus();window.scrollTo(0, document.documentElement.scrollHeight)");
    assert.ok(await evaluate('scrollY > innerHeight'));
    await cmd('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'End', code: 'End' });
    await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'End', code: 'End' });
    assert.ok(await evaluate(`new Promise(resolve => requestAnimationFrame(() => {
      const title = document.querySelector('#view-records h1').getBoundingClientRect();
      resolve(document.activeElement.id === 'tab-records' && title.top >= 0 && title.bottom <= innerHeight);
    }))`), 'switching a scrolled panel must reveal its title on the first frame');
    // Hold diagnostics while a keyboard user moves on to another control.
    await evaluate(`(() => {
      document.getElementById('tab-protection').click();
      const originalFetch = window.fetch;
      window.__qaDiagnosticsCalls = 0;
      window.fetch = (path, options) => {
        if (path !== '/api/diagnostics') return originalFetch(path, options);
        window.__qaDiagnosticsCalls++;
        return new Promise(resolve => {
          window.__qaReleaseDiagnostics = () => {
            window.fetch = originalFetch;
            resolve(originalFetch(path, options));
          };
        });
      };
      const button = document.getElementById('diag-load');
      button.focus(); button.click(); button.click();
    })()`);
    assert.equal(await evaluate('window.__qaDiagnosticsCalls'), 1);
    assert.equal(await evaluate('document.activeElement.id'), 'diag-load');
    await evaluate("document.getElementById('refresh').focus();window.__qaReleaseDiagnostics()");
    await observed("!document.getElementById('diag-output').hidden", 'diagnostics loaded');
    assert.equal(await evaluate('document.activeElement.id'), 'refresh');
    // Keep access requests single-flight without removing the focused button.
    // A delayed verdict must preserve a user's subsequent focus choice.
    await cmd('Emulation.setDeviceMetricsOverride', { width: 320, height: 568, deviceScaleFactor: 1, mobile: false });
    await evaluate("document.getElementById('tab-records').click()");
    const filtersFit = await evaluate(`(() => {
      const app = document.getElementById('student-filter-app');
      const original = app.value;
      const longest = new Option('x'.repeat(80));
      app.add(longest);
      app.value = longest.value;
      const fits = document.documentElement.scrollWidth === innerWidth &&
        [...document.querySelectorAll('#student-events select')].every(select => {
          const bounds = select.getBoundingClientRect();
          return bounds.left >= 0 && bounds.right <= innerWidth && bounds.height >= 44;
        });
      longest.remove();
      app.value = original;
      return fits;
    })()`);
    assert.ok(filtersFit, 'valid 80-character app IDs keep every record filter usable on mobile');
    await evaluate(`(() => {
      window.__qaFetch = window.fetch;
      window.__qaAccessCalls = 0;
      window.fetch = (path, options) => path === '/api/access'
        ? new Promise(resolve => {
          window.__qaAccessCalls++;
          window.__qaReleaseAccess = () => resolve(window.__qaFetch(path, options));
        }) : window.__qaFetch(path, options);
      document.getElementById('tab-apps').click();
      const button = document.querySelector('#apps .app-button');
      button.focus(); button.click(); button.click();
    })()`);
    await observed("document.getElementById('access-result').dataset.decision === 'pending'", 'access pending');
    assert.equal(await evaluate('window.__qaAccessCalls'), 1, 'pending access must not send duplicate requests');
    assert.equal(await evaluate("document.activeElement === document.querySelector('#apps .app-button')"), true, 'pending access retains its keyboard target');
    assert.ok(await evaluate(`(() => {
      const marker = document.activeElement.querySelector('#app-outcome');
      const bounds = marker?.getBoundingClientRect();
      return marker?.textContent === '요청 중' && bounds.top >= 0 && bounds.bottom <= innerHeight;
    })()`), 'the initiating button shows progress within the viewport');
    await evaluate("document.getElementById('refresh').focus();window.__qaReleaseAccess()");
    await observed("document.getElementById('access-result').dataset.decision === 'allow'", 'demo access allowed');
    assert.equal(await evaluate('document.activeElement.id'), 'refresh', 'delayed access must not steal focus');
    assert.equal(await evaluate("document.querySelector('[data-app-id=library] #app-outcome')?.textContent"), '허용');
    await evaluate("window.fetch=window.__qaFetch;delete window.__qaFetch;delete window.__qaReleaseAccess;delete window.__qaAccessCalls");
    await evaluate("document.querySelector('[data-app-id=repository]').click()");
    await observed("document.querySelector('[data-app-id=repository] #app-outcome')?.textContent === '차단'", 'denial appears on the requested app');
    assert.equal(await evaluate("document.querySelectorAll('#apps #app-outcome').length"), 1);
    // One common connection failure names all affected resources once.
    await evaluate(`(() => {
      window.__qaFetch = window.fetch;
      window.fetch = (path, options) => ['/api/me','/api/apps','/api/events','/api/devices','/api/sessions'].includes(path)
        ? Promise.resolve(new Response(JSON.stringify({ok:false,error:{code:'ENGINE_NOT_CONNECTED',message:'예제 연결 실패'},meta:{mode:'disconnected',checkedAt:new Date().toISOString()}}),{status:503,headers:{'content-type':'application/json'}}))
        : window.__qaFetch(path, options);
      document.getElementById('refresh').focus();
      document.getElementById('refresh').click();
    })()`);
    await observed("!document.getElementById('refresh').hasAttribute('aria-disabled') && document.getElementById('mode-badge').dataset.mode === 'disconnected'", 'common connection failure');
    assert.equal(await evaluate('document.activeElement.id'), 'refresh');
    assert.ok(await evaluate("['identity-demo','devices-demo','sessions-demo'].every(id => document.getElementById(id).hidden)"));
    assert.equal(await evaluate("document.querySelectorAll('#error-message li').length"), 1, 'identical failures should share one explanation');
    const errorSummary = await evaluate("document.getElementById('error-message').textContent");
    for (const label of ['로그인 정보', '업무 앱', '보안 기록', '기기', '세션']) assert.ok(errorSummary.includes(label), 'failure summary retains ' + label);
    await evaluate("window.fetch=window.__qaFetch;delete window.__qaFetch;document.getElementById('refresh').click()");
    await observed("!document.getElementById('refresh').hasAttribute('aria-disabled') && document.getElementById('error-message').hidden", 'manual connection retry clears common failure');
    assert.ok(await evaluate("['identity-demo','devices-demo','sessions-demo'].every(id => !document.getElementById(id).hidden)"));
    // A native disabled button loses browser focus. Hold each request long enough
    // to observe actual frames during keyboard activation, cancellation and completion.
    await cmd('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    const enter = async () => {
      await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r' });
      await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
    };
    const focusedDuringFrames = selector => evaluate(`new Promise(resolve => {
      let remaining = 6, retained = true;
      function frame() {
        retained &&= document.activeElement === document.querySelector(${JSON.stringify(selector)});
        if (--remaining) requestAnimationFrame(frame);
        else resolve(retained);
      }
      requestAnimationFrame(frame);
    })`);
    for (const [path, initiator, cancel, tab] of [
      ['/api/ai/explain', '#records-list .event-actions button', '#ai-explanation-cancel', 'tab-records'],
      ['/api/ai/check', '#ai-check', '#ai-check-cancel', 'tab-protection'],
      ['/api/vulnerabilities', '#vulnerabilities-load', '#vulnerabilities-cancel', 'tab-protection'],
    ]) {
      await evaluate(`(() => {
        document.getElementById(${JSON.stringify(tab)}).click();
        const fetchOriginal = window.fetch;
        window.__qaRequestCount = 0;
        window.__qaFinishRequests = [];
        window.__qaRestoreFetch = () => { window.fetch = fetchOriginal; };
        window.fetch = (path, options) => path === ${JSON.stringify(path)} ? new Promise(resolve => {
          window.__qaRequestCount += 1;
          window.__qaFinishRequests.push(() => resolve(new Response(JSON.stringify({
            ok: false, error: { code: 'ON_AI_UNAVAILABLE' },
            meta: { mode: 'disconnected', checkedAt: new Date().toISOString() },
          }), { status: 503, headers: { 'content-type': 'application/json' } })));
        }) : fetchOriginal(path, options);
        document.querySelector(${JSON.stringify(initiator)}).focus();
      })()`);
      await enter();
      await observed(`window.__qaRequestCount === 1 && !document.querySelector(${JSON.stringify(cancel)}).disabled`, path + ' pending');
      assert.ok(await focusedDuringFrames(initiator), path + ' initiating keyboard focus survives pending state');
      await enter();
      assert.equal(await evaluate('window.__qaRequestCount'), 1, path + ' repeated Enter sends no duplicate request');
      await evaluate(`document.querySelector(${JSON.stringify(cancel)}).focus()`);
      await enter();
      assert.ok(await focusedDuringFrames(initiator), path + ' cancellation restores focus to the initiating button');
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(cancel)}).disabled`), true);
      await enter();
      await observed('window.__qaRequestCount === 2', path + ' can start again after cancellation');
      await evaluate("document.getElementById('refresh').focus(); window.__qaFinishRequests.forEach(finish => finish())");
      await observed(`document.querySelector(${JSON.stringify(cancel)}).disabled`, path + ' completion');
      assert.ok(await focusedDuringFrames('#refresh'), path + ' completion preserves a later focus choice');
      await evaluate('window.__qaRestoreFetch()');
    }
    assert.deepEqual(errors, [], 'no browser JS exceptions');
    console.log('PASS browser: independent SDP reads, pending filter state, keyboard focus/disclosure preservation, local JSON saved, download failure recovery, 1440/390/320 layouts, responsive tab orientation and arrow keys, single-flight access, focus-preserving verdict, grouped failures and manual retry, request/cancel keyboard focus, original-page navigation, zero JS exceptions.');
    console.log('Screenshots (synthetic SDP only; OS figures are from the CI runner): ' + captures);
  } finally {
    if (socket?.readyState === WebSocket.OPEN) socket.close();
    if (chrome && chrome.exitCode === null) {
      const stopped = once(chrome, 'exit').catch(() => {});
      chrome.kill('SIGTERM');
      await Promise.race([stopped, sleep(2500)]);
      if (chrome.exitCode === null) chrome.kill('SIGKILL');
    }
    if (dir) {
      for (let tries = 0; tries < 5; tries++) {
        try { await rm(dir, { recursive: true, force: true }); break; }
        catch (error) {
          if (tries === 4) console.warn('Chrome temporary directory cleanup: ' + error.code);
          await sleep(200);
        }
      }
    }
    if (server.listening) await new Promise(resolve => server.close(resolve));
    server.closeIdleConnections?.();
  }
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
