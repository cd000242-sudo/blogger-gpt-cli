// node scripts/dropshot-board-regression.cjs
// Offline browser test. Never opens the real profile or sends requests to Dropshot.
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const installer = require('../src/utils/playwright-browser-installer');
const locks = require('../src/core/dropshotProfileLock');
const board = `<!DOCTYPE html><meta charset="utf-8">
<form hidden>
  <input type="file" accept="audio/mpeg,image/jpeg" multiple>
  <textarea placeholder="어떤 장면을 만들고 싶나요?"></textarea>
  <label>무제한 모드<button role="switch" aria-checked="true">on</button></label>
  <button aria-label="생성 개수 줄이기"></button><span>3장</span>
  <button type="submit">오디오 생성하기</button>
</form>
<div role="dialog" id="promo" style="height:0"><div style="position:fixed;inset:0;z-index:10">홍보</div></div>
<form id="image">
  <input type="file" hidden accept="image/jpeg" multiple>
  <button type="submit" id="compact" style="width:40px;height:40px"></button>
  <textarea placeholder="어떤 장면을 만들고 싶나요? @로 첨부한 레퍼런스를 참조할 수 있어요."></textarea>
  <button type="button" id="picker" title="모델 변경">Nano Banana Pro</button>
  <div><button type="button" id="minus" aria-label="생성 개수 줄이기">-</button>
    <span id="count">2장</span><button type="button" aria-label="생성 개수 늘리기">+</button></div>
  <label hidden id="mode">무제한 모드<button type="button" role="switch" aria-checked="false" id="toggle">OFF</button></label>
  <button type="button">프롬프트 자동완성</button>
  <button type="submit" id="generate">생성하기<br>139</button>
</form>
<div role="dialog" id="models" hidden>
  <button>Nano Banana Pro</button>
  <button>Seedream 5.0 Lite 무제한</button>
  <button id="lite">Nano Banana 2 Lite<br>무제한</button>
</div>
<script>
  window.submits = [];
  document.onkeydown = e => { if (e.key === 'Escape') promo.hidden = true; };
  picker.onclick = () => { models.hidden = false; };
  lite.onclick = () => {
    models.hidden = true;
    picker.textContent = 'Nano Banana 2 Lite';
    mode.hidden = false;
    generate.innerHTML = '생성하기<br>34';
  };
  toggle.onclick = () => {
    toggle.setAttribute('aria-checked', 'true');
    generate.textContent = '생성하기 무제한';
  };
  minus.onclick = () => { count.textContent = '1장'; };
  document.querySelector('#image').onsubmit = async e => {
    e.preventDefault();
    window.submits.push([e.submitter.id, picker.textContent, count.textContent,
      toggle.getAttribute('aria-checked'), e.target.querySelector('textarea').value]);
    await fetch('/api/jobs', { method:'POST' });
    const img = new Image(640, 400);
    img.src = '/api/media/image?src=' + encodeURIComponent('https://img.aistudio.dropshot.io/jobs/example/result.jpg');
    document.body.appendChild(img);
  };
</script>`;

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--disable-gpu'] });
  try {
    const ctx = await browser.newContext({ serviceWorkers: 'block' });
    const page = await ctx.newPage();
    const jpg = await require('sharp')({ create: { width: 640, height: 400, channels: 3,
      noise: { type: 'gaussian', mean: 128, sigma: 50 } } }).jpeg().toBuffer();
    let posts = 0;
    await ctx.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/ko/workspace/board') return route.fulfill({ contentType: 'text/html', body: board });
      if (url.pathname === '/api/auth/session') return route.fulfill({ json: { user: { id: 'fixture' } } });
      if (url.pathname === '/api/jobs') { posts++; return route.fulfill({ json: { ok: true } }); }
      if (url.pathname === '/api/media/image') return route.fulfill({ contentType: 'image/jpeg', body: jpg });
      return route.abort();
    });
    installer.launchPersistentContextWithAutoInstall = async () => ctx;
    locks.isDropshotProfileOwnedByRunningBrowser = async () => false;
    const d = require('../src/core/dropshotGenerator');
    const ready = await d.verifyDropshotGenerationReady({ force: true });
    assert.equal(ready.ready, true, ready.message);
    assert.match(ready.subscriptionLabel, /2 Lite/);
    assert.equal(posts, 0);
    const result = await d.makeDropshotImage('창가에 놓인 파란 도자기 꽃병', {
      referenceImageList: ['data:image/jpeg;base64,' + jpg.toString('base64')],
    }, console.log);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.model, 'nano-banana-2-lite');
    assert.equal(result.dataUrl === 'data:image/jpeg;base64,' + jpg.toString('base64'), true);
    const submissions = await page.evaluate(() => window.submits);
    assert.equal(submissions.length, 1);
    assert.deepEqual(submissions[0].slice(0, 4), ['generate', 'Nano Banana 2 Lite', '1장', 'true']);
    assert.match(submissions[0][4], /^창가에 놓인 파란 도자기 꽃병/);
    assert.deepEqual(await page.locator('input[type=file]').evaluateAll(nodes => nodes.map(n => n.files.length)), [0, 1]);
    await page.evaluate(() => {
      picker.textContent = 'Nano Banana Pro';
      generate.innerHTML = '생성하기<br>70';
    });
    assert.equal((await d.resolveDropshotGenerateControl(page)).ready, false);
    assert.equal((await d.verifyDropshotGenerationReady()).ready, false);
    // Signed-in Pro accounts show a numeric zero when unlimited mode is active.
    await page.evaluate(() => { generate.innerHTML = '생성하기<br>0'; });
    assert.equal((await d.resolveDropshotGenerateControl(page)).ready, true);
    assert.equal((await d.verifyDropshotGenerationReady()).ready, true);
    await page.evaluate(() => { generate.textContent = '생성하기'; });
    assert.equal((await d.verifyDropshotGenerationReady()).ready, true);
    assert.equal(posts, 1);
    console.log('PASS: offline Dropshot board, single submit, paid mode rejected, legacy Pro preserved');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
