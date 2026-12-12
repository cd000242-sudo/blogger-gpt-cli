(function () {
  'use strict';
  const panels = new Map();
  let busy = false, message = '개발자 페이지 → API keys에서 발급한 키를 저장하세요. 글과 이미지에 함께 사용합니다.';
  let scheduled = false;
  function paint() {
    panels.forEach(panel => {
      panel.querySelector('[data-muse-status]').textContent = message;
      panel.querySelectorAll('button,input').forEach(el => { el.disabled = busy; });
    });
  }
  function showAccess(result) {
    message = result.loggedIn
      ? `✅ 키 인증 성공 · 글 모델 ${result.textReady ? '확인' : '미확인'} · 이미지 모델 ${result.imageReady ? '확인' : '미확인'} · 실제 생성에는 별도 API 결제 설정이 필요합니다.`
      : (result.error || 'API 키와 접근 권한을 확인해 주세요.');
  }
  async function connect(action, panel) {
    if (busy) return;
    const key = action === 'save' ? panel.querySelector('[data-muse-key]').value.trim() : '';
    if (action === 'save' && !key) { message = '발급한 API 키를 입력하세요.'; paint(); return; }
    busy = true; message = action === 'login' ? '공식 개발자 페이지를 여는 중…' : 'Muse API 연결 확인 중…'; paint();
    try {
      if (action === 'login') {
        const result = await window.blogger.invoke('muse:login');
        message = result.ok ? '개발자 페이지에서 로그인 후 API 키를 발급해 아래에 저장하세요.' : result.error;
      } else {
        if (action === 'save') {
          const saved = await window.blogger.invoke('muse:save-key', key);
          if (!saved.ok) throw new Error(saved.error || 'API 키 저장 실패');
          panels.forEach(item => { item.querySelector('[data-muse-key]').value = ''; });
          showAccess(saved);
        } else {
          showAccess(await window.blogger.invoke('muse:check-login'));
        }
      }
    } catch (error) { message = error?.message || 'Muse API 연결을 확인하지 못했습니다.'; }
    finally { busy = false; paint(); }
  }
  window.handleMuseLogin = () => connect('login');
  window.handleMuseCheck = () => connect('check');
  function createPanel() {
    const panel = document.createElement('details');
    panel.open = true;
    panel.style.cssText = 'padding:10px;margin-top:6px;border:1px solid #64748b;border-radius:9px;background:#1e293b;color:#e2e8f0;font-size:12px;line-height:1.5;flex:1 1 100%;grid-column:1/-1;';
    panel.innerHTML = '<summary style="cursor:pointer">🎨 Muse API 연결</summary><div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px"><button type="button" data-muse-login>개발자 페이지 · 로그인</button><input type="password" data-muse-key aria-label="Muse 개발자 API 키" placeholder="발급한 API 키" autocomplete="off" spellcheck="false" style="min-width:130px;flex:1"><button type="button" data-muse-save>키 저장·확인</button><button type="button" data-muse-check>연결 확인</button></div><div data-muse-status role="status" aria-live="polite"></div><small>API 별도 과금 · 이미지는 장당 $0.01. 웹 계정 로그인만으로는 API가 연결되지 않습니다.</small>';
    const billing = document.createElement('button');
    billing.type = 'button';
    billing.textContent = 'API 결제 설정';
    billing.onclick = () => window.blogger.openLink('https://dev.meta.ai/billing');
    panel.querySelector('[data-muse-check]').after(billing);
    panel.querySelectorAll('button').forEach(btn => { btn.style.cssText = 'padding:5px 9px;border:1px solid #64748b;border-radius:6px;background:#334155;color:#fff;cursor:pointer;font:inherit'; });
    panel.querySelector('[data-muse-login]').onclick = window.handleMuseLogin;
    panel.querySelector('[data-muse-check]').onclick = window.handleMuseCheck;
    panel.querySelector('[data-muse-save]').onclick = () => connect('save', panel);
    return panel;
  }
  function refresh() {
    scheduled = false;
    for (const [host, panel] of panels) if (!host.isConnected) { panel.remove(); panels.delete(host); }
    const hosts = [...document.querySelectorAll('select')].filter(el => el.querySelector('option[value="muse-image"],option[value="muse-agent"]'));
    const textHost = document.getElementById('museTextAuth'); if (textHost) hosts.push(textHost);
    hosts.forEach(host => {
      let panel = panels.get(host);
      if (!panel) { panel = createPanel(); panels.set(host, panel); host.insertAdjacentElement('afterend', panel); }
      panel.hidden = host === textHost
        ? document.querySelector('input[name="primaryGeminiTextModel"]:checked')?.value !== 'muse-agent'
        : !['muse-image', 'muse-agent'].includes(host.value);
    });
    paint();
  }
  function schedule() { if (!scheduled) { scheduled = true; setTimeout(refresh, 0); } }
  function init() {
    refresh();
    ['change', 'click', 'focusin'].forEach(event => document.addEventListener(event, schedule));
    new MutationObserver(records => {
      if (records.some(r => [...r.addedNodes].some(n => n.nodeType === 1 && (n.matches('select,option') || n.querySelector('select,option'))))) schedule();
    }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true }); else init();
})();
