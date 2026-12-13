// publish-queue.js — 줄바꿈 키워드 → 연속발행 대기열 UI 모듈
//
// 동작:
//   1) #keywordInput textarea에서 줄바꿈으로 2개 이상 키워드 입력 → publishQueueBadge 자동 표시
//   2) "📋 대기열 열기" → 모달 띄움
//   3) 모달에서 키워드별 개별 세팅(모드/엔진/CTA) 또는 일괄 세팅
//   4) "🚀 대기열 발행 시작" → scheduledPosts에 추가하거나 즉시 순차 발행
//
// 기존 시스템 재활용:
//   - localStorage 'scheduledPosts' (스케줄러)
//   - publishQueue 항목은 scheduledPosts와 같은 스키마로 변환

// v3.8.549: 예약 시간 [📅 달력 열기] + 시/분 드롭다운 — 단일 발행과 같은 도구를 쓴다
// 2026-11-10: explicit final status + stop reason + wait for an earlier job (publish-queue-outcome.js).
// Both imports stay on ONE line: several source-reading tests strip the first single-line import by regex.
import { enhanceAllScheduleInputs } from './schedule-picker.js'; import { describeItemError, describeStopReason, queueStatusLabel, summarizeQueueOutcome, waitForPreviousRunToFinish } from './publish-queue-outcome.js';

const STATE = {
  keywords: [],     // [{ id, keyword, mode, ctaMode, manualCta, thumb, enabled }]
  isOpen: false,
  hydrated: false,
};

const PUBLISH_QUEUE_STORAGE_KEY = 'publishQueueItems.v1';
const PUBLISH_QUEUE_INTERVAL_STORAGE_KEY = 'publishQueueInterval.v1';
const PUBLISH_QUEUE_MIN_MINUTES = 7;
/**
 * v3.8.545 — 입력칸이 받아들이는 최소값. 7분과 구분한다.
 *
 * 7분은 **생성** 바닥값이지 발행 시각 제약이 아니다. 예약발행에서는 발행 시각을
 * 1분 간격으로 잡아도 되므로 입력 자체는 1분까지 허용한다.
 * 즉시 연속발행 경로는 여전히 getIntervalMs({ minMs }) 로 바닥값을 올려 받으므로
 * (3395줄 대기 로직) 여기를 낮춰도 레이트리밋 보호는 그대로다.
 */
const PUBLISH_QUEUE_MIN_INPUT_MINUTES = 1;
const PUBLISH_QUEUE_DEFAULT_INTERVAL = { mode: 'minutes', value: PUBLISH_QUEUE_MIN_MINUTES };
let queueStopRequested = false;

function getDropshotQueueLoginLabel(result) {
  if (!result?.loggedIn) return '';
  if (typeof window.getDropshotSubscriptionLabel === 'function') {
    return window.getDropshotSubscriptionLabel(result) || '연동됨';
  }
  const raw = String(result.subscriptionLabel || result.subscription || '').trim();
  if (!raw || /^unknown$/i.test(raw)) return '연동됨';
  if (raw === 'pro') return 'Pro 구독자 무제한';
  if (raw === 'free') return '무료 사용자';
  return raw;
}

function setQueueStopRequested(value) {
  queueStopRequested = value === true;
  try { window.__publishQueueStopRequested = queueStopRequested; } catch {}
}

function isQueueStopRequested() {
  try {
    return queueStopRequested === true || window.__publishQueueStopRequested === true;
  } catch {
    return queueStopRequested === true;
  }
}

function updateQueueStopUi(stopping = isQueueStopRequested()) {
  const btn = document.getElementById('pqrStopBtn');
  if (!btn) return;
  const running = !!(window.__queueRunning || window.__queueProgressActive);
  btn.style.display = running || stopping ? 'inline-flex' : 'none';
  btn.disabled = stopping;
  btn.style.opacity = stopping ? '0.75' : '1';
  btn.style.cursor = stopping ? 'wait' : 'pointer';
  btn.textContent = stopping
    ? '\uc911\uc9c0 \uc694\uccad\ub428'
    : '\u23f9 \uc5f0\uc18d\ubc1c\ud589 \uc911\uc9c0';
  const progressText = document.getElementById('pqrProgressText');
  if (stopping && progressText) {
    progressText.textContent = '\uc911\uc9c0 \uc694\uccad\ub428 - \ud604\uc7ac \uc791\uc5c5 \uc815\ub9ac \uc911';
  }
}

function resetQueueStopRequest() {
  setQueueStopRequested(false);
  try { window.__publishQueueStopInfo = null; } catch {}
  updateQueueStopUi(false);
}

/** @param {string} [source] 'stop-button' | 'mini-bar-button' | 'api' — recorded so the summary can say who stopped it */
function requestQueueStop(source) {
  const running = !!(window.__queueRunning || window.__queueProgressActive);
  if (!running) return false;
  try {
    // Keep the first request: a second click must not rewrite who stopped the queue.
    if (!window.__publishQueueStopInfo) {
      window.__publishQueueStopInfo = { source: typeof source === 'string' ? source : 'api', at: Date.now() };
    }
  } catch {}
  setQueueStopRequested(true);
  updateQueueStopUi(true);
  try { window.electronAPI?.cancelTask?.(); } catch {}
  try { window.blogger?.cancelTask?.(); } catch {}
  try { window.dispatchEvent(new CustomEvent('bgpt:queue-stop-requested')); } catch {}
  return true;
}

function createQueueStopSignal(delayMs = 1200) {
  let cleanup = () => {};
  let resolved = false;
  const promise = new Promise((resolve) => {
    const resolveStopped = () => {
      if (resolved) return;
      resolved = true;
      cleanup();
      setTimeout(() => resolve({ stopped: true }), Math.max(0, delayMs));
    };
    cleanup = () => {
      try { window.removeEventListener('bgpt:queue-stop-requested', resolveStopped); } catch {}
    };
    try { window.addEventListener('bgpt:queue-stop-requested', resolveStopped, { once: true }); } catch {}
    if (isQueueStopRequested()) resolveStopped();
  });
  return { promise, cleanup };
}

async function sleepQueueInterval(waitMs, runModal) {
  const total = Math.max(0, Number(waitMs) || 0);
  const startedAt = Date.now();
  while (Date.now() - startedAt < total) {
    if (isQueueStopRequested()) {
      runModal?.log?.('\uc911\uc9c0 \uc694\uccad\uc73c\ub85c \ub300\uae30\ub97c \uc885\ub8cc\ud569\ub2c8\ub2e4.');
      return false;
    }
    const remaining = total - (Date.now() - startedAt);
    await new Promise(resolve => setTimeout(resolve, Math.min(1000, Math.max(0, remaining))));
  }
  return !isQueueStopRequested();
}

function readQueueJsonStorage(key, fallback = '') {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return localStorage.getItem(key) || fallback;
  }
}

/**
 * 💎 v3.8.733 — 제미나이를 코덱스로 둔갑시키지 않는다.
 *
 * 사장님: "제미나이 cli도 넣을수있게해주시구요"
 * 제미나이는 v3.8.608/612 에서 환경설정·배지·실행경로에 이미 들어갔는데,
 * 이 파일을 포함한 일곱 군데가 `=== 'claude' ? 'claude' : 'codex'` 로 접고 있었다.
 * 골라도 연속발행 화면에선 코덱스로 읽혀 라벨·준비확인이 엉뚱한 CLI 를 가리켰다.
 */
const QUEUE_AGENT_PROVIDERS = ['codex', 'claude', 'gemini', 'muse-code'];
const QUEUE_AGENT_LABELS = { codex: 'Codex', claude: 'Claude Code', gemini: 'Antigravity CLI', 'muse-code': 'Muse Code' };

function normalizeQueueAgentProvider(value) {
  const raw = String(value || '').trim().toLowerCase();
  return QUEUE_AGENT_PROVIDERS.includes(raw) ? raw : 'codex';
}

function getQueueAgentImageMode() {
  if (typeof window !== 'undefined' && typeof window.getAgentImageSettingsMode === 'function') {
    return window.getAgentImageSettingsMode();
  }
  const executionMode = readQueueJsonStorage('leadernamExecutionMode', 'api') === 'agent' ? 'agent' : 'api';
  const provider = normalizeQueueAgentProvider(readQueueJsonStorage('leadernamActiveAgentProvider', 'codex'));
  return {
    executionMode,
    provider,
    isAgentMode: executionMode === 'agent',
    codexImageManaged: false,
    agentUsesImageApi: executionMode === 'agent',
    claudeNeedsImageEngine: executionMode === 'agent',
  };
}

function isQueueAgentMode() {
  return getQueueAgentImageMode().isAgentMode === true;
}

async function verifyQueueAgentExecutionReadiness(runModal, enabled = []) {
  if (!isQueueAgentMode()) return { ok: true };

  const provider = normalizeQueueAgentProvider(getQueueAgentImageMode().provider);
  const label = QUEUE_AGENT_LABELS[provider];
  const imageEngines = [...new Set(enabled.flatMap((item) => {
    const h2Mode = String(item?.h2ImageMode || '').toLowerCase();
    return [
      item?.thumb,
      ...(h2Mode === 'none' || h2Mode === 'thumbnail-only' ? [] : [item?.h2ImageSource]),
    ];
  }).filter(Boolean))];
  const platforms = [...new Set(enabled.map((item) => item?.platform).filter(Boolean))];
  runModal.log(`${label} Agent · 이미지 엔진 · 발행 플랫폼 실제 연동 확인 중...`);
  if (typeof window.verifyAgentExecutionReadiness !== 'function') {
    return {
      ok: false,
      error: 'Agent 실행 준비 모듈을 아직 준비하지 못했습니다. 앱을 다시 실행한 뒤 시도해주세요.',
    };
  }

  try {
    const result = await window.verifyAgentExecutionReadiness({
      showStatus: false,
      imageEngines,
      platforms,
    });
    if (!result?.ready) {
      const blocked = Array.isArray(result?.checks)
        ? result.checks.filter((check) => !check.ready).map((check) => `${check.label}: ${check.detail}`).join(' / ')
        : '';
      return {
        ok: false,
        error: blocked || result?.message || result?.error || `${label} 실행 준비를 확인하지 못했습니다.`,
      };
    }
    runModal.log(`${label} Agent 실행 준비 확인 완료`);
    return { ok: true, result };
  } catch (error) {
    return {
      ok: false,
      error: error?.message || String(error || `${label} 로그인 세션 확인 실패`),
    };
  }
}

async function verifyQueueDropshotReadiness(runModal, enabled = []) {
  const usesDropshot = enabled.some((item) => item?.thumb === 'dropshot-nanobanana-pro' || item?.h2ImageSource === 'dropshot-nanobanana-pro');
  if (!usesDropshot || isQueueAgentMode()) return { ok: true };
  runModal.log('Dropshot 로그인과 실제 생성 버튼을 확인 중...');
  if (typeof window.verifyDropshotGenerationReady !== 'function') {
    return { ok: false, error: 'Dropshot 준비 확인 모듈을 찾지 못했습니다. 앱을 다시 실행해주세요.' };
  }
  try {
    // 주의: publishContext를 넘기지 않는 것은 의도된 정책이다 (free-trial-ui-policy.test.ts가 고정).
    //   무료체험 발행 권한이 대기열 경로로 상속되지 않도록 큐 프리플라이트는 엄격 모드를 유지한다.
    const result = await window.verifyDropshotGenerationReady({ force: true });
    if (!result?.ready) {
      return { ok: false, error: result?.message || 'Dropshot 로그인 또는 생성 연동이 필요합니다.' };
    }
    runModal.log(`Dropshot 실행 준비 확인: ${getDropshotQueueLoginLabel(result)}`);
    return { ok: true, result };
  } catch (error) {
    return { ok: false, error: error?.message || String(error || 'Dropshot 준비 확인 실패') };
  }
}

function isQueueCodexImageManaged() {
  return false;
}

function persistQueue() {
  try {
    localStorage.setItem(PUBLISH_QUEUE_STORAGE_KEY, JSON.stringify(STATE.keywords || []));
  } catch (e) {
    console.warn('[QUEUE] persist failed:', e);
  }
}

function restoreQueue() {
  if (STATE.hydrated) return;
  STATE.hydrated = true;
  try {
    const raw = localStorage.getItem(PUBLISH_QUEUE_STORAGE_KEY);
    if (!raw) return;
    const items = JSON.parse(raw);
    if (!Array.isArray(items)) return;
    STATE.keywords = items
      .filter(item => item && String(item.keyword || '').trim())
      .map(item => applySnapshotToItem({ enabled: true, ...item }, item.settingsSnapshot || undefined));
  } catch (e) {
    console.warn('[QUEUE] restore failed:', e);
  }
}

function getKeywordsFromTextarea() {
  const ta = document.getElementById('keywordInput');
  if (!ta) return [];
  return String(ta.value || '')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(s => s.length > 0);
}

function getLinesFromTextarea(id) {
  const el = document.getElementById(id);
  if (!el) return [];
  return String(el.value || '')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);
}

function isHttpUrl(value) {
  return /^https?:\/\/\S+/i.test(String(value || '').trim());
}

function getReferenceUrls() {
  return getLinesFromTextarea('referenceUrl').filter(isHttpUrl);
}

function getSingleInputMode() {
  try { return localStorage.getItem('singleInputMode') || 'keyword'; }
  catch { return 'keyword'; }
}

function labelFromUrl(url, index) {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/+$/, '').split('/').filter(Boolean).pop() || u.hostname;
    return `URL ${index + 1}: ${u.hostname}${path && path !== u.hostname ? `/${path}` : ''}`;
  } catch {
    return `URL ${index + 1}`;
  }
}

function hostFromUrl(url) {
  try { return new URL(url).hostname; }
  catch { return String(url || '').slice(0, 42); }
}

function getQueueInputEntries() {
  const inputMode = getSingleInputMode();
  const keywords = getKeywordsFromTextarea();
  const referenceUrls = getReferenceUrls();

  if (inputMode === 'url') {
    return referenceUrls.map((url, index) => ({
      keyword: labelFromUrl(url, index),
      contentUrl: url,
      sourceUrl: url,
      urlBased: true,
    }));
  }

  /**
   * v3.8.433 — 쇼핑모드 연속발행: 제휴 링크도 줄 단위로 나눠 담는다.
   *
   * 사용자 요구: "쇼핑모드도 줄바꿈하면 연속으로 발행이가능하게끔해주고"
   *
   * 그동안 대기열 항목은 키워드·참고URL만 담고 **제휴 링크를 안 담았다.**
   * 그래서 쇼핑모드로 대기열에 넣어도 상품 링크가 없어 파이프라인이 돌 재료가
   * 없었다(상품명·가격·후기·고지문 전부 링크에서 나온다).
   * 참고URL 과 같은 방식으로 **키워드 n번째 ↔ 링크 n번째**로 짝지어 준다.
   * 링크가 하나뿐이면 모든 키워드가 그 링크를 쓴다(같은 상품으로 여러 각도의 글).
   */
  const affiliateLines = String(document.getElementById('affiliateLinks')?.value || '')
    .split(/[\n,]+/).map(s => s.trim()).filter(s => /^https?:\/\//i.test(s));

  return keywords.map((rawKeyword, index) => {
    const keywordIsUrl = isHttpUrl(rawKeyword);
    const contentUrl = referenceUrls[index] || (keywordIsUrl ? rawKeyword : '');
    const affiliateLink = affiliateLines.length === 1
      ? affiliateLines[0]
      : (affiliateLines[index] || '');
    return {
      keyword: keywordIsUrl ? labelFromUrl(rawKeyword, index) : rawKeyword,
      contentUrl,
      sourceUrl: contentUrl,
      affiliateLink,
      // 키워드 칸에 URL을 붙여넣은 경우도 주제가 아니라 URL이 원본이다.
      urlBased: keywordIsUrl,
    };
  });
}

/**
 * 이 큐 항목이 'URL로 생성' 항목인지 — keyword 필드가 진짜 주제가 아니라 URL 표시용 라벨인 경우.
 *
 * URL 모드 항목의 keyword는 labelFromUrl()이 만든 "URL 1: host/path" 라벨이다.
 * 이 라벨이 payload.topic으로 백엔드에 넘어가면 라벨을 주제로 삼아 글을 써버리므로
 * urlBasedGeneration 플래그를 세워 백엔드가 URL 본문에서 주제를 추출하게 해야 한다.
 * urlBased 플래그가 없는 기존 저장 항목(localStorage)도 라벨 형태로 판별한다.
 */
function isUrlBasedQueueItem(item) {
  if (!item) return false;
  if (item.urlBased === true) return true;
  const sourceUrl = item.contentUrl || item.sourceUrl || '';
  if (!sourceUrl) return false;
  const keyword = String(item.keyword || '').trim();
  return /^URL \d+(:|$)/.test(keyword) || isHttpUrl(keyword);
}

function ensureBadgePlacement() {
  const badge = document.getElementById('publishQueueBadge');
  if (!badge) return;
  const keywordBlock = document.getElementById('keywordInputBlock');
  const referenceBlock = document.getElementById('referenceUrlBlock');
  const shouldLiveWithUrls = getCurrentMode() === 'bulk' && getSingleInputMode() === 'url' && referenceBlock;
  const target = shouldLiveWithUrls ? referenceBlock : keywordBlock;
  if (target && badge.parentElement !== target) {
    target.appendChild(badge);
  }
}

function getCurrentMode() {
  const btn = document.querySelector('[data-publish-mode][aria-selected="true"]');
  return btn?.dataset?.publishMode || 'single';
}

function normalizeIntervalMode(mode) {
  const raw = String(mode || '').toLowerCase();
  if (raw === 'hours' || raw === 'random') return raw;
  return 'minutes';
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampIntervalValue(mode, value) {
  const normalized = normalizeIntervalMode(mode);
  if (normalized === 'hours') return clampNumber(value, 1, 72, 1);
  if (normalized === 'random') return PUBLISH_QUEUE_DEFAULT_INTERVAL.value;
  return clampNumber(value, PUBLISH_QUEUE_MIN_INPUT_MINUTES, 1440, PUBLISH_QUEUE_MIN_MINUTES);
}

function fixedIntervalToMinutes(mode, value) {
  const normalized = normalizeIntervalMode(mode);
  const fixed = clampIntervalValue(normalized, value);
  if (normalized === 'hours') return fixed * 60;
  return fixed;
}

function readQueueIntervalSetting() {
  try {
    const raw = localStorage.getItem(PUBLISH_QUEUE_INTERVAL_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      const mode = normalizeIntervalMode(parsed?.mode);
      return { mode, value: clampIntervalValue(mode, parsed?.value) };
    }
  } catch (e) {
    console.warn('[QUEUE] interval restore failed:', e);
  }

  const mainInput = document.getElementById('publishIntervalMinutes');
  if (mainInput) {
    const minutes = clampIntervalValue('minutes', mainInput.value);
    return { mode: 'minutes', value: minutes };
  }
  return { ...PUBLISH_QUEUE_DEFAULT_INTERVAL };
}

function persistQueueInterval(mode, value, options = {}) {
  const normalized = normalizeIntervalMode(mode);
  const fixedValue = clampIntervalValue(normalized, value);
  const next = { mode: normalized, value: fixedValue };
  try {
    localStorage.setItem(PUBLISH_QUEUE_INTERVAL_STORAGE_KEY, JSON.stringify(next));
  } catch (e) {
    console.warn('[QUEUE] interval persist failed:', e);
  }

  const mainInput = document.getElementById('publishIntervalMinutes');
  if (mainInput && options.syncMain !== false && normalized !== 'random') {
    mainInput.value = String(fixedIntervalToMinutes(normalized, fixedValue));
  }
  return next;
}

function bindMainIntervalControl() {
  const input = document.getElementById('publishIntervalMinutes');
  if (!input || input.dataset.publishQueueIntervalBound === '1') return;
  input.dataset.publishQueueIntervalBound = '1';
  input.min = String(PUBLISH_QUEUE_MIN_INPUT_MINUTES); // v3.8.545: 예약발행 발행 간격은 1분까지 허용
  input.step = '1';
  input.max = input.max || '1440';

  const restored = readQueueIntervalSetting();
  if (restored.mode !== 'random') input.value = String(fixedIntervalToMinutes(restored.mode, restored.value));

  const syncFromMain = () => {
    const minutes = clampIntervalValue('minutes', input.value);
    input.value = String(minutes);
    persistQueueInterval('minutes', minutes, { syncMain: false });
    if (STATE.isOpen) {
      const modeEl = document.getElementById('pq-interval-mode');
      const valueEl = document.getElementById('pq-interval-value');
      if (modeEl) modeEl.value = 'minutes';
      if (valueEl) valueEl.value = String(minutes);
      syncIntervalControl({ persist: false });
    }
  };

  input.addEventListener('input', syncFromMain);
  input.addEventListener('change', syncFromMain);
  input.addEventListener('blur', syncFromMain);
}

// v3.8.117: 연속발행 모드 활성 시 메인 5개 탭 (콘텐츠/이미지/발행/초안/카테고리) 숨김
//   사용자 요청: "연속발행 모드에서는 숨겨주고 대기열에서 전부 가능하게"
//
// v3.8.433 — **탭 선택만으로는 잠그지 않는다.**
//   사용자 보고: "연속발행모드일때는 상세설정이 비활성화되던데 이러면 대기열
//     추가하기전에 세팅을 하고 추가할수가없자나 그리고 쇼핑모드도 사용못하게된다고"
//   맞는 지적이다. 대기열은 "설정을 정해서 담는" 곳인데, 담기 전에 설정을
//   막아버리면 콘텐츠 모드(쇼핑 포함)·이미지 엔진을 고를 방법이 없었다.
//   잠금은 **실제로 발행이 도는 중**에만 건다 — 그때는 중간에 바꾸면 혼란스럽다.
function togglePostingSettingsForQueue() {
  try {
    const queueActive = window.__queueRunning === true
      || window.__queueProgressActive === true;
    const tabBar = document.querySelector('.posting-settings-tab-bar');
    const settingsArea = tabBar?.closest('.posting-settings-area') || tabBar?.parentElement;
    if (!settingsArea) return;
    let banner = document.getElementById('queue-active-banner');
    if (queueActive) {
      settingsArea.style.opacity = '0.25';
      settingsArea.style.pointerEvents = 'none';
      settingsArea.style.userSelect = 'none';
      if (!banner) {
        banner = document.createElement('div');
        banner.id = 'queue-active-banner';
        banner.style.cssText = 'margin:10px 0;padding:12px 16px;background:linear-gradient(135deg,rgba(99,102,241,0.18),rgba(139,92,246,0.18));border:1px solid rgba(139,92,246,0.55);border-radius:12px;color:#c7d2fe;font-size:13px;font-weight:700;display:flex;align-items:center;gap:10px;';
        banner.innerHTML = '⚡ <strong>연속발행 진행 중</strong> — 발행이 도는 동안에는 설정을 바꿀 수 없습니다. 끝나면 다시 열립니다.';
        settingsArea.parentElement?.insertBefore(banner, settingsArea);
      }
    } else {
      settingsArea.style.opacity = '';
      settingsArea.style.pointerEvents = '';
      settingsArea.style.userSelect = '';
      banner?.remove();
    }
  } catch (e) {
    console.warn('[QUEUE-TOGGLE] failed:', e?.message);
  }
}

function syncBadge() {
  restoreQueue();
  bindMainIntervalControl();
  togglePostingSettingsForQueue();
  const badge = document.getElementById('publishQueueBadge');
  const countEl = document.getElementById('publishQueueCount');
  const currentCountEl = document.getElementById('publishQueueCurrentCount');
  const savedCountEl = document.getElementById('publishQueueSavedCount');
  const actionButtons = document.getElementById('publishQueueActionButtons');
  const publishBtn = document.getElementById('publishBtn');
  const settingsBtn = document.getElementById('postingSettingsToggleBtn');
  const singleHint = document.getElementById('singleModeHint');
  const bulkHint = document.getElementById('bulkModeHint');
  if (!badge) return;

  ensureBadgePlacement();

  const mode = getCurrentMode();
  const list = getQueueInputEntries();
  const savedCount = STATE.keywords.length;

  if (currentCountEl) currentCountEl.textContent = String(list.length);
  if (savedCountEl) savedCountEl.textContent = String(savedCount);
  if (countEl) countEl.textContent = String(savedCount);

  if (mode === 'bulk') {
    // 연속 발행 서브탭 — 큐 패널 항상 표시
    badge.style.display = 'flex';
    if (actionButtons) actionButtons.style.display = 'flex';
    if (publishBtn) publishBtn.style.display = 'none';
    if (settingsBtn) settingsBtn.style.display = 'none';
    if (singleHint) singleHint.style.display = 'none';
    if (bulkHint) bulkHint.style.display = 'inline-block';
  } else {
    // 단일 발행 서브탭 — 큐 패널 숨김
    badge.style.display = 'none';
    if (actionButtons) actionButtons.style.display = 'none';
    if (publishBtn) publishBtn.style.display = '';
    if (settingsBtn) settingsBtn.style.display = '';
    if (singleHint) singleHint.style.display = 'block';
    if (bulkHint) bulkHint.style.display = 'none';
  }
}

/** 서브탭 토글 — single ↔ bulk */
function bindPublishModeTabs() {
  const tabs = document.querySelectorAll('[data-publish-mode]');
  if (!tabs.length) return;
  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      const mode = tab.dataset.publishMode;
      tabs.forEach(t => {
        const isActive = t === tab;
        t.setAttribute('aria-selected', String(isActive));
        if (isActive) {
          t.style.background = 'linear-gradient(135deg,#6366f1,#8b5cf6)';
          t.style.color = 'white';
          t.style.boxShadow = '0 4px 12px rgba(99,102,241,0.3)';
        } else {
          t.style.background = 'transparent';
          t.style.color = 'rgba(255,255,255,0.6)';
          t.style.boxShadow = 'none';
        }
      });
      syncBadge();
      // 연속 발행 모드 진입 시 키워드 1개만 있으면 안내
      if (mode === 'bulk') {
        const list = getKeywordsFromTextarea();
        if (list.length < 2) {
          const ta = document.getElementById('keywordInput');
          if (ta && !ta.value.includes('\n')) {
            ta.placeholder = '예: 블로그 수익화 방법\nAI 마케팅 전략\n부수입 만들기';
            ta.focus();
          }
        }
      }
    });
  });
}

// ════════════════════════════════════════════
// 모달 빌드
// ════════════════════════════════════════════

const QUEUE_LABELS = {
  contentMode: {
    external: 'SEO 외부링크',
    internal: '내부링크',
    adsense: '애드센스',
    paraphrasing: '페러프레이징',
    shopping: '쇼핑',
    discover: '구글 디스커버',   // v3.8.524: 없어서 큐 카드에 영문 "discover" 로 떴다
  },
  thumb: {
    nanobanana: '나노바나나',
    'muse-code-image': 'Muse Code 구독 이미지',
    'muse-image': 'Muse 이미지',
    nanobanana3: '나노바나나 3',
    nanobanana2: '나노바나나 2.1',
    nanobananapro: '나노바나나 Pro',
    'dropshot-nanobanana-pro': '리더스 무제한',
    'genspark-image': '젠스파크',
    'codex-image': 'Codex 구독',
    gptimage1: 'GPT 이미지 1',
    gptimage2: '덕트테이프',
    gptimage25flare: 'GPT 이미지 2.5 플레어',
    gptimage25sunburst: 'GPT 이미지 2.5 선버스트',
    prodia: 'Prodia',
    deepinfra: 'DeepInfra',
    leonardo: 'Leonardo',
    flow: 'Flow',
    crawled: 'URL 수집',
    none: '없음',
  },
  cta: {
    auto: '자동',
    manual: '수동',
    none: '없음',
  },
  platform: {
    wordpress: 'WordPress',
    blogspot: 'Blogspot',
    blogger: 'Blogspot',
    tistory: 'Tistory',
  },
  postingMode: {
    publish: '즉시 발행',
    draft: '임시 발행',
    schedule: '예약 발행',
  },
  h2ImageMode: {
    all: '전체',
    odd: '홀수만',
    even: '짝수만',
    'thumbnail-only': '썸네일만',
    none: '이미지 없음',
  },
};

function labelOf(group, value, fallback = '-') {
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  return QUEUE_LABELS[group]?.[raw] || raw;
}

function getRadioValue(name, fallback = '') {
  return document.querySelector(`input[name="${name}"]:checked`)?.value || fallback;
}

function getSelectValue(id, fallback = '') {
  return document.getElementById(id)?.value || fallback;
}

function normalizeThumbEngine(value) {
  const raw = String(value || '').trim();
  if (!raw || raw === 'auto') return 'codex-image';
  if (raw === 'imagefx') return 'flow';
  return raw;
}

function normalizeH2ImageMode(value) {
  const raw = String(value || '').trim().toLowerCase().replace(/_/g, '-');
  if (raw === 'odd-only') return 'odd';
  if (raw === 'even-only') return 'even';
  if (raw === 'thumbnail' || raw === 'thumbnailonly') return 'thumbnail-only';
  if (['all', 'odd', 'even', 'thumbnail-only', 'none'].includes(raw)) return raw;
  return 'all';
}

function synchronizeQueueItemImageMode(item, modeValue) {
  const mode = normalizeH2ImageMode(modeValue);
  if (item.thumb && item.thumb !== 'none') item.lastActiveThumb = normalizeThumbEngine(item.thumb);
  if (item.h2ImageSource && item.h2ImageSource !== 'none') item.lastActiveH2ImageSource = normalizeThumbEngine(item.h2ImageSource);
  item.h2ImageMode = mode;

  if (mode === 'none') {
    item.thumb = 'none';
    item.h2ImageSource = 'none';
  } else if (mode === 'thumbnail-only') {
    if (!item.thumb || item.thumb === 'none') item.thumb = item.lastActiveThumb || 'codex-image';
    item.h2ImageSource = 'none';
  } else {
    if (!item.thumb || item.thumb === 'none') item.thumb = item.lastActiveThumb || 'codex-image';
    if (!item.h2ImageSource || item.h2ImageSource === 'none') item.h2ImageSource = item.lastActiveH2ImageSource || item.thumb || 'codex-image';
  }
}

const PQ_INTERVAL_FLOORS = {
  general: PUBLISH_QUEUE_MIN_MINUTES * 60 * 1000,
  slow: 7 * 60 * 1000,
  browser: 8 * 60 * 1000,
  // v3.8.420: 사용자 요청 — "쇼핑모드는 발행간격을 최소10분이상으로 두개해줘".
  //   쇼핑 글은 쿠팡 상품 조회·후기 크롤링·이미지 8장(상품 기반 i2i)까지 겹쳐 다른
  //   모드보다 API 호출이 훨씬 많다 — 짧은 간격은 쿠팡/이미지 엔진 레이트리밋에
  //   더 쉽게 걸린다. 다른 플로어(이미지 엔진 기준)와 별개로 콘텐츠 모드 자체에 거는
  //   바닥값이라 항상 최대값(Math.max)으로 합쳐진다 — 쇼핑 + 브라우저 이미지 엔진이면
  //   그중 더 큰 10분이 적용된다.
  shopping: 10 * 60 * 1000,
};

function classifyQueueImageEngine(engine) {
  const raw = String(engine || '').trim().toLowerCase();
  if (!raw || raw === 'none' || raw === 'skip' || raw === 'crawled') return 'general';
  if (/(dropshot|imagefx|image-fx|\bflow\b|labs-flow|labsflow|googleflow|browser|playwright)/i.test(raw)) return 'browser';
  if (/(nanobanana|nano-banana|gptimage|gpt-image|deepinfra|leonardo|gemini.*image)/i.test(raw)) return 'slow';
  return 'general';
}

function getQueueItemMinIntervalMs(item) {
  const h2Mode = normalizeH2ImageMode(item?.h2ImageMode || 'all');
  const engines = h2Mode === 'none'
    ? []
    : h2Mode === 'thumbnail-only'
      ? [item?.thumb]
      : [item?.thumb, item?.h2ImageSource || item?.thumb];
  const classes = engines.map(classifyQueueImageEngine);
  const engineFloor = classes.includes('browser') ? PQ_INTERVAL_FLOORS.browser
    : classes.includes('slow') ? PQ_INTERVAL_FLOORS.slow
    : PQ_INTERVAL_FLOORS.general;
  const modeFloor = item?.mode === 'shopping' ? PQ_INTERVAL_FLOORS.shopping : 0;
  return Math.max(engineFloor, modeFloor);
}

function getQueueMinPublishIntervalMs(items) {
  const list = (items && items.length ? items : STATE.keywords).filter(item => item && item.enabled !== false);
  if (list.length === 0) return PQ_INTERVAL_FLOORS.general;
  return Math.max(PQ_INTERVAL_FLOORS.general, ...list.map(getQueueItemMinIntervalMs));
}

function getQueueIntervalReason(items) {
  const list = (items && items.length ? items : STATE.keywords).filter(item => item && item.enabled !== false);
  const minMs = getQueueMinPublishIntervalMs(list);
  const hasShopping = list.some(item => item?.mode === 'shopping');
  if (hasShopping && minMs >= PQ_INTERVAL_FLOORS.shopping) return '쇼핑모드 포함: 최소 10분';
  if (minMs >= PQ_INTERVAL_FLOORS.browser) return '브라우저 이미지 엔진 감지: 최소 8분';
  if (minMs >= PQ_INTERVAL_FLOORS.slow) return '이미지 생성 엔진 기준: 최소 7분';
  return '연속발행 최소 간격: 7분';
}

function getCurrentH2ImageSource() {
  return normalizeThumbEngine(
    getSelectValue('h2ImageSource')
    || document.querySelector('input[name="h2ImageSource"]:checked')?.value
    || getSelectValue('thumbnailType')
    || 'codex-image'
  );
}

function getCurrentH2ImageMode() {
  const direct = getSelectValue('h2ImageMode');
  const swPolicy = document.querySelector('input[name="swImagePolicy"]:checked')?.value || '';
  return normalizeH2ImageMode(direct || swPolicy || 'all');
}

function getCurrentCtaMode() {
  return getRadioValue('ctaMode') || getSelectValue('scheduleCtaMode') || 'auto';
}

function normalizeManualCta(cta) {
  const raw = cta || {};
  return {
    url: String(raw.url || '').trim(),
    text: String(raw.text || raw.title || '').trim(),
    hook: String(raw.hook || '').trim(),
  };
}

function getCurrentManualQueueCta() {
  try {
    const fromGetter = typeof window.getManualCtas === 'function' ? window.getManualCtas() : null;
    if (Array.isArray(fromGetter)) {
      const found = fromGetter.find(cta => cta && cta.url);
      if (found) return normalizeManualCta(found);
    }
  } catch (e) {
    console.warn('[QUEUE] manual CTA getter failed:', e);
  }

  try {
    const appState = typeof getAppState === 'function' ? getAppState() : null;
    const list = appState?.manualCtasData || [];
    if (Array.isArray(list)) {
      const found = list.find(cta => cta && cta.url);
      if (found) return normalizeManualCta(found);
    }
  } catch (e) {
    console.warn('[QUEUE] manual CTA state failed:', e);
  }

  return { url: '', text: '', hook: '' };
}

function getItemManualCta(item) {
  if (!item) return { url: '', text: '', hook: '' };
  if (!item.manualCta && item.customCta) item.manualCta = item.customCta;
  item.manualCta = normalizeManualCta(item.manualCta || {});
  return item.manualCta;
}

function getActivePreGeneratedImagesForQueue() {
  try {
    const images = Array.isArray(window.__preGeneratedImagesForArticle)
      ? window.__preGeneratedImagesForArticle
      : [];
    return images
      .filter(img => img && Number(img.h2Index) > 0 && typeof img.dataUrl === 'string' && img.dataUrl.startsWith('data:image/'))
      .map(img => ({
        h2Index: Number(img.h2Index),
        h2Title: img.h2Title || '',
        dataUrl: img.dataUrl,
        prompt: img.prompt || '',
      }));
  } catch {
    return [];
  }
}

function getActivePreGeneratedThumbnailForQueue() {
  const thumbnail = window.__preGeneratedThumbnailForArticle;
  if (!thumbnail || typeof thumbnail.dataUrl !== 'string' || !thumbnail.dataUrl.startsWith('data:image/')) return null;
  return {
    dataUrl: thumbnail.dataUrl,
    prompt: thumbnail.prompt || '',
  };
}

function getActivePreGeneratedImageCount() {
  return getActivePreGeneratedImagesForQueue().length + (getActivePreGeneratedThumbnailForQueue() ? 1 : 0);
}

function refreshQueueFolderImagesBadge() {
  const count = getActivePreGeneratedImageCount();
  const badge = document.getElementById('pq-folder-images-count');
  const hint = document.getElementById('pq-folder-images-hint');
  const clearBtn = document.getElementById('pq-folder-images-clear');
  if (badge) {
    badge.textContent = count > 0
      ? `현재 ${count}장 썸네일·H2 매핑 적용 중`
      : '현재 적용된 내 폴더 이미지 없음';
    badge.style.color = count > 0 ? '#86efac' : 'rgba(226,232,240,0.66)';
  }
  if (hint) {
    hint.textContent = count > 0
      ? '연속발행 각 글의 같은 H2 번호에 이 매핑을 재사용합니다. 매핑되지 않은 H2는 기존 이미지 설정대로 생성됩니다.'
      : '폴더 이미지를 고른 뒤 H2 번호별로 배치하면 발행 시 API 이미지 생성 없이 그대로 사용합니다.';
  }
  if (clearBtn) clearBtn.disabled = count === 0;
}

async function openQueueFolderImagesModal() {
  if (typeof window.openFolderImagesForArticleModal !== 'function') {
    alert('내 폴더 이미지 배치 기능이 아직 로드되지 않았습니다. 앱을 새로고침한 뒤 다시 시도해주세요.');
    return;
  }
  await window.openFolderImagesForArticleModal();
  setTimeout(refreshQueueFolderImagesBadge, 120);
}

function clearQueueFolderImages() {
  if (getActivePreGeneratedImageCount() === 0) return;
  if (!confirm('연속발행에 적용 중인 내 폴더 이미지 매핑을 초기화할까요?')) return;
  window.__preGeneratedImagesForArticle = [];
  window.__preGeneratedThumbnailForArticle = null;
  window.__preGeneratedMappingMode = 'auto';
  window.__folderImageH2Titles = [];
  window.__folderImageHeadingTopic = '';
  window.refreshPreGeneratedBadge?.();
  refreshQueueFolderImagesBadge();
  try {
    window.dispatchEvent(new CustomEvent('leadernam:preGeneratedImagesChanged', {
      detail: { source: 'publish-queue-clear', count: 0 },
    }));
  } catch {}
}

function ensureQueueFolderImagePanel() {
  const h2Mode = document.getElementById('pq-bulk-h2-mode');
  const anchor = h2Mode?.closest('label');
  if (!anchor || document.getElementById('pq-folder-images-panel')) return;
  const panel = document.createElement('div');
  panel.id = 'pq-folder-images-panel';
  panel.className = 'pq-folder-panel';
  panel.innerHTML = `
    <div class="pq-folder-panel-title">
      <span>내 폴더 이미지 H2 배치</span>
      <span id="pq-folder-images-count">현재 적용된 내 폴더 이미지 없음</span>
    </div>
    <p id="pq-folder-images-hint">폴더 이미지를 고른 뒤 H2 번호별로 배치하면 발행 시 API 이미지 생성 없이 그대로 사용합니다.</p>
    <div class="pq-folder-panel-actions">
      <button type="button" id="pq-folder-images-btn" class="pq-btn" style="background:linear-gradient(135deg,#16a34a,#059669);border:1px solid rgba(134,239,172,0.35);min-height:34px;padding:7px 12px;font-size:12px;font-weight:900;">내 폴더 이미지 선택</button>
      <button type="button" id="pq-folder-images-clear" class="pq-btn" style="background:rgba(239,68,68,0.14);border:1px solid rgba(248,113,113,0.32);color:#fecaca;min-height:34px;padding:7px 12px;font-size:12px;font-weight:900;">초기화</button>
    </div>
  `;
  anchor.insertAdjacentElement('afterend', panel);
  document.getElementById('pq-folder-images-btn')?.addEventListener('click', openQueueFolderImagesModal);
  document.getElementById('pq-folder-images-clear')?.addEventListener('click', clearQueueFolderImages);
  refreshQueueFolderImagesBadge();
}

function ensureItemManualCta(item) {
  const current = getItemManualCta(item);
  if (!current.url && !current.text && !current.hook) {
    item.manualCta = getCurrentManualQueueCta();
  }
  return getItemManualCta(item);
}

function isManualCtaReady(cta) {
  return !!cta && isHttpUrl(cta.url);
}

function buildManualCtasForItem(item) {
  const cta = getItemManualCta(item);
  if (!isManualCtaReady(cta)) return undefined;
  const sectionCount = Number(item.sectionCount || getCurrentSectionCount() || 5);
  const lastIndex = Math.max(0, sectionCount - 1);
  const position = Math.max(0, Math.min(lastIndex, Math.floor(sectionCount * 0.65)));
  return {
    [position]: {
      url: cta.url,
      text: cta.text || '자세히 보기',
      hook: cta.hook || '필요한 내용을 바로 확인하세요',
    },
  };
}

function validateQueueManualCtas(items) {
  const invalid = (items || []).filter(item => {
    const mode = item.mode || 'external';
    if (mode === 'adsense' || item.ctaMode !== 'manual') return false;
    return !isManualCtaReady(getItemManualCta(item));
  });
  if (invalid.length === 0) return true;

  const preview = invalid.slice(0, 5)
    .map(item => `- ${item.keyword || '(키워드 없음)'}`)
    .join('\n');
  const extra = invalid.length > 5 ? `\n...외 ${invalid.length - 5}개` : '';
  alert(`커스텀 CTA 링크가 비어 있거나 URL 형식이 아닙니다.\n\n${preview}${extra}\n\n수동 CTA를 쓰려면 각 항목에 https://로 시작하는 링크를 넣어주세요.`);
  return false;
}

function getCurrentSectionCount() {
  const direct = Number(getSelectValue('sectionCount') || getSelectValue('h2Count') || 0);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const radio = Number(document.querySelector('input[name="sectionCount"]:checked')?.value || 0);
  if (Number.isFinite(radio) && radio > 0) return radio;
  return 5;
}

/** v3.8.770: in Agent mode the thumbnail text switch lives in the agent panel — keep that choice as the queue default. */
function isAgentThumbnailTextOff() {
  try {
    const mode = getQueueAgentImageMode();
    return !!(mode && mode.isAgentMode && mode.thumbnailTextIncluded === false);
  } catch { return false; }
}

function getCurrentQueueSnapshot() {
  const snapshot = buildScreenQueueSnapshot();
  // v3.8.770: Agent mode keeps the agent panel's thumbnail-text choice as the queue default
  if (isAgentThumbnailTextOff()) snapshot.thumbnailNoText = true;
  return snapshot;
}

function buildScreenQueueSnapshot() {
  const contentMode = getSelectValue('contentMode') || getSelectValue('scheduleContentMode') || 'external';
  const selectedThumbnailMode = normalizeThumbEngine(getSelectValue('thumbnailType') || getSelectValue('scheduleThumbnailMode') || 'codex-image');
  const selectedH2ImageSource = getCurrentH2ImageSource();
  const leonardoModel = document.getElementById('h2LeonardoModel')?.value
    || document.getElementById('thumbnailTypeLeonardoModel')?.value
    || document.getElementById('thumbnailLeonardoModel')?.value
    || 'seedream-4.5';
  const h2ImageMode = getCurrentH2ImageMode();
  const thumbnailMode = h2ImageMode === 'none' ? 'none' : selectedThumbnailMode;
  const h2ImageSource = (h2ImageMode === 'none' || h2ImageMode === 'thumbnail-only') ? 'none' : selectedH2ImageSource;
  const ctaMode = getCurrentCtaMode();
  const platform = getCurrentPublishPlatform();
  const postingMode = getCurrentPostingMode();
  const scheduleDate = getSelectValue('scheduleDateTime') || '';
  const urlImageSource = (document.getElementById('urlImageSource')?.value || '').trim();

  return {
    contentMode,
    thumbnailMode,
    h2ImageSource,
    leonardoModel,
    h2ImageMode,
    ctaMode,
    manualCta: ctaMode === 'manual' ? getCurrentManualQueueCta() : undefined,
    platform,
    postingMode,
    scheduleDate,
    sectionCount: getCurrentSectionCount(),
    /**
     * v3.8.506 — 제목 옵션은 posting.js 의 단일 소스에서 읽는다.
     * titleMode 셀렉트가 사라졌다. 여기서 따로 조립하면 또 새는 경로가 생긴다
     * (payload 3경로 함정 — 낡은 직접입력 제목이 큐로 새던 실제 사고).
     */
    titleMode: (window.__getTitleOptions?.() || {}).titleMode || 'auto',
    toneStyle: getSelectValue('toneStyle') || 'professional',
    factCheckMode: getSelectValue('factCheckMode') || 'auto',
    // v3.8.760: 젠스파크 정밀 리서치 — 대기열 추가 시점의 값을 항목에 고정
    gensparkResearch: !!document.getElementById('gensparkResearch')?.checked,
    useKeywordAsTitle: !!(window.__getTitleOptions?.() || {}).useKeywordAsTitle,
    keywordFront: !!(window.__getTitleOptions?.() || {}).keywordFront,
    // 🚫 v3.8.336: 썸네일 텍스트 미포함 — 대기열 추가 시점의 값을 항목에 고정
    thumbnailNoText: !!document.getElementById('thumbnailNoText')?.checked,
    // v3.8.770: heading-image text has no single-screen source — off until the card or the bulk bar turns it on
    h2TextIncluded: false,
    urlImageSource,
    urlAiCheck: !!document.getElementById('urlImageAiCheck')?.checked,
    urlAiFill: !!document.getElementById('urlImageAiFill')?.checked,
    urlThreshold: 60,
    folderImageCount: getActivePreGeneratedImageCount(),
    // v3.8.433: 쇼핑모드 연속발행 — 고른 제휴사를 대기열에도 그대로 물려준다
    //   ("한 글에 한 제휴사" 원칙이라 항목별이 아니라 스냅샷 단위로 잡는다)
    affiliateProvider: document.querySelector('input[name="affiliateProvider"]:checked')?.value || '',
    /**
     * 📝 v3.8.751 — 「이 글 요청사항」을 대기열에도 물려준다.
     *
     * 사장님: "연속발행모드에는 요청사항을 입력못하네요."
     * 맞다. 입력칸은 콘텐츠 탭 하나뿐이었고, 큐 항목은 그 값을 복사해 가지 않았다.
     * 이제 **대기열에 담는 순간** 화면의 요청사항이 항목에 복사되고, 그 뒤로는
     * 항목 카드의 칸이 진실이다(글마다 다르게 쓸 수 있다).
     */
    userRequest: (document.getElementById('userRequestNote')?.value || '').trim(),
  };
}

function cloneQueueSnapshot(snapshot) {
  const snap = snapshot || {};
  return {
    contentMode: snap.contentMode || 'external',
    affiliateProvider: snap.affiliateProvider || '',   // v3.8.433
    thumbnailMode: normalizeThumbEngine(snap.thumbnailMode || 'codex-image'),
    h2ImageSource: normalizeThumbEngine(snap.h2ImageSource || snap.thumbnailMode || 'codex-image'),
    leonardoModel: snap.leonardoModel || 'seedream-4.5',
    h2ImageMode: normalizeH2ImageMode(snap.h2ImageMode || 'all'),
    ctaMode: snap.ctaMode || 'auto',
    manualCta: normalizeManualCta(snap.manualCta),
    platform: normalizeQueuePlatform(snap.platform || 'wordpress'),   // v3.8.548
    postingMode: normalizePostingMode(snap.postingMode || 'publish'),
    scheduleDate: snap.scheduleDate || '',
    sectionCount: Number(snap.sectionCount || 5),
    titleMode: snap.titleMode || 'auto',
    toneStyle: snap.toneStyle || 'professional',
    factCheckMode: snap.factCheckMode || 'auto',
    gensparkResearch: !!snap.gensparkResearch,
    useKeywordAsTitle: !!snap.useKeywordAsTitle,
    keywordFront: !!snap.keywordFront,
    thumbnailNoText: !!snap.thumbnailNoText,
    h2TextIncluded: snap.h2TextIncluded === true,
    urlImageSource: snap.urlImageSource || '',
    urlAiCheck: !!snap.urlAiCheck,
    urlAiFill: !!snap.urlAiFill,
    urlThreshold: Number(snap.urlThreshold) || 60,
    folderImageCount: Number(snap.folderImageCount || getActivePreGeneratedImageCount() || 0),
    // v3.8.751: 요청사항은 글자 그대로 옮긴다 — 기본값이 없다(빈 값 = 요청 없음 = 예전 동작)
    userRequest: String(snap.userRequest || ''),
  };
}

function snapshotFromItem(item) {
  return cloneQueueSnapshot({
    contentMode: item.mode,
    thumbnailMode: item.thumb,
    h2ImageSource: item.h2ImageSource,
    leonardoModel: item.leonardoModel,
    h2ImageMode: item.h2ImageMode,
    ctaMode: item.ctaMode,
    manualCta: getItemManualCta(item),
    platform: item.platform,
    postingMode: item.postingMode,
    scheduleDate: item.scheduleDate,
    sectionCount: item.sectionCount,
    titleMode: item.titleMode,
    toneStyle: item.toneStyle,
    factCheckMode: item.factCheckMode,
    gensparkResearch: item.gensparkResearch,
    useKeywordAsTitle: item.useKeywordAsTitle,
    keywordFront: item.keywordFront,
    thumbnailNoText: item.thumbnailNoText,
    h2TextIncluded: item.h2TextIncluded,
    urlImageSource: item.url,
    urlAiCheck: item.urlAiCheck,
    urlAiFill: item.urlAiFill,
    urlThreshold: item.urlThreshold,
    folderImageCount: getActivePreGeneratedImageCount(),
    userRequest: item.userRequest,   // v3.8.751
  });
}

function touchItemSnapshot(item) {
  item.settingsSnapshot = snapshotFromItem(item);
  return item;
}

function applySnapshotToItem(item, snapshot, options = {}) {
  const snap = cloneQueueSnapshot(snapshot || item.settingsSnapshot || getCurrentQueueSnapshot());
  const force = options.force === true;
  if (force || !item.mode) item.mode = snap.contentMode;
  // v3.8.433: 제휴사는 스냅샷에서 상속한다. 항목별 링크(affiliateLink)는
  //   키워드마다 다르므로 여기서 덮어쓰지 않는다.
  if (force || !item.affiliateProvider) item.affiliateProvider = snap.affiliateProvider || '';
  if (force || !item.thumb) item.thumb = normalizeThumbEngine(snap.thumbnailMode);
  else item.thumb = normalizeThumbEngine(item.thumb);
  if (force || !item.h2ImageSource) item.h2ImageSource = normalizeThumbEngine(snap.h2ImageSource || item.thumb);
  else item.h2ImageSource = normalizeThumbEngine(item.h2ImageSource || item.thumb);
  if (force || !item.leonardoModel) item.leonardoModel = snap.leonardoModel || 'seedream-4.5';
  if (force || !item.h2ImageMode) item.h2ImageMode = normalizeH2ImageMode(snap.h2ImageMode);
  else item.h2ImageMode = normalizeH2ImageMode(item.h2ImageMode);
  delete item.agentImageManaged;
  delete item.imageManagedBy;
  if (force || !item.ctaMode) item.ctaMode = snap.ctaMode;
  if (item.mode === 'adsense') item.ctaMode = 'none';
  if (force) item.manualCta = normalizeManualCta(snap.manualCta);
  else if (item.manualCta || item.customCta) item.manualCta = normalizeManualCta(item.manualCta || item.customCta);
  else if (item.ctaMode === 'manual') item.manualCta = normalizeManualCta(snap.manualCta || getCurrentManualQueueCta());
  if (force || !item.platform) item.platform = normalizeQueuePlatform(snap.platform);
  else item.platform = normalizeQueuePlatform(item.platform);
  if (force || !item.postingMode) item.postingMode = normalizePostingMode(snap.postingMode);
  else item.postingMode = normalizePostingMode(item.postingMode);
  if (force || !item.scheduleDate) item.scheduleDate = snap.scheduleDate || '';
  if (force || !item.sectionCount) item.sectionCount = snap.sectionCount;
  if (force || !item.titleMode) item.titleMode = snap.titleMode;
  if (force || !item.toneStyle) item.toneStyle = snap.toneStyle;
  if (force || !item.factCheckMode) item.factCheckMode = snap.factCheckMode;
  if (force || item.gensparkResearch == null) item.gensparkResearch = snap.gensparkResearch;
  if (force || item.useKeywordAsTitle == null) item.useKeywordAsTitle = snap.useKeywordAsTitle;
  if (force || item.keywordFront == null) item.keywordFront = snap.keywordFront;
  if (force || item.thumbnailNoText == null) item.thumbnailNoText = snap.thumbnailNoText;
  if (force || item.h2TextIncluded == null) item.h2TextIncluded = snap.h2TextIncluded;
  if (force || item.url == null) item.url = snap.urlImageSource;
  if (force || item.urlAiCheck == null) item.urlAiCheck = snap.urlAiCheck;
  if (force || item.urlAiFill == null) item.urlAiFill = snap.urlAiFill;
  if (force || !item.urlThreshold) item.urlThreshold = snap.urlThreshold || 60;
  /**
   * 📝 v3.8.751 — 요청사항.
   * 항목이 제 값을 갖고 있으면(빈 문자열 포함) 건드리지 않는다 — 지운 것도 뜻이다.
   * 값 자체가 없을 때만(대기열에 처음 담기거나 구버전 항목) 스냅샷에서 받아온다.
   */
  if (force || item.userRequest == null) item.userRequest = snap.userRequest || '';
  return touchItemSnapshot(item);
}

function buildSnapshotChips(snapshot) {
  const chips = [
    ['플랫폼', labelOf('platform', snapshot.platform)],
    ['발행', labelOf('postingMode', snapshot.postingMode)],
    ['모드', labelOf('contentMode', snapshot.contentMode)],
    ['썸네일', labelOf('thumb', snapshot.thumbnailMode)],
    ['소제목 이미지', labelOf('thumb', snapshot.h2ImageSource)],
    ['본문 배치', labelOf('h2ImageMode', snapshot.h2ImageMode)],
    ['CTA', labelOf('cta', snapshot.ctaMode)],
    ['섹션', `${snapshot.sectionCount}개`],
    ['팩트체크', snapshot.factCheckMode],
  ];
  const folderImageCount = getActivePreGeneratedImageCount();
  if (folderImageCount > 0) {
    chips.splice(6, 0, ['내 폴더 이미지', `${folderImageCount}장`]);
  }
  // v3.8.751: 요청사항이 실렸는지 한눈에 — 보이지 않으면 또 "반영 안 됐다"가 된다
  if (String(snapshot.userRequest || '').trim()) {
    chips.push(['요청사항', `${String(snapshot.userRequest).trim().length}자`]);
  }
  if (snapshot.postingMode === 'schedule' && snapshot.scheduleDate) {
    chips.splice(2, 0, ['예약', snapshot.scheduleDate.replace('T', ' ')]);
  }
  return chips.map(([k, v]) => `
    <span class="pq-chip"><b>${escHtml(k)}</b>${escHtml(v)}</span>
  `).join('');
}

function buildModalHtml() {
  const snapshot = getCurrentQueueSnapshot();
  return `
<div id="publishQueueModal" style="position: fixed; inset: 0; background: rgba(0,0,0,0.76); z-index: 10000; display: flex; align-items: flex-start; justify-content: center; padding: 18px 18px 40px; backdrop-filter: blur(10px); overflow-y: auto;">
  <style>
    #publishQueueModal * { box-sizing: border-box; letter-spacing: 0; }
    #publishQueueModal select,
    #publishQueueModal input,
    #publishQueueModal textarea {
      background: rgba(15,23,42,0.84);
      border: 1px solid rgba(148,163,184,0.28);
      color: #f8fafc;
      border-radius: 8px;
      outline: none;
    }
    #publishQueueModal select:focus,
    #publishQueueModal input:focus,
    #publishQueueModal textarea:focus {
      border-color: rgba(129,140,248,0.8);
      box-shadow: 0 0 0 3px rgba(99,102,241,0.18);
    }
    #publishQueueModal select option { background: #0f172a; color: #f8fafc; }
    .pq-shell {
      background: linear-gradient(135deg, #0f172a 0%, #172033 55%, #111827 100%);
      border: 1px solid rgba(129,140,248,0.34);
      border-radius: 18px;
      width: min(1860px, calc(100vw - 36px));
      min-height: min(760px, calc(100vh - 36px));
      display: flex;
      flex-direction: column;
      box-shadow: 0 30px 90px rgba(0,0,0,0.62);
      overflow: hidden;
    }
    .pq-head, .pq-toolbar, .pq-footer { padding-left: 28px; padding-right: 28px; }
    .pq-head {
      padding-top: 22px;
      padding-bottom: 16px;
      border-bottom: 1px solid rgba(255,255,255,0.08);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
    }
    .pq-chipbar { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
    .pq-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-height: 28px;
      padding: 6px 10px;
      border: 1px solid rgba(148,163,184,0.18);
      border-radius: 999px;
      background: rgba(15,23,42,0.58);
      color: rgba(226,232,240,0.86);
      font-size: 12px;
      white-space: nowrap;
    }
    .pq-chip b { color: #a5b4fc; font-weight: 800; }
    .pq-toolbar {
      padding-top: 14px;
      padding-bottom: 14px;
      background: rgba(30,41,59,0.48);
      border-bottom: 1px solid rgba(255,255,255,0.07);
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 14px;
      align-items: center;
    }
    .pq-bulk-controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; min-width: 0; }
    .pq-bulk-controls select,
    .pq-bulk-controls input[type="number"] { min-height: 34px; padding: 7px 10px; font-size: 12px; }
    .pq-body {
      flex: 0 0 auto;
      min-height: 0;
      overflow: visible;
      padding: 20px 28px 24px;
    }
    .pq-list-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(min(100%, 430px), 1fr));
      gap: 14px;
      align-items: stretch;
    }
    .pq-card {
      min-width: 0;
      padding: 16px;
      border-radius: 12px;
      border: 1px solid rgba(129,140,248,0.22);
      background: linear-gradient(180deg, rgba(30,41,59,0.78), rgba(15,23,42,0.78));
      box-shadow: 0 12px 30px rgba(0,0,0,0.18);
    }
    .pq-card.off { opacity: 0.58; filter: grayscale(0.45); }
    .pq-card-top { display: flex; gap: 10px; align-items: flex-start; }
    .pq-index {
      flex: 0 0 auto;
      width: 32px;
      height: 32px;
      display: grid;
      place-items: center;
      border-radius: 9px;
      background: rgba(99,102,241,0.18);
      color: #c4b5fd;
      font-size: 12px;
      font-weight: 900;
      border: 1px solid rgba(129,140,248,0.25);
    }
    .pq-keyword-input {
      width: 100%;
      min-height: 38px;
      padding: 9px 11px;
      color: #fff;
      font-size: 13px;
      font-weight: 800;
      line-height: 1.35;
    }
    .pq-url {
      margin-top: 8px;
      color: #86efac;
      font-size: 11px;
      line-height: 1.45;
      word-break: break-all;
    }
    .pq-card-fields {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
      margin-top: 14px;
    }
    .pq-field label {
      display: block;
      margin-bottom: 4px;
      color: rgba(203,213,225,0.68);
      font-size: 11px;
      font-weight: 800;
    }
    .pq-field select,
    .pq-field input[type="number"],
    .pq-field input[type="datetime-local"] {
      width: 100%;
      min-height: 34px;
      padding: 7px 9px;
      font-size: 12px;
      box-sizing: border-box;
    }
    .pq-folder-panel {
      margin-top: 4px;
      padding: 12px;
      border: 1px solid rgba(34,197,94,0.26);
      border-radius: 12px;
      background: linear-gradient(135deg, rgba(22,101,52,0.18), rgba(15,23,42,0.68));
      display: grid;
      gap: 9px;
    }
    .pq-folder-panel-title {
      color: #bbf7d0;
      font-size: 12px;
      font-weight: 900;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .pq-folder-panel p {
      margin: 0;
      color: rgba(226,232,240,0.72);
      font-size: 11px;
      line-height: 1.45;
    }
    .pq-folder-panel-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .pq-folder-static {
      min-height: 34px;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid rgba(99,102,241,0.28);
      background: rgba(15,23,42,0.64);
      color: #c4b5fd;
      font-size: 12px;
      font-weight: 900;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .pq-cta-panel {
      margin-top: 12px;
      padding: 12px;
      border: 1px solid rgba(34,197,94,0.28);
      border-radius: 12px;
      background: linear-gradient(135deg, rgba(20,83,45,0.28), rgba(15,23,42,0.66));
    }
    .pq-cta-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      color: #bbf7d0;
      font-size: 12px;
      font-weight: 900;
      margin-bottom: 10px;
    }
    .pq-cta-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.35fr) minmax(0, 0.85fr) minmax(0, 1fr);
      gap: 10px;
    }
    .pq-cta-panel input {
      width: 100%;
      min-height: 36px;
      padding: 8px 10px;
      font-size: 12px;
    }
    .pq-cta-panel .pq-field label { color: rgba(187,247,208,0.78); }
    .pq-card-meta { margin-top: 10px; display: flex; flex-wrap: wrap; gap: 6px; }
    .pq-mini {
      display: inline-flex;
      padding: 5px 8px;
      border-radius: 999px;
      background: rgba(2,6,23,0.42);
      border: 1px solid rgba(148,163,184,0.16);
      color: rgba(226,232,240,0.82);
      font-size: 11px;
      line-height: 1.25;
    }
    .pq-footer {
      padding-top: 14px;
      padding-bottom: 16px;
      border-top: 1px solid rgba(255,255,255,0.09);
      background: rgba(2,6,23,0.35);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
    }
    .pq-btn {
      min-height: 40px;
      padding: 10px 16px;
      border-radius: 10px;
      border: none;
      color: white;
      font-size: 13px;
      font-weight: 900;
      cursor: pointer;
      white-space: nowrap;
    }
    @media (max-width: 820px) {
      #publishQueueModal { padding: 8px; }
      .pq-shell { width: calc(100vw - 16px); min-height: calc(100vh - 16px); border-radius: 14px; }
      .pq-head, .pq-toolbar, .pq-footer { padding-left: 16px; padding-right: 16px; }
      .pq-toolbar { grid-template-columns: 1fr; }
      .pq-body { padding-left: 16px; padding-right: 16px; }
      .pq-footer { flex-direction: column; align-items: stretch; }
      .pq-list-grid { grid-template-columns: 1fr; }
      .pq-cta-grid { grid-template-columns: 1fr; }
    }
  </style>
  <div class="pq-shell">

    <!-- 헤더 -->
    <div class="pq-head">
      <div>
        <h3 style="margin: 0; color: white; font-size: 22px; font-weight: 900;">연속발행 대기열</h3>
        <p style="margin: 5px 0 0; color: #c4b5fd; font-size: 12px;">대기열에서 항목별 세부 설정을 조정하고 바로 발행할 수 있습니다.</p>
        <div class="pq-chipbar" id="pq-current-settings">${buildSnapshotChips(snapshot)}</div>
      </div>
      <button onclick="window.__publishQueue && window.__publishQueue.close()" class="pq-btn" style="background: rgba(255,255,255,0.09); border: 1px solid rgba(255,255,255,0.18);">닫기</button>
    </div>

    <!-- 일괄 세팅 바 v3.8.117 — 사용자 요청 구조: 좌 (콘텐츠/이미지) + 우 (발행/간격) -->
    <div class="pq-toolbar" style="display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:24px;padding:20px;">
      <!-- 좌측: 콘텐츠 + 이미지 -->
      <div style="display:flex;flex-direction:column;gap:18px;">
        <!-- 콘텐츠 섹션 -->
        <div>
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;padding-bottom:6px;border-bottom:2px solid rgba(99,102,241,0.5);">
            <span style="font-size:14px;">📄</span>
            <strong style="color:#a5b4fc;font-size:13px;font-weight:900;">콘텐츠 관련</strong>
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            <label style="display:flex;flex-direction:column;gap:4px;">
              <span style="color:#cbd5e1;font-size:11px;font-weight:700;">콘텐츠 모드</span>
              <select id="pq-bulk-mode">
                <option value="">변경 안 함</option>
                <option value="external">🎯 SEO 외부링크</option>
                <option value="internal">📝 내부링크 일관</option>
                <option value="shopping">🛍️ 쇼핑/구매유도</option>
                <option value="adsense">🏆 애드센스 승인</option>
                <option value="paraphrasing">🔄 페러프레이징</option>
                <!-- v3.8.524: 디스커버·쇼핑이 여기만 빠져 있었다 (단일·예약 발행엔 있었음) -->
                <option value="discover">🔎 구글 디스커버</option>
              </select>
            </label>
            <!-- 📝 v3.8.751: 대기열 전체에 같은 요청사항을 한 번에 넣는 칸.
                 비워 두면 "변경 안 함"이다 — 항목마다 따로 적어 둔 요청을 지우지 않는다.
                 글마다 다르게 쓰려면 아래 항목 카드의 요청사항 칸에서 고친다. -->
            <label style="display:flex;flex-direction:column;gap:4px;">
              <span style="color:#cbd5e1;font-size:11px;font-weight:700;">📝 요청사항 일괄 적용 <span style="color:rgba(148,163,184,0.7);font-weight:700;">(비우면 변경 안 함)</span></span>
              <textarea id="pq-bulk-request" rows="3" placeholder="모든 글에 같이 적용할 요청사항. 예) 포함할 내용·피할 표현·읽는 사람을 적으세요."
                style="width:100%;min-height:62px;padding:8px 10px;font-size:12px;line-height:1.6;resize:vertical;box-sizing:border-box;"></textarea>
              <div style="display:flex;gap:6px;align-items:center;">
                <span style="color:rgba(148,163,184,0.75);font-size:10px;flex:1;">⚡ 일괄 적용을 눌러야 반영됩니다. 사실 확인·분량·말투 같은 기본 규칙이 요청보다 우선합니다.</span>
                <button type="button" id="pq-bulk-request-clear" style="min-height:28px;padding:4px 9px;background:rgba(239,68,68,0.14);border:1px solid rgba(248,113,113,0.32);color:#fecaca;border-radius:8px;font-size:11px;font-weight:800;cursor:pointer;white-space:nowrap;">전체 비우기</button>
              </div>
            </label>
          </div>
        </div>

        <!-- 이미지 섹션 -->
        <div>
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;padding-bottom:6px;border-bottom:2px solid rgba(236,72,153,0.5);">
            <span style="font-size:14px;">🖼️</span>
            <strong style="color:#fbcfe8;font-size:13px;font-weight:900;">이미지 관련</strong>
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            <label style="display:flex;flex-direction:column;gap:4px;">
              <span style="color:#cbd5e1;font-size:11px;font-weight:700;">썸네일 엔진</span>
              <select id="pq-bulk-thumb">
                <option value="">변경 안 함</option>
                <option value="codex-image">🐙 Codex 구독 이미지 (본인 ChatGPT 구독 · 추가 비용 0원)</option>
                <option value="dropshot-nanobanana-pro">🍌 리더스 나노바나나 무제한</option>
                <option value="genspark-image">✨ 젠스파크 AI 이미지 (본인 젠스파크 계정 · 무료 모델)</option>
                <option value="nanobanana3">🍌 나노바나나 3 (최신 · Gemini API)</option>
                <option value="muse-code-image">🎨 Muse Code 이미지 · 구독</option>
                <option value="muse-image">🎨 Muse Image API · 약 14원/장</option>
                <option value="nanobanana2">🍌 나노바나나 2.1 (Gemini API)</option>
                <option value="nanobanana">🍌 Nano Banana</option>
                <option value="nanobananapro">🍌 Nano Banana Pro (Gemini 3)</option>
                <option value="gptimage1">🎯 GPT 이미지 1</option>
                <option value="gptimage2">🎯 GPT 이미지 2 / 덕트테이프</option>
                <option value="gptimage25flare">🎯 GPT 이미지 2.5 플레어 (신형 · 품질↑ 속도↑)</option>
                <option value="gptimage25sunburst">🎯 GPT 이미지 2.5 선버스트 (프리미엄 · 느림)</option>
                <option value="prodia">🚀 Prodia (유료 최저가)</option>
                <option value="deepinfra">🔥 DeepInfra</option>
                <option value="leonardo">🦁 Leonardo.ai</option>
                <option value="flow">🌊 Flow (Google AI Plus/Pro)</option>
                <option value="crawled">🔗 URL 수집 이미지</option>
                <option value="none">❌ 썸네일 없음</option>
              </select>
            </label>
            <label style="display:flex;flex-direction:column;gap:4px;">
              <span style="color:#cbd5e1;font-size:11px;font-weight:700;">소제목 엔진</span>
              <select id="pq-bulk-h2">
                <option value="">변경 안 함</option>
                <option value="same">썸네일과 동일하게</option>
                <option value="codex-image">🐙 Codex 구독 이미지 (본인 ChatGPT 구독 · 추가 비용 0원)</option>
                <option value="dropshot-nanobanana-pro">🍌 리더스 나노바나나 무제한</option>
                <option value="genspark-image">✨ 젠스파크 AI 이미지 (본인 젠스파크 계정 · 무료 모델)</option>
                <option value="nanobanana3">🍌 나노바나나 3 (최신 · Gemini API)</option>
                <option value="muse-code-image">🎨 Muse Code 이미지 · 구독</option>
                <option value="muse-image">🎨 Muse Image API · 약 14원/장</option>
                <option value="nanobanana2">🍌 나노바나나 2.1 (Gemini API)</option>
                <option value="nanobanana">🍌 Nano Banana</option>
                <option value="nanobananapro">🍌 Nano Banana Pro</option>
                <option value="gptimage1">🎯 GPT 이미지 1</option>
                <option value="gptimage2">🎯 GPT 이미지 2 / 덕트테이프</option>
                <option value="gptimage25flare">🎯 GPT 이미지 2.5 플레어 (신형 · 품질↑ 속도↑)</option>
                <option value="gptimage25sunburst">🎯 GPT 이미지 2.5 선버스트 (프리미엄 · 느림)</option>
                <option value="prodia">🚀 Prodia</option>
                <option value="deepinfra">🔥 DeepInfra</option>
                <option value="leonardo">🦁 Leonardo.ai</option>
                <option value="flow">🌊 Flow (Google AI Plus/Pro)</option>
                <option value="crawled">🔗 URL 수집 이미지</option>
                <option value="none">❌ 이미지 없음</option>
              </select>
            </label>
            <label style="display:flex;flex-direction:column;gap:4px;">
              <span style="color:#cbd5e1;font-size:11px;font-weight:700;">썸네일·소제목 이미지 갯수 세팅</span>
              <select id="pq-bulk-h2-mode">
                <option value="">변경 안 함</option>
                <option value="all">전체 (썸네일 + 모든 소제목)</option>
                <option value="odd">홀수 번째 소제목만</option>
                <option value="even">짝수 번째 소제목만</option>
                <option value="thumbnail-only">썸네일만 (소제목 X)</option>
                <option value="none">이미지 없음</option>
              </select>
            </label>
            <label style="display:flex;flex-direction:column;gap:4px;">
              <span style="color:#cbd5e1;font-size:11px;font-weight:700;">제목(썸네일) 글자</span>
              <select id="pq-bulk-thumb-text">
                <option value="">변경 안 함</option>
                <option value="on">넣기</option>
                <option value="off">빼기</option>
              </select>
            </label>
            <label style="display:flex;flex-direction:column;gap:4px;">
              <span style="color:#cbd5e1;font-size:11px;font-weight:700;">소제목 글자</span>
              <select id="pq-bulk-h2-text">
                <option value="">변경 안 함</option>
                <option value="on">넣기</option>
                <option value="off">빼기</option>
              </select>
            </label>
          </div>
        </div>
      </div>

      <!-- 우측: 발행 -->
      <div style="display:flex;flex-direction:column;gap:18px;">
        <div>
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;padding-bottom:6px;border-bottom:2px solid rgba(52,211,153,0.5);">
            <span style="font-size:14px;">📤</span>
            <strong style="color:#a7f3d0;font-size:13px;font-weight:900;">발행 관련</strong>
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            <!-- v3.8.547: v3.8.117 에서 "플랫폼은 환경설정에서" 라며 뺐던 칸을 되살린다.
                 대기열에 이미 담은 뒤에 플랫폼만 바꿀 방법이 없어서, 사장님이 큐를 통째로
                 비우고 다시 담아야 했다. -->
            <label style="display:flex;flex-direction:column;gap:4px;">
              <span style="color:#c4b5fd;font-size:11px;font-weight:700;">🌐 발행 플랫폼</span>
              <select id="pq-bulk-platform">
                <option value="">변경 안 함</option>
                <option value="blogspot">Blogspot</option>
                <option value="wordpress">WordPress</option>
                <option value="tistory">Tistory</option>
              </select>
            </label>
            <label style="display:flex;flex-direction:column;gap:4px;">
              <span style="color:#cbd5e1;font-size:11px;font-weight:700;">제목 옵션</span>
              <select id="pq-bulk-title">
                <option value="">변경 안 함</option>
                <option value="auto">AI 제목 생성</option>
                <option value="keyword">키워드를 제목으로</option>
                <option value="front">키워드 앞 배치</option>
                <option value="keyword-front">키워드 제목 + 앞 배치</option>
              </select>
            </label>
            <label style="display:flex;flex-direction:column;gap:4px;">
              <span style="color:#cbd5e1;font-size:11px;font-weight:700;">발행 방식</span>
              <select id="pq-bulk-posting">
                <option value="">변경 안 함</option>
                <option value="publish">즉시 발행</option>
                <option value="draft">임시 발행</option>
                <option value="schedule">예약 발행</option>
              </select>
            </label>
            <label id="pq-bulk-schedule-wrap" style="display:none;flex-direction:column;gap:4px;">
              <span style="color:#fbbf24;font-size:11px;font-weight:700;">📅 예약 날짜·시간</span>
              <input type="datetime-local" id="pq-bulk-schedule" style="min-height:34px;padding:7px 10px;font-size:12px;background:rgba(15,23,42,0.72);color:white;border:1px solid rgba(251,191,36,0.4);border-radius:8px;">
              <span style="color:#fde68a;font-size:10px;">⚡ 모든 대기열 항목에 같은 시간 적용 (간격은 발행 간격 옵션으로 분산)</span>
            </label>
            <label style="display:flex;flex-direction:column;gap:4px;">
              <span style="color:#cbd5e1;font-size:11px;font-weight:700;">톤</span>
              <select id="pq-bulk-tone">
                <option value="">변경 안 함</option>
                <option value="professional">전문적</option>
                <option value="friendly">친근한</option>
                <option value="casual">캐주얼</option>
                <option value="formal">격식있는</option>
                <option value="conversational">대화체</option>
              </select>
            </label>
            <label style="display:flex;flex-direction:column;gap:4px;">
              <span style="color:#cbd5e1;font-size:11px;font-weight:700;">팩트체크</span>
              <select id="pq-bulk-fact">
                <option value="">변경 안 함</option>
                <option value="auto">자동</option>
                <option value="naver">네이버</option>
                <option value="perplexity">Perplexity</option>
                <option value="grounding">Gemini Grounding</option>
                <option value="off">끄기</option>
              </select>
            </label>
            <!-- v3.8.146/150/151: 플랫폼별 카테고리/공개상태 (환경설정 platform 기준 조건부 노출) -->
            <!-- v3.8.151: 각 dropdown 옆에 🔄 동기화 버튼 (환경설정에서 갱신된 옵션 즉시 반영) -->
            <label id="pq-bulk-wp-cat-wrap" style="display:none;flex-direction:column;gap:4px;">
              <span style="color:#0ea5e9;font-size:11px;font-weight:700;">📂 WordPress 카테고리</span>
              <div style="display:flex;gap:6px;align-items:center;">
                <select id="pq-bulk-wp-category" style="flex:1;min-width:0;">
                  <option value="">변경 안 함</option>
                </select>
                <button type="button" id="pq-bulk-wp-cat-sync" title="환경설정에서 카테고리 다시 불러와 반영" style="min-height:34px;padding:6px 10px;background:rgba(14,165,233,0.16);border:1px solid rgba(56,189,248,0.36);color:#bae6fd;border-radius:8px;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap;">🔄 동기화</button>
              </div>
            </label>
            <label id="pq-bulk-tistory-cat-wrap" style="display:none;flex-direction:column;gap:4px;">
              <span style="color:#f97316;font-size:11px;font-weight:700;">📂 Tistory 카테고리</span>
              <div style="display:flex;gap:6px;align-items:center;">
                <select id="pq-bulk-tistory-category" style="flex:1;min-width:0;">
                  <option value="">변경 안 함</option>
                </select>
                <button type="button" id="pq-bulk-tistory-cat-sync" title="환경설정에서 카테고리 다시 불러와 반영" style="min-height:34px;padding:6px 10px;background:rgba(249,115,22,0.16);border:1px solid rgba(251,146,60,0.36);color:#fed7aa;border-radius:8px;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap;">🔄 동기화</button>
              </div>
            </label>
            <label id="pq-bulk-tistory-vis-wrap" style="display:none;flex-direction:column;gap:4px;">
              <span style="color:#f97316;font-size:11px;font-weight:700;">🔒 Tistory 공개 상태</span>
              <select id="pq-bulk-tistory-visibility">
                <option value="">변경 안 함</option>
                <option value="private">비공개 (테스트)</option>
                <option value="public">공개 발행</option>
                <option value="protected">보호 글</option>
              </select>
            </label>
            <label style="display:flex;flex-direction:column;gap:4px;">
              <span style="color:#cbd5e1;font-size:11px;font-weight:700;">발행 간격 (여러 키워드 시)</span>
              <div style="display:flex;gap:6px;align-items:center;">
                <select id="pq-interval-mode" style="flex:1;">
                  <option value="minutes" selected>분 단위</option>
                  <option value="hours">시간 단위 (스케줄용)</option>
                  <option value="random">4-8h 무작위 분산</option>
                </select>
                <div id="pq-interval-fixed" style="display:flex;align-items:center;gap:6px;">
                  <input type="number" id="pq-interval-value" min="7" max="1440" value="7" step="1" inputmode="numeric" style="width:72px;min-height:32px;padding:6px 8px;background:rgba(15,23,42,0.72);color:white;border:1px solid rgba(148,163,184,0.24);border-radius:8px;font-size:13px;font-weight:900;text-align:center;">
                  <span id="pq-interval-unit" style="color:rgba(255,255,255,0.7);font-size:12px;">분</span>
                </div>
              </div>
              <span id="pq-interval-guard-hint" style="color:#bfdbfe;font-size:11px;font-weight:600;display:block;margin-top:2px;"></span>
            </label>
          </div>
        </div>

        <!-- v3.8.151: 액션 버튼 — "현재 상세설정 반영" 제거, 각 dropdown 옆 🔄 동기화로 이동 -->
        <div style="display:flex;gap:8px;margin-top:auto;padding-top:12px;border-top:1px solid rgba(148,163,184,0.18);">
          <button id="pq-bulk-apply" class="pq-btn" style="flex:1;min-height:38px;padding:8px 14px;background:linear-gradient(135deg,#6366f1,#8b5cf6);font-size:13px;font-weight:900;">⚡ 일괄 적용</button>
        </div>
      </div>

      <!-- v3.8.117 제거됨: 섹션 수(자동), CTA, 본문 배치(이미지 갯수 세팅으로 통합) -->
      <!-- v3.8.547: 플랫폼은 위 '발행 관련' 칸으로 되살렸다 — 여기 더미가 남아 있으면
           같은 id 가 둘이라 document.getElementById 가 이 빈 칸을 집어 무동작이 된다. -->
      <!-- hidden compatibility 더미: legacy 코드가 이 ID들을 .value 접근하면 빈 값 반환 -->
      <select id="pq-bulk-cta" style="display:none;"><option value=""></option></select>
      <select id="pq-bulk-section" style="display:none;"><option value=""></option></select>
    </div>

    <!-- 큐 리스트 -->
    <div id="pq-list" class="pq-body">
      <!-- runtime 채워짐 -->
    </div>

    <!-- 푸터 (액션 버튼) -->
    <div class="pq-footer">
      <div style="color: rgba(255,255,255,0.6); font-size: 12px;">
        즉시 순차발행은 한 글이 완전히 끝난 뒤 다음 글을 시작합니다. 리더스 무제한 이미지는 항상 1개씩만 생성됩니다.
      </div>
      <div style="display: flex; gap: 10px; flex-wrap: wrap; justify-content: flex-end;">
        <button id="pq-action-clear" class="pq-btn" style="background: rgba(239,68,68,0.15); border: 1px solid rgba(239,68,68,0.4); color: #fca5a5;">큐 비우기</button>
        <button id="pq-action-schedule" class="pq-btn" style="background: linear-gradient(135deg,#f59e0b,#d97706);">스케줄에 추가</button>
        <button id="pq-action-publish" class="pq-btn" style="background: linear-gradient(135deg,#22c55e,#16a34a);">즉시 순차 발행</button>
      </div>
    </div>
  </div>
</div>
  `;
}

function buildItemRow(item, idx) {
  applySnapshotToItem(item);
  const itemSourceUrl = item.contentUrl || item.sourceUrl || '';
  const sourceHint = itemSourceUrl
    ? `<div class="pq-url">URL: ${escHtml(itemSourceUrl)}</div>`
    : '';
  const manualCta = getItemManualCta(item);
  const manualCtaPanel = item.ctaMode === 'manual' && item.mode !== 'adsense'
    ? `
  <div class="pq-cta-panel">
    <div class="pq-cta-head">
      <span>커스텀 CTA</span>
      <span style="color:rgba(187,247,208,0.72); font-weight:800;">후반 핵심 섹션에 자동 배치</span>
    </div>
    <div class="pq-cta-grid">
      <div class="pq-field">
        <label>링크 URL</label>
        <input type="url" class="pq-item-cta-url" placeholder="https://example.com" value="${escHtml(manualCta.url)}">
      </div>
      <div class="pq-field">
        <label>버튼 문구</label>
        <input type="text" class="pq-item-cta-text" placeholder="자세히 보기" value="${escHtml(manualCta.text)}">
      </div>
      <div class="pq-field">
        <label>후킹 멘트</label>
        <input type="text" class="pq-item-cta-hook" placeholder="필요한 내용을 바로 확인하세요" value="${escHtml(manualCta.hook)}">
      </div>
    </div>
  </div>`
    : '';
  const disabledClass = item.enabled ? '' : ' off';
  const platform = normalizeQueuePlatform(item.platform);
  const postingMode = normalizePostingMode(item.postingMode);
  const scheduleValue = toQueueScheduleInputValue(item.scheduleDate);
  const sectionCount = normalizeSectionCount(item.sectionCount || 5);
  const titleOption = getTitleOptionFromItem(item);
  return `
<div data-pq-item-id="${item.id}" class="pq-card${disabledClass}">
  <div class="pq-card-top">
    <div class="pq-index">${idx + 1}</div>
    <div style="flex:1; min-width:0;">
      <input type="text" class="pq-item-keyword pq-keyword-input" value="${escHtml(item.keyword)}">
      ${sourceHint}
    </div>
    <label title="발행 포함" style="flex:0 0 auto; display:flex; align-items:center; gap:6px; color:#cbd5e1; font-size:12px; font-weight:800;">
      <input type="checkbox" class="pq-item-enabled" ${item.enabled ? 'checked' : ''} style="accent-color: #6366f1; width: 18px; height: 18px;">
    </label>
    <button class="pq-item-remove" title="삭제" style="flex:0 0 auto; background: rgba(239,68,68,0.15); border: 1px solid rgba(239,68,68,0.3); color: #fca5a5; border-radius: 8px; width: 32px; height: 32px; cursor: pointer; font-size: 16px;">×</button>
  </div>
  <div class="pq-card-fields">
    <div class="pq-field">
      <label>콘텐츠 모드</label>
      <select class="pq-item-mode">
        <option value="external" ${item.mode === 'external' ? 'selected' : ''}>SEO 외부</option>
        <option value="internal" ${item.mode === 'internal' ? 'selected' : ''}>내부링크</option>
        <option value="adsense" ${item.mode === 'adsense' ? 'selected' : ''}>애드센스</option>
        <option value="paraphrasing" ${item.mode === 'paraphrasing' ? 'selected' : ''}>페러프레이징</option>
        <!-- v3.8.420: 메인 화면에서 쇼핑모드로 대기열에 추가한 항목은 item.mode='shopping'인데
             이 드롭다운엔 옵션이 없어 "SEO 외부"가 선택된 것처럼 보였다(데이터는 안 바뀌지만
             혼동을 준다) — 옵션을 추가해 실제 상태를 그대로 보여준다. -->
        <option value="shopping" ${item.mode === 'shopping' ? 'selected' : ''}>쇼핑</option>
        <!-- v3.8.544: 디스커버가 여기만 또 빠져 있었다. v3.8.524 가 고친 곳은 일괄변경 셀렉트(1407줄)와
             QUEUE_LABELS 두 곳뿐이라, 정작 **항목 카드에서 디스커버로 바꾸는 길**이 없었다.
             (라벨은 이미 '구글 디스커버'로 나오는데 드롭다운엔 없어 더 헷갈렸다) -->
        <option value="discover" ${item.mode === 'discover' ? 'selected' : ''}>구글 디스커버</option>
      </select>
    </div>
    <div class="pq-field">
      <label>썸네일</label>
      <select class="pq-item-thumb">
        <option value="codex-image" ${(!item.thumb || item.thumb === 'codex-image') ? 'selected' : ''}>Codex 구독 이미지</option>
        <option value="dropshot-nanobanana-pro" ${item.thumb === 'dropshot-nanobanana-pro' ? 'selected' : ''}>리더스 무제한</option>
        <option value="genspark-image" ${item.thumb === 'genspark-image' ? 'selected' : ''}>젠스파크 AI 이미지</option>
        <option value="nanobanana3" ${item.thumb === 'nanobanana3' ? 'selected' : ''}>🍌 나노바나나 3 (최신 · Gemini API)</option>
        <option value="muse-code-image" ${item.thumb === 'muse-code-image' ? 'selected' : ''}>🎨 Muse Code 이미지 · 구독</option>
        <option value="muse-image" ${item.thumb === 'muse-image' ? 'selected' : ''}>🎨 Muse Image API · 약 14원/장</option>
        <option value="nanobanana2" ${item.thumb === 'nanobanana2' ? 'selected' : ''}>🍌 나노바나나 2.1 (Gemini API)</option>
        <option value="nanobanana" ${item.thumb === 'nanobanana' ? 'selected' : ''}>Nano Banana</option>
        <option value="nanobananapro" ${item.thumb === 'nanobananapro' ? 'selected' : ''}>Nano Banana Pro</option>
        <option value="gptimage1" ${item.thumb === 'gptimage1' ? 'selected' : ''}>GPT 이미지 1</option>
        <option value="gptimage2" ${item.thumb === 'gptimage2' || item.thumb === 'dalle' ? 'selected' : ''}>GPT 이미지 2</option>
        <option value="gptimage25flare" ${item.thumb === 'gptimage25flare' ? 'selected' : ''}>GPT 이미지 2.5 플레어</option>
        <option value="gptimage25sunburst" ${item.thumb === 'gptimage25sunburst' ? 'selected' : ''}>GPT 이미지 2.5 선버스트</option>
        <option value="prodia" ${item.thumb === 'prodia' ? 'selected' : ''}>Prodia</option>
        <option value="deepinfra" ${item.thumb === 'deepinfra' ? 'selected' : ''}>DeepInfra</option>
        <option value="leonardo" ${item.thumb === 'leonardo' ? 'selected' : ''}>Leonardo.ai</option>
        <option value="flow" ${(item.thumb === 'flow' || item.thumb === 'imagefx') ? 'selected' : ''}>Flow</option>
        <option value="crawled" ${item.thumb === 'crawled' ? 'selected' : ''}>URL 수집</option>
        <option value="none" ${item.thumb === 'none' ? 'selected' : ''}>없음</option>
      </select>
    </div>
    <div class="pq-field">
      <label>소제목 이미지</label>
      <select class="pq-item-h2">
        <option value="codex-image" ${(!item.h2ImageSource || item.h2ImageSource === 'codex-image') ? 'selected' : ''}>Codex 구독 이미지</option>
        <option value="dropshot-nanobanana-pro" ${item.h2ImageSource === 'dropshot-nanobanana-pro' ? 'selected' : ''}>리더스 무제한</option>
        <option value="genspark-image" ${item.h2ImageSource === 'genspark-image' ? 'selected' : ''}>젠스파크 AI 이미지</option>
        <option value="nanobanana3" ${item.h2ImageSource === 'nanobanana3' ? 'selected' : ''}>🍌 나노바나나 3 (최신 · Gemini API)</option>
        <option value="muse-code-image" ${item.h2ImageSource === 'muse-code-image' ? 'selected' : ''}>🎨 Muse Code 이미지 · 구독</option>
        <option value="muse-image" ${item.h2ImageSource === 'muse-image' ? 'selected' : ''}>🎨 Muse Image API · 약 14원/장</option>
        <option value="nanobanana2" ${item.h2ImageSource === 'nanobanana2' ? 'selected' : ''}>🍌 나노바나나 2.1 (Gemini API)</option>
        <option value="nanobanana" ${item.h2ImageSource === 'nanobanana' ? 'selected' : ''}>Nano Banana</option>
        <option value="nanobananapro" ${item.h2ImageSource === 'nanobananapro' ? 'selected' : ''}>Nano Banana Pro</option>
        <option value="gptimage1" ${item.h2ImageSource === 'gptimage1' ? 'selected' : ''}>GPT 이미지 1</option>
        <option value="gptimage2" ${item.h2ImageSource === 'gptimage2' || item.h2ImageSource === 'dalle' ? 'selected' : ''}>GPT 이미지 2</option>
        <option value="gptimage25flare" ${item.h2ImageSource === 'gptimage25flare' ? 'selected' : ''}>GPT 이미지 2.5 플레어</option>
        <option value="gptimage25sunburst" ${item.h2ImageSource === 'gptimage25sunburst' ? 'selected' : ''}>GPT 이미지 2.5 선버스트</option>
        <option value="prodia" ${item.h2ImageSource === 'prodia' ? 'selected' : ''}>Prodia</option>
        <option value="deepinfra" ${item.h2ImageSource === 'deepinfra' ? 'selected' : ''}>DeepInfra</option>
        <option value="leonardo" ${item.h2ImageSource === 'leonardo' ? 'selected' : ''}>Leonardo.ai</option>
        <option value="flow" ${(item.h2ImageSource === 'flow' || item.h2ImageSource === 'imagefx') ? 'selected' : ''}>Flow</option>
        <option value="crawled" ${item.h2ImageSource === 'crawled' ? 'selected' : ''}>URL 수집</option>
        <option value="none" ${item.h2ImageSource === 'none' ? 'selected' : ''}>없음</option>
      </select>
    </div>
    <div class="pq-field">
      <label>본문 이미지 배치</label>
      <select class="pq-item-h2-mode">
        <option value="all" ${(!item.h2ImageMode || item.h2ImageMode === 'all') ? 'selected' : ''}>전체</option>
        <option value="odd" ${item.h2ImageMode === 'odd' ? 'selected' : ''}>홀수만</option>
        <option value="even" ${item.h2ImageMode === 'even' ? 'selected' : ''}>짝수만</option>
        <option value="thumbnail-only" ${item.h2ImageMode === 'thumbnail-only' ? 'selected' : ''}>썸네일만</option>
        <option value="none" ${item.h2ImageMode === 'none' ? 'selected' : ''}>이미지 없음</option>
      </select>
    </div>
    <div class="pq-field">
      <label>이미지 글자</label>
      <div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center;font-size:12px;font-weight:700;color:#e2e8f0;" title="글자를 그릴 수 있는 엔진(나노바나나·GPT 이미지·Codex 등)에서만 적용됩니다">
        <label style="display:flex;gap:5px;align-items:center;cursor:pointer;"><input type="checkbox" class="pq-item-thumb-text" ${item.thumbnailNoText ? '' : 'checked'} style="accent-color:#fbbf24;"> 제목(썸네일)</label>
        <label style="display:flex;gap:5px;align-items:center;cursor:pointer;"><input type="checkbox" class="pq-item-h2-text" ${item.h2TextIncluded === true ? 'checked' : ''} style="accent-color:#fbbf24;"> 소제목</label>
      </div>
    </div>
    <div class="pq-field">
      <label>📁 내 폴더 이미지</label>
      <div class="pq-folder-static" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
        <button type="button" class="pq-item-folder-btn" data-item-id="${escHtml(item.id || '')}" style="flex:1;min-height:34px;padding:7px 10px;background:linear-gradient(135deg,#16a34a,#059669);color:#fff;border:1px solid rgba(134,239,172,0.35);border-radius:8px;font-size:12px;font-weight:800;cursor:pointer;white-space:nowrap;">📁 이 글 폴더 이미지 선택</button>
        <button type="button" class="pq-item-folder-clear" data-item-id="${escHtml(item.id || '')}" style="min-height:34px;padding:6px 10px;background:rgba(239,68,68,0.14);border:1px solid rgba(248,113,113,0.32);color:#fecaca;border-radius:8px;font-size:11px;font-weight:800;cursor:pointer;">초기화</button>
        <span class="pq-item-folder-badge" style="font-size:11px;color:${(item.perItemFolderImages && item.perItemFolderImages.length) ? '#86efac' : 'rgba(226,232,240,0.55)'};font-weight:700;">${(item.perItemFolderImages && item.perItemFolderImages.length) ? `${item.perItemFolderImages.length}장 개별 적용` : '일괄 설정 사용 중'}</span>
      </div>
    </div>
    <div class="pq-field">
      <label>CTA</label>
      <select class="pq-item-cta">
        <option value="auto" ${item.ctaMode === 'auto' ? 'selected' : ''}>자동</option>
        <option value="manual" ${item.ctaMode === 'manual' ? 'selected' : ''}>수동</option>
        <option value="none" ${item.ctaMode === 'none' ? 'selected' : ''}>없음</option>
      </select>
    </div>
    <!-- v3.8.547: 읽기 전용 → 선택. 사장님 보고: "여기서 수정을 못하니까 다 지우고
         다시 플랫폼 선택하고 다시 대기열에 추가해야 되잖아."
         항목별 platform 은 이미 발행까지 배선돼 있다(buildQueuePayloadOverrides 의
         platform/targetPlatform, applyItemToMainForm 의 setRadio('platform')).
         지금까지 막고 있던 건 이 칸이 span 이었다는 것뿐이다. -->
    <div class="pq-field">
      <label>플랫폼</label>
      <select class="pq-item-platform">
        <option value="blogspot" ${platform === 'blogspot' ? 'selected' : ''}>Blogspot</option>
        <option value="wordpress" ${platform === 'wordpress' ? 'selected' : ''}>WordPress</option>
        <option value="tistory" ${platform === 'tistory' ? 'selected' : ''}>Tistory</option>
      </select>
    </div>
    <div class="pq-field">
      <label>발행 방식</label>
      <select class="pq-item-posting">
        <option value="publish" ${postingMode === 'publish' ? 'selected' : ''}>즉시 발행</option>
        <option value="draft" ${postingMode === 'draft' ? 'selected' : ''}>임시 발행</option>
        <option value="schedule" ${postingMode === 'schedule' ? 'selected' : ''}>예약 발행</option>
      </select>
    </div>
    <div class="pq-field">
      <label>예약 시간</label>
      <input type="datetime-local" class="pq-item-schedule" value="${escHtml(scheduleValue)}">
    </div>
    <div class="pq-field">
      <label>섹션 수</label>
      <input type="number" class="pq-item-section-count" min="3" max="12" step="1" value="${escHtml(sectionCount)}">
    </div>
    <div class="pq-field">
      <label>제목 옵션</label>
      <select class="pq-item-title-option">
        <option value="auto" ${titleOption === 'auto' ? 'selected' : ''}>AI 제목 생성</option>
        <option value="keyword" ${titleOption === 'keyword' ? 'selected' : ''}>키워드를 제목으로</option>
        <option value="front" ${titleOption === 'front' ? 'selected' : ''}>키워드 앞 배치</option>
        <option value="keyword-front" ${titleOption === 'keyword-front' ? 'selected' : ''}>키워드 제목 + 앞 배치</option>
      </select>
    </div>
    <div class="pq-field">
      <label>톤</label>
      <select class="pq-item-tone">
        <option value="professional" ${item.toneStyle === 'professional' ? 'selected' : ''}>전문적</option>
        <option value="friendly" ${item.toneStyle === 'friendly' ? 'selected' : ''}>친근한</option>
        <option value="casual" ${item.toneStyle === 'casual' ? 'selected' : ''}>캐주얼</option>
        <option value="formal" ${item.toneStyle === 'formal' ? 'selected' : ''}>격식있는</option>
        <option value="conversational" ${item.toneStyle === 'conversational' ? 'selected' : ''}>대화체</option>
      </select>
    </div>
    <!-- 📝 v3.8.751: 이 글에만 적용할 요청사항. 비우면 예전과 완전히 같다.
         칸을 넓게 쓴다 — 한 줄짜리가 아니라 문단으로 적는 칸이다. -->
    <div class="pq-field" style="grid-column:1/-1;">
      <label>📝 이 글 요청사항 <span style="font-weight:700;color:rgba(148,163,184,0.72);">(선택 · 이 글에만 적용 · 비우면 요청 없음)</span></label>
      <textarea class="pq-item-request" rows="3" placeholder="어떻게 써야 하는지 적으세요. 예) 재산 처분·계좌 이동 확인법을 꼭 포함. 뻔한 소제목 반복 금지."
        style="width:100%;min-height:62px;padding:8px 10px;font-size:12px;line-height:1.6;resize:vertical;box-sizing:border-box;">${escHtml(item.userRequest || '')}</textarea>
    </div>
    <div class="pq-field">
      <label>팩트체크</label>
      <select class="pq-item-fact">
        <option value="auto" ${(!item.factCheckMode || item.factCheckMode === 'auto') ? 'selected' : ''}>자동</option>
        <option value="naver" ${item.factCheckMode === 'naver' ? 'selected' : ''}>네이버</option>
        <option value="perplexity" ${item.factCheckMode === 'perplexity' ? 'selected' : ''}>Perplexity</option>
        <option value="grounding" ${item.factCheckMode === 'grounding' ? 'selected' : ''}>Gemini Grounding</option>
        <option value="off" ${item.factCheckMode === 'off' ? 'selected' : ''}>끄기</option>
      </select>
    </div>
    ${platform === 'blogspot' ? `
    <!-- v3.8.549: 사장님 보고 "블로그스팟은 카테고리 선택이 안 뜨네요".
         블로그스팟엔 카테고리가 없다 — 라벨(label)이 그 자리다. 그래서 칸이 없었다.
         비워두면 지금처럼 본문에서 자동 생성한다(기존 동작 유지). -->
    <div class="pq-field">
      <label>🏷️ Blogspot 라벨</label>
      <input type="text" class="pq-item-labels" placeholder="비우면 자동 생성 · 쉼표로 구분"
        value="${escHtml(item.blogspotLabels || '')}">
    </div>` : ''}
    ${platform === 'wordpress' ? `
    <div class="pq-field">
      <label>📂 WordPress 카테고리</label>
      <select class="pq-item-wp-category">
        ${(() => {
          const envSel = document.getElementById('wpCategory');
          const envVal = envSel?.value || '';
          const chosen = item.wordpressCategory || envVal;
          const options = envSel ? Array.from(envSel.options) : [{ value: '', textContent: '환경설정에서 카테고리를 먼저 불러오세요' }];
          return options.map((o) => `<option value="${escHtml(o.value)}" ${o.value === chosen ? 'selected' : ''}>${escHtml(o.textContent)}</option>`).join('');
        })()}
      </select>
    </div>` : ''}
    ${platform === 'tistory' ? `
    <div class="pq-field">
      <label>📂 Tistory 카테고리</label>
      <select class="pq-item-tistory-category">
        ${(() => {
          // 환경설정의 #tistoryDefaultCategory option들을 복제
          const envSel = document.getElementById('tistoryDefaultCategory');
          const envVal = envSel?.value || '';
          const chosen = item.tistoryCategory || envVal;
          const options = envSel ? Array.from(envSel.options) : [{ value: '', textContent: '환경설정에서 카테고리를 먼저 불러오세요' }];
          return options.map((o) => `<option value="${escHtml(o.value)}" ${o.value === chosen ? 'selected' : ''}>${escHtml(o.textContent)}</option>`).join('');
        })()}
      </select>
    </div>
    <div class="pq-field">
      <label>🔒 Tistory 공개 상태</label>
      <select class="pq-item-tistory-visibility">
        <option value="private" ${(item.tistoryVisibility || 'private') === 'private' ? 'selected' : ''}>비공개 (테스트)</option>
        <option value="public" ${item.tistoryVisibility === 'public' ? 'selected' : ''}>공개 발행</option>
        <option value="protected" ${item.tistoryVisibility === 'protected' ? 'selected' : ''}>보호 글</option>
      </select>
    </div>` : ''}
  </div>
  ${manualCtaPanel}
  <div class="pq-card-meta">
    <span class="pq-mini">${escHtml(labelOf('platform', item.platform))}</span>
    <span class="pq-mini">${escHtml(labelOf('postingMode', item.postingMode))}${item.postingMode === 'schedule' && item.scheduleDate ? ` · ${escHtml(item.scheduleDate.replace('T', ' '))}` : ''}</span>
    <span class="pq-mini">섹션 ${escHtml(item.sectionCount)}개</span>
    <span class="pq-mini">본문 배치 ${escHtml(labelOf('h2ImageMode', item.h2ImageMode))}</span>
    <span class="pq-mini">팩트체크 ${escHtml(item.factCheckMode)}</span>
    <span class="pq-mini">제목 ${escHtml(item.titleMode)}</span>
    <span class="pq-mini">톤 ${escHtml(item.toneStyle)}</span>
    ${String(item.userRequest || '').trim() ? `<span class="pq-mini">📝 요청사항 ${escHtml(String(item.userRequest).trim().length)}자</span>` : ''}
    ${item.url ? '<span class="pq-mini">URL 이미지 연동</span>' : ''}
    ${item.ctaMode === 'manual' && manualCta.url ? `<span class="pq-mini">커스텀 CTA ${escHtml(hostFromUrl(manualCta.url))}</span>` : ''}
  </div>
</div>
  `;
}

function escHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ════════════════════════════════════════════
// 모달 동작
// ════════════════════════════════════════════
function refreshList() {
  const listEl = document.getElementById('pq-list');
  if (!listEl) return;
  if (STATE.keywords.length === 0) {
    listEl.innerHTML = '<div style="text-align: center; padding: 40px; color: rgba(255,255,255,0.4);">대기열이 비어있습니다. 키워드 입력란에 줄바꿈으로 여러 개 입력하세요.</div>';
    return;
  }
  const enabledCount = STATE.keywords.filter(k => k.enabled).length;
  const header = `
<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px;color:rgba(226,232,240,0.82);font-size:12px;">
  <div style="font-weight:900;">총 ${STATE.keywords.length}개 · 활성 ${enabledCount}개</div>
  <div style="color:rgba(148,163,184,0.82);">모달 전체가 넓게 스크롤됩니다. 100개 이상도 가로 드래그 없이 확인할 수 있습니다.</div>
</div>`;
  listEl.innerHTML = `${header}<div class="pq-list-grid">${STATE.keywords.map((it, i) => buildItemRow(it, i)).join('')}</div>`;
  bindItemEvents();
  // v3.8.549: 항목 카드를 다시 그릴 때마다 예약 시간 도구를 다시 붙인다 (이미 붙은 건 건너뛴다)
  try { enhanceAllScheduleInputs(listEl); } catch (e) { console.warn('[QUEUE] 예약 시간 도구 부착 실패:', e); }
  try { window.applyAgentImageSettingsVisibility?.(document.getElementById('publishQueueModal') || document); } catch {}
  updateIntervalGuardHint();
}

function bindItemEvents() {
  document.querySelectorAll('[data-pq-item-id]').forEach(row => {
    const id = row.getAttribute('data-pq-item-id');
    const item = STATE.keywords.find(k => k.id === id);
    if (!item) return;
    const saveItem = () => {
      touchItemSnapshot(item);
      persistQueue();
      syncBadge();
      updateIntervalGuardHint();
    };
    row.querySelector('.pq-item-enabled')?.addEventListener('change', e => { item.enabled = e.target.checked; saveItem(); refreshList(); });
    row.querySelector('.pq-item-keyword')?.addEventListener('input', e => { item.keyword = e.target.value; saveItem(); });
    row.querySelector('.pq-item-mode')?.addEventListener('change', e => {
      item.mode = e.target.value;
      if (item.mode === 'adsense') item.ctaMode = 'none';
      if (item.ctaMode === 'manual') ensureItemManualCta(item);
      saveItem();
      refreshList();
    });
    row.querySelector('.pq-item-thumb')?.addEventListener('change', e => { item.thumb = normalizeThumbEngine(e.target.value); saveItem(); });
    row.querySelector('.pq-item-h2')?.addEventListener('change', e => { item.h2ImageSource = normalizeThumbEngine(e.target.value); saveItem(); });
    row.querySelector('.pq-item-thumb-text')?.addEventListener('change', e => { item.thumbnailNoText = !e.target.checked; saveItem(); });
    row.querySelector('.pq-item-h2-text')?.addEventListener('change', e => { item.h2TextIncluded = e.target.checked; saveItem(); });
    row.querySelector('.pq-item-h2-mode')?.addEventListener('change', e => {
      synchronizeQueueItemImageMode(item, e.target.value);
      saveItem();
      refreshList();
    });
    row.querySelector('.pq-item-cta')?.addEventListener('change', e => {
      item.ctaMode = e.target.value;
      if (item.mode === 'adsense') item.ctaMode = 'none';
      if (item.ctaMode === 'manual') ensureItemManualCta(item);
      saveItem();
      refreshList();
    });
    // v3.8.547: 항목별 플랫폼 변경. 카테고리·공개상태 칸이 플랫폼에 따라 달라지므로 다시 그린다.
    row.querySelector('.pq-item-platform')?.addEventListener('change', e => {
      item.platform = normalizeQueuePlatform(e.target.value);
      saveItem();
      refreshList();
    });
    row.querySelector('.pq-item-posting')?.addEventListener('change', e => {
      item.postingMode = normalizePostingMode(e.target.value);
      saveItem();
      refreshList();
    });
    row.querySelector('.pq-item-schedule')?.addEventListener('change', e => {
      item.scheduleDate = e.target.value || '';
      /**
       * v3.8.546 — 여기서 직접 고른 시각만 "그 시각 그대로" 쓴다.
       * 스냅샷/일괄편집으로 흘러들어온 값과 구분해야 한다 — 그건 전 항목이 같은 값이라
       * 곧이곧대로 쓰면 30편이 같은 초에 발행된다. 그 값은 '시작 시각'으로 보고 간격을 벌린다.
       */
      item.scheduleDateManual = !!item.scheduleDate;
      // 시각을 고른 것은 예약하겠다는 뜻이다 — 발행 방식이 즉시면 예약으로 맞춰준다
      if (item.scheduleDate && item.postingMode !== 'schedule') item.postingMode = 'schedule';
      saveItem();
      refreshList();
    });
    row.querySelector('.pq-item-section-count')?.addEventListener('change', e => {
      item.sectionCount = normalizeSectionCount(e.target.value);
      saveItem();
      refreshList();
    });
    row.querySelector('.pq-item-title-option')?.addEventListener('change', e => {
      applyTitleOptionToItem(item, e.target.value);
      saveItem();
      refreshList();
    });
    row.querySelector('.pq-item-tone')?.addEventListener('change', e => {
      item.toneStyle = e.target.value || 'professional';
      saveItem();
    });
    row.querySelector('.pq-item-fact')?.addEventListener('change', e => {
      item.factCheckMode = e.target.value || 'auto';
      saveItem();
      refreshList();
    });
    /**
     * 📝 v3.8.751 — 항목별 요청사항.
     * refreshList() 를 부르지 않는다 — 글자를 칠 때마다 다시 그리면 커서가 튄다.
     * 카드 아래 칩(요청사항 N자)은 다음 렌더 때 맞춰진다.
     */
    row.querySelector('.pq-item-request')?.addEventListener('input', e => {
      item.userRequest = e.target.value || '';
      saveItem();
    });
    // v3.8.144: Tistory 카테고리·공개상태 항목별 override
    row.querySelector('.pq-item-tistory-category')?.addEventListener('change', e => {
      item.tistoryCategory = e.target.value || '';
      saveItem();
    });
    row.querySelector('.pq-item-tistory-visibility')?.addEventListener('change', e => {
      item.tistoryVisibility = e.target.value || 'private';
      saveItem();
    });
    // v3.8.146: WordPress 카테고리 항목별 override
    row.querySelector('.pq-item-wp-category')?.addEventListener('change', e => {
      item.wordpressCategory = e.target.value || '';
      saveItem();
    });
    // v3.8.549: Blogspot 라벨 항목별 지정 (비우면 자동 생성)
    row.querySelector('.pq-item-labels')?.addEventListener('input', e => {
      item.blogspotLabels = e.target.value || '';
      saveItem();
    });
    // v3.8.329: 항목별 내 폴더 이미지 선택 (사용자 보고: "각각 대기열에는 없어")
    row.querySelector('.pq-item-folder-btn')?.addEventListener('click', async () => {
      if (typeof window.openFolderImagesForArticleModal !== 'function') {
        alert('내 폴더 이미지 배치 기능이 아직 로드되지 않았습니다. 앱을 새로고침한 뒤 다시 시도해주세요.');
        return;
      }
      // 기존 전역 백업
      const savedGlobal = {
        images: window.__preGeneratedImagesForArticle,
        thumb: window.__preGeneratedThumbnailForArticle,
        mode: window.__preGeneratedMappingMode,
        titles: window.__folderImageH2Titles,
        topic: window.__folderImageHeadingTopic,
      };
      // 항목별 기존 매핑 있으면 로드
      if (item.perItemFolderImages) {
        window.__preGeneratedImagesForArticle = item.perItemFolderImages;
        window.__preGeneratedThumbnailForArticle = item.perItemFolderThumbnail || null;
        window.__preGeneratedMappingMode = item.perItemFolderMode || 'auto';
      }
      await window.openFolderImagesForArticleModal();
      // 저장 후 → 항목에 복사
      item.perItemFolderImages = Array.isArray(window.__preGeneratedImagesForArticle) ? [...window.__preGeneratedImagesForArticle] : [];
      item.perItemFolderThumbnail = window.__preGeneratedThumbnailForArticle;
      item.perItemFolderMode = window.__preGeneratedMappingMode || 'auto';
      // 전역 복원 (다른 항목/일괄 영향 X)
      window.__preGeneratedImagesForArticle = savedGlobal.images;
      window.__preGeneratedThumbnailForArticle = savedGlobal.thumb;
      window.__preGeneratedMappingMode = savedGlobal.mode;
      window.__folderImageH2Titles = savedGlobal.titles;
      window.__folderImageHeadingTopic = savedGlobal.topic;
      saveItem();
      // 배지 갱신
      const badge = row.querySelector('.pq-item-folder-badge');
      if (badge) {
        const count = item.perItemFolderImages.length;
        badge.textContent = count > 0 ? `${count}장 개별 적용` : '일괄 설정 사용 중';
        badge.style.color = count > 0 ? '#86efac' : 'rgba(226,232,240,0.55)';
      }
    });
    row.querySelector('.pq-item-folder-clear')?.addEventListener('click', () => {
      if (!(item.perItemFolderImages && item.perItemFolderImages.length)) return;
      if (!confirm('이 글의 개별 폴더 이미지 매핑을 초기화할까요? (일괄 설정으로 되돌아감)')) return;
      item.perItemFolderImages = null;
      item.perItemFolderThumbnail = null;
      item.perItemFolderMode = null;
      saveItem();
      const badge = row.querySelector('.pq-item-folder-badge');
      if (badge) {
        badge.textContent = '일괄 설정 사용 중';
        badge.style.color = 'rgba(226,232,240,0.55)';
      }
    });
    const saveManualCta = () => {
      item.manualCta = normalizeManualCta({
        url: row.querySelector('.pq-item-cta-url')?.value || '',
        text: row.querySelector('.pq-item-cta-text')?.value || '',
        hook: row.querySelector('.pq-item-cta-hook')?.value || '',
      });
      saveItem();
    };
    row.querySelector('.pq-item-cta-url')?.addEventListener('input', saveManualCta);
    row.querySelector('.pq-item-cta-text')?.addEventListener('input', saveManualCta);
    row.querySelector('.pq-item-cta-hook')?.addEventListener('input', saveManualCta);
    row.querySelector('.pq-item-remove')?.addEventListener('click', () => {
      STATE.keywords = STATE.keywords.filter(k => k.id !== id);
      persistQueue();
      refreshList();
      syncBadge();
    });
  });
}

/** 현재 UI 설정에서 사용자가 지정한 발행 간격(ms) 계산 — 'random' 모드면 4-8h 사이 무작위 */
function getRawIntervalMs() {
  const stored = readQueueIntervalSetting();
  const mode = document.getElementById('pq-interval-mode')?.value || stored.mode;
  const value = document.getElementById('pq-interval-value')?.value || stored.value;
  if (mode === 'random') return (4 + Math.random() * 4) * 3600 * 1000;
  if (mode === 'hours') return clampIntervalValue('hours', value) * 3600 * 1000;
  return clampIntervalValue('minutes', value) * 60 * 1000;
}

/** 이미지 엔진별 최소 발행 간격을 반영한 실제 대기 시간 */
function getIntervalMs(options = {}) {
  const raw = getRawIntervalMs();
  const minMs = Number(options.minMs || 0);
  return Math.max(raw, minMs);
}

function formatIntervalMs(ms) {
  if (ms >= 3600_000) return `${(ms / 3600_000).toFixed(1)}시간`;
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}분`;
  return `${(ms / 1000).toFixed(0)}초`;
}

function normalizeQueuePlatform(platform) {
  const raw = String(platform || '').toLowerCase();
  if (/wordpress|wp|워드프레스/.test(raw)) return 'wordpress';
  if (/blogger|blogspot|블로거|블로그스팟/.test(raw)) return 'blogspot';
  return raw || 'wordpress';   // v3.8.548: 기본값 WordPress (사장님 지시)
}

function getCurrentPublishPlatform() {
  const radioValue = document.querySelector('input[name="platform"]:checked')?.value || '';
  const scheduleValue = document.getElementById('schedulePlatform')?.value || '';
  return normalizeQueuePlatform(radioValue || scheduleValue || 'wordpress');
}

function normalizePostingMode(mode) {
  const raw = String(mode || '').toLowerCase();
  if (raw === 'immediate' || raw === 'now' || raw === 'live' || raw === 'single') return 'publish';
  if (raw === 'scheduled') return 'schedule';
  if (raw === 'draft' || raw === 'save') return 'draft';
  if (raw === 'schedule') return 'schedule';
  return 'publish';
}

function getCurrentPostingMode() {
  return normalizePostingMode(document.querySelector('input[name="postingMode"]:checked')?.value || 'publish');
}

function toLocalDateTimeInputValue(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * v3.8.546 — 항목에 찍힌 예약 시각을 ms 로. 비었거나 못 읽으면 null.
 * datetime-local 값("2026-08-22T09:00")은 로컬 시각으로 해석된다 — 사장님이 보는 시계 그대로다.
 */
function queueItemScheduleMs(item) {
  const raw = String(item?.scheduleDate || '').trim();
  if (!raw) return null;
  const t = new Date(raw).getTime();
  return Number.isFinite(t) ? t : null;
}

function toQueueScheduleInputValue(value) {
  if (!value) return '';
  const parsed = new Date(value);
  if (!Number.isNaN(parsed.getTime())) return toLocalDateTimeInputValue(parsed);
  return String(value).slice(0, 16);
}

function normalizeSectionCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 5;
  return Math.max(3, Math.min(12, Math.round(n)));
}

function getTitleOptionFromItem(item) {
  if (item?.useKeywordAsTitle && item?.keywordFront) return 'keyword-front';
  if (item?.useKeywordAsTitle) return 'keyword';
  if (item?.keywordFront) return 'front';
  return 'auto';
}

function applyTitleOptionToItem(item, value) {
  const option = String(value || 'auto');
  item.titleMode = 'auto';
  item.useKeywordAsTitle = option === 'keyword' || option === 'keyword-front';
  item.keywordFront = option === 'front' || option === 'keyword-front';
}

/**
 * 🚧 v3.8.563 — **일괄 편집에 골라 놓고 [⚡ 일괄 적용]을 안 누른 경우를 잡는다.**
 *
 * 사장님 실측(2026-08-27): 일괄 편집에서 발행 방식 "예약 발행" + 날짜 2026-08-27 19:00 을
 * 분명히 골랐는데, 대기열 카드는 여전히 "즉시 발행" · 예약 시간 빈칸이었다.
 * 그대로 돌려서 전부 즉시발행으로 나갔다.
 *
 * 일괄 편집 값은 패널 맨 아래 [⚡ 일괄 적용]을 눌러야 항목에 들어간다.
 * 그런데 그 버튼은 스크롤해야 보이고, 드롭다운에서 고르는 순간 이미 적용된 것처럼 보인다.
 * **고른 것과 실제 상태가 다른데 아무도 말해 주지 않는 게 문제다.**
 *
 * 값을 마음대로 적용하지는 않는다 — 사장님이 고르다 만 것일 수도 있다.
 * 대신 발행을 **시작하지 못하게 막고** 무엇이 어긋났는지 말해 준다.
 *
 * @returns {string|null} 적용되지 않은 예약 시각 문자열. 문제 없으면 null.
 */
function unappliedBulkSchedule(enabled) {
  const pm = document.getElementById('pq-bulk-posting')?.value || '';
  const val = (document.getElementById('pq-bulk-schedule')?.value || '').trim();
  if (pm !== 'schedule' || !val) return null;
  // 항목 중 하나라도 예약 발행이면 적용된 것으로 본다
  const anyScheduled = (enabled || []).some((it) => normalizePostingMode(it.postingMode) === 'schedule');
  return anyScheduled ? null : val;
}

/** 막고 알린다. 막았으면 true. */
function blockOnUnappliedBulkSchedule(enabled) {
  const pending = unappliedBulkSchedule(enabled);
  if (!pending) return false;
  alert(
    '⚠️ 일괄 편집에서 "예약 발행"과 날짜를 골랐지만, 대기열 항목에는 아직 반영되지 않았습니다.\n\n'
    + `   고른 예약 시각: ${pending.replace('T', ' ')}\n`
    + '   현재 항목 상태: 즉시 발행\n\n'
    + '일괄 편집 패널 맨 아래 [⚡ 일괄 적용] 버튼을 눌러 주세요.\n'
    + '(누르지 않으면 예약이 무시되고 글이 바로 발행됩니다)',
  );
  document.getElementById('pq-bulk-apply')?.scrollIntoView({ block: 'center' });
  return true;
}

function getScheduleBaseDate() {
  const value = document.getElementById('scheduleDateTime')?.value || '';
  const parsed = value ? new Date(value) : null;
  if (parsed && !Number.isNaN(parsed.getTime()) && parsed.getTime() > Date.now()) return parsed;
  return new Date(Date.now() + 60 * 60 * 1000);
}

function hydrateIntervalControlsFromStorage() {
  const setting = readQueueIntervalSetting();
  const modeEl = document.getElementById('pq-interval-mode');
  const valueEl = document.getElementById('pq-interval-value');
  if (modeEl) modeEl.value = setting.mode;
  if (valueEl) valueEl.value = String(setting.value);
}

/** 간격 모드 변경 시 숫자 입력 범위/단위 라벨 동기화 */
function syncIntervalControl(options = {}) {
  const mode = normalizeIntervalMode(document.getElementById('pq-interval-mode')?.value || 'minutes');
  const valueInput = document.getElementById('pq-interval-value');
  const unit = document.getElementById('pq-interval-unit');
  const fixedWrap = document.getElementById('pq-interval-fixed');
  if (!valueInput || !unit || !fixedWrap) return;

  if (mode === 'random') {
    fixedWrap.style.display = 'none';
    if (options.persist !== false) persistQueueInterval('random', PUBLISH_QUEUE_MIN_MINUTES);
    updateIntervalGuardHint();
    return;
  }
  fixedWrap.style.display = 'flex';

  if (mode === 'minutes') {
    valueInput.min = String(PUBLISH_QUEUE_MIN_INPUT_MINUTES); // v3.8.545
    valueInput.max = '1440';
    valueInput.step = '1';
    valueInput.value = String(clampIntervalValue('minutes', valueInput.value));
    unit.textContent = '분';
  } else {
    valueInput.min = '1';
    valueInput.max = '72';
    valueInput.step = '1';
    valueInput.value = String(clampIntervalValue('hours', valueInput.value));
    unit.textContent = '시간';
  }

  if (options.persist !== false) persistQueueInterval(mode, valueInput.value);
  updateIntervalGuardHint();
}

function updateIntervalGuardHint(items) {
  const hint = document.getElementById('pq-interval-guard-hint');
  if (!hint) return;
  const list = items || STATE.keywords || [];
  const minMs = getQueueMinPublishIntervalMs(list);
  const rawMs = getRawIntervalMs();
  const corrected = rawMs < minMs;
  /**
   * v3.8.545 — 예전엔 "N분 이상만 설정 가능"이라고 했지만 사실이 아니게 됐다.
   * 바닥값이 걸리는 건 **생성**이고, 예약발행의 **발행 시각**은 자유다.
   * 문구가 실제 동작과 다르면 사장님이 또 "왜 못 바꾸냐"를 묻게 된다.
   */
  hint.textContent = corrected
    ? `${getQueueIntervalReason(list)} · 즉시 연속발행은 ${formatIntervalMs(minMs)}로 자동 보정 · 예약발행의 발행 시각은 입력한 ${formatIntervalMs(rawMs)} 그대로`
    : `${getQueueIntervalReason(list)} · 현재 간격 안전`;
}

function getDefaultH2Sections() {
  const checked = Array.from(document.querySelectorAll('input[name="h2ImageSections"]:checked,input[name="h2Sections"]:checked'))
    .map(el => Number(el.value))
    .filter(n => Number.isFinite(n) && n > 0);
  if (checked.length > 0) return checked;
  return [2, 3, 4];
}

function buildQueuePayloadOverrides(item, scheduleDateIso) {
  applySnapshotToItem(item, item.settingsSnapshot || undefined);
  const sourceUrl = item.contentUrl || item.sourceUrl || '';
  const h2Sections = getDefaultH2Sections();
  const h2ImageMode = normalizeH2ImageMode(item.h2ImageMode || 'all');
  const postingMode = normalizePostingMode(item.postingMode || getCurrentPostingMode());
  const contentMode = item.mode || 'external';
  const isAdsense = contentMode === 'adsense';
  const manualCtas = !isAdsense && item.ctaMode === 'manual'
    ? buildManualCtasForItem(item)
    : undefined;
  const folderImages = getActivePreGeneratedImagesForQueue();
  const folderThumbnail = getActivePreGeneratedThumbnailForQueue();
  const effectiveThumbnailEngine = h2ImageMode === 'none' ? 'none' : normalizeThumbEngine(item.thumb);
  const effectiveH2Engine = (h2ImageMode === 'none' || h2ImageMode === 'thumbnail-only')
    ? 'none'
    : normalizeThumbEngine(item.h2ImageSource || item.thumb);
  const urlBased = isUrlBasedQueueItem(item);
  return {
    topic: item.keyword,
    title: item.keyword,
    keywords: [{ keyword: item.keyword, title: item.keyword }],
    // 🔗 URL 모드 항목은 keyword가 "URL 1: host/path" 라벨이라 주제가 될 수 없다.
    //   백엔드(orchestration)가 이 플래그를 보고 라벨을 버리고 URL 본문에서 주제를 추출한다.
    urlBasedGeneration: urlBased ? true : undefined,
    platform: normalizeQueuePlatform(item.platform || getCurrentPublishPlatform()),
    targetPlatform: normalizeQueuePlatform(item.platform || getCurrentPublishPlatform()),
    contentMode,
    /**
     * 🛒 v3.8.433 — 쇼핑모드 연속발행에 필요한 두 값.
     *
     * 이게 없으면 쇼핑모드로 대기열을 돌려도 상품 링크가 안 넘어가서
     * 상품명·가격·후기·대가성 문구가 전부 빠진 껍데기 글이 나간다.
     * 단일 발행(posting.js createPayload)이 보내는 것과 같은 필드명이라
     * 백엔드는 두 경로를 구분할 필요가 없다.
     */
    affiliateLinks: item.affiliateLink ? [item.affiliateLink] : undefined,
    affiliateProvider: item.affiliateProvider || undefined,
    thumbnailMode: effectiveThumbnailEngine,
    thumbnailType: effectiveThumbnailEngine,
    thumbnailSource: effectiveThumbnailEngine,
    h2ImageSource: effectiveH2Engine,
    leonardoModel: item.leonardoModel || 'seedream-4.5',
    h2ImageMode,
    h2ImageSections: h2Sections,
    h2Images: { source: effectiveH2Engine, sections: (h2ImageMode === 'none' || h2ImageMode === 'thumbnail-only') ? [] : h2Sections, mode: h2ImageMode, leonardoModel: item.leonardoModel || 'seedream-4.5' },
    preGeneratedImages: folderImages.length > 0
      ? folderImages.map(img => ({ h2Index: img.h2Index, h2Title: img.h2Title, dataUrl: img.dataUrl }))
      : undefined,
    preGeneratedThumbnail: folderThumbnail || undefined,
    folderImageH2Titles: Array.isArray(window.__folderImageH2Titles) ? window.__folderImageH2Titles.slice(0, 12) : undefined,
    folderImageMissingPolicy: window.__folderImageMissingPolicy || 'ai',
    skipImages: h2ImageMode === 'none',
    ctaMode: isAdsense ? 'none' : (item.ctaMode || 'auto'),
    manualCtas,
    publishType: postingMode,
    postingMode,
    scheduleDate: postingMode === 'schedule' ? scheduleDateIso : undefined,
    sectionCount: Number(item.sectionCount || getCurrentSectionCount()),
    titleMode: item.titleMode || 'auto',
    toneStyle: item.toneStyle || 'professional',
    factCheckMode: item.factCheckMode || 'auto',
    // v3.8.760: 항목에 고정된 젠스파크 정밀 리서치 설정 — 즉시 순차발행·스케줄 둘 다 이 함수를 지난다
    gensparkResearch: !!item.gensparkResearch,
    /**
     * 📝 v3.8.751 — 이 항목의 요청사항을 payload 에 싣는다.
     *
     * ⚠️ 이 한 줄이 배선의 전부다. 여기 없으면 카드에 적어도 AI 는 못 본다
     *    (조용한 미배선 — 입력은 받는데 쓰는 곳이 없다).
     * 단일 발행과 **같은 필드명**이라 백엔드는 두 경로를 구분할 필요가 없다.
     * 빈 값이면 undefined → 요청사항 없는 예전 동작 그대로.
     * 즉시 순차발행·스케줄에 추가 두 경로가 모두 이 함수를 지난다.
     */
    userRequest: String(item.userRequest || '').trim() || undefined,
    useKeywordAsTitle: !!item.useKeywordAsTitle,
    keywordFront: !!item.keywordFront,
    // 🚫 v3.8.336: 항목에 고정된 "텍스트 미포함 썸네일" 설정을 백엔드로 전달
    thumbnailNoText: !!item.thumbnailNoText,
    // v3.8.770: the same choice under the names the Agent image path reads, plus the heading-image text switch
    thumbnailTextIncluded: !item.thumbnailNoText,
    thumbnailIncludeText: !item.thumbnailNoText,
    h2TextIncluded: item.h2TextIncluded === true,
    sourceUrl: sourceUrl || undefined,
    contentUrl: sourceUrl || undefined,
    manualCrawlUrls: sourceUrl ? [sourceUrl] : undefined,
    urlImageSource: item.url ? {
      url: item.url,
      aiCheckEnabled: !!item.urlAiCheck,
      aiFillEnabled: !!item.urlAiFill,
      threshold: Number(item.urlThreshold) || 60,
    } : undefined,
    adsenseScoreGate: isAdsense ? true : undefined,
    adsenseMinScore: isAdsense ? 78 : undefined,
    adsensePolicyScan: isAdsense ? true : undefined,
    adsenseHardeningScan: isAdsense ? true : undefined,
    adsenseGateMode: isAdsense ? 'warn' : undefined,
    // v3.8.144: Tistory 항목별 카테고리/공개상태 (item에 없으면 환경설정 default 사용)
    tistoryDefaultCategory: item.tistoryCategory || document.getElementById('tistoryDefaultCategory')?.value || '',
    tistoryDefaultVisibility: item.tistoryVisibility || document.getElementById('tistoryDefaultVisibility')?.value || 'private',
    /**
     * v3.8.549: Blogspot 라벨. 비어 있으면 아예 안 실어서 기존 자동 생성이 그대로 돈다.
     * ⚠️ blogger-publisher.js(3274줄)는 generatedLabels 를 labels 보다 **먼저** 본다.
     *    그래서 src/core/index.ts 에서 "사용자가 라벨을 줬으면 generatedLabels 를 안 채우도록"
     *    같이 고쳤다. 여기만 채우면 입력해도 조용히 무시된다.
     */
    labels: String(item.blogspotLabels || '').trim()
      ? String(item.blogspotLabels).split(',').map((s) => s.trim()).filter(Boolean)
      : undefined,
    // v3.8.146: WordPress 항목별 카테고리 (item에 없으면 환경설정 default 사용)
    wordpressCategory: item.wordpressCategory || document.getElementById('wpCategory')?.value || '',
    wordpressCategories: item.wordpressCategory || document.getElementById('wpCategory')?.value || document.getElementById('wordpressCategories')?.value || '',
    fromQueue: true,
  };
}

function applyItemToMainForm(item, scheduleDateIso) {
  const setValue = (id, value) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.value = value || '';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const setRadio = (name, value) => {
    const radio = document.querySelector(`input[name="${name}"][value="${value}"]`);
    if (!radio) return;
    radio.checked = true;
    radio.dispatchEvent(new Event('change', { bubbles: true }));
  };

  setValue('keywordInput', item.keyword);
  /**
   * 📝 v3.8.751 — 지금 도는 글의 요청사항을 화면 칸에도 그대로 세운다.
   *
   * 두 가지를 동시에 한다:
   *   · 사장님이 지금 어떤 요청으로 돌고 있는지 눈으로 본다
   *   · createPayload 가 DOM 에서 읽는 값과 큐 오버라이드 값이 **같아진다**
   *     (둘이 다르면 "카드엔 A 인데 실린 건 B" 가 조용히 생긴다)
   * 발행이 끝나면 resetArticleStateAfterPublish 가 이 칸을 비운다.
   */
  setValue('userRequestNote', item.userRequest || '');
  setValue('contentMode', item.mode || 'external');
  setValue('thumbnailType', normalizeThumbEngine(item.thumb));
  setValue('h2ImageSource', normalizeThumbEngine(item.h2ImageSource || item.thumb));
  setValue('h2ImageMode', normalizeH2ImageMode(item.h2ImageMode || 'all'));
  setRadio('ctaMode', item.ctaMode || 'auto');
  if (item.ctaMode === 'manual') {
    const cta = getItemManualCta(item);
    try {
      if (typeof getAppState === 'function') {
        getAppState().manualCtasData = cta.url
          ? [{ url: cta.url, title: cta.text || '자세히 보기', hook: cta.hook || '' }]
          : [];
      }
    } catch (e) {
      console.warn('[QUEUE] manual CTA form sync failed:', e);
    }
  }
  setRadio('platform', item.platform === 'blogspot' ? 'blogger' : item.platform);
  setRadio('postingMode', item.postingMode === 'publish' ? 'immediate' : item.postingMode);
  if (item.postingMode === 'schedule' && scheduleDateIso) {
    setValue('scheduleDateTime', toLocalDateTimeInputValue(new Date(scheduleDateIso)));
  }

  // v3.8.329: 항목별 내 폴더 이미지 전역 적용 (사용자 보고: "각각 대기열에는 없어")
  //   개별 매핑이 있으면 그것을 window 전역에 세팅 → payload 구성 시 자동 반영.
  //   개별 매핑 없으면 일괄 설정(현재 window 값) 그대로 유지.
  try {
    if (item.perItemFolderImages && Array.isArray(item.perItemFolderImages) && item.perItemFolderImages.length > 0) {
      window.__preGeneratedImagesForArticle = item.perItemFolderImages;
      window.__preGeneratedThumbnailForArticle = item.perItemFolderThumbnail || null;
      window.__preGeneratedMappingMode = item.perItemFolderMode || 'auto';
      console.log(`[QUEUE] 📁 항목별 폴더 이미지 적용: ${item.perItemFolderImages.length}장`);
    }
  } catch (e) {
    console.warn('[QUEUE] perItemFolderImages 적용 실패:', e);
  }

  // Every queue item must start from an empty article. Otherwise Agent mode can
  // see the prior article and enter the re-publish/API path instead of generating
  // the next keyword's content.
  if (window.__queueRunning) {
    try {
      const appState = typeof getAppState === 'function' ? getAppState() : null;
      if (appState) appState.generatedContent = null;
    } catch (error) {
      console.warn('[QUEUE] previous generated content reset failed:', error);
    }
  }
}

// v3.8.140: 대기열 진행 미니바 (닫기 시 최소화, 클릭 시 모달 재오픈)
function ensureQueueMiniBar() {
  let mini = document.getElementById('pqRunMiniBar');
  if (mini) return mini;
  mini = document.createElement('div');
  mini.id = 'pqRunMiniBar';
  mini.style.cssText = 'position:fixed;bottom:20px;right:20px;z-index:99998;background:linear-gradient(135deg,rgba(15,23,42,0.98),rgba(30,41,59,0.98));backdrop-filter:blur(20px);border:1px solid rgba(99,102,241,0.55);border-radius:16px;box-shadow:0 20px 50px rgba(0,0,0,0.6),0 0 0 1px rgba(99,102,241,0.1);padding:14px 18px;min-width:300px;max-width:340px;cursor:pointer;display:none;font-family:"Noto Sans KR",sans-serif;transition:transform 0.2s,box-shadow 0.2s;';
  mini.innerHTML = `
    <div style="display:flex;align-items:center;gap:12px;">
      <div style="width:36px;height:36px;border-radius:10px;background:linear-gradient(135deg,rgba(99,102,241,0.25),rgba(236,72,153,0.25));display:flex;align-items:center;justify-content:center;font-size:20px;">⚡</div>
      <div style="flex:1;min-width:0;">
        <div id="pqMiniLabel" style="color:#f1f5f9;font-size:13px;font-weight:800;line-height:1.3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">연속발행 진행 중…</div>
        <div id="pqMiniDetail" style="color:#94a3b8;font-size:11px;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">곧 시작합니다</div>
      </div>
      <div id="pqMiniPct" style="color:#fbbf24;font-size:18px;font-weight:900;letter-spacing:-0.5px;">0%</div>
      <button id="pqMiniStopBtn" type="button" title="연속발행 중지" style="width:32px;height:32px;border-radius:10px;border:1px solid rgba(248,113,113,0.58);background:rgba(239,68,68,0.18);color:#fecaca;font-size:14px;font-weight:900;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;">⏹</button>
    </div>
    <div style="margin-top:10px;height:6px;background:rgba(15,23,42,0.7);border-radius:999px;overflow:hidden;">
      <div id="pqMiniFill" style="height:100%;width:0%;background:linear-gradient(90deg,#22c55e,#60a5fa,#a78bfa);transition:width 0.35s ease;box-shadow:0 0 12px rgba(139,92,246,0.5);"></div>
    </div>
  `;
  mini.addEventListener('mouseover', () => { mini.style.transform = 'translateY(-2px)'; });
  mini.addEventListener('mouseout', () => { mini.style.transform = 'translateY(0)'; });
  mini.querySelector('#pqMiniStopBtn')?.addEventListener('click', (event) => {
    event.stopPropagation();
    requestQueueStop('mini-bar-button');
  });
  mini.addEventListener('click', () => {
    const m = document.getElementById('pqRunModal');
    if (m) {
      m.style.display = 'flex';
      mini.style.display = 'none';
    }
  });
  document.body.appendChild(mini);
  return mini;
}

function updateQueueMiniBar({ pct, label, detail, status }) {
  const mini = document.getElementById('pqRunMiniBar');
  if (!mini) return;
  const fill = document.getElementById('pqMiniFill');
  const pctEl = document.getElementById('pqMiniPct');
  const labelEl = document.getElementById('pqMiniLabel');
  const detailEl = document.getElementById('pqMiniDetail');
  const stopBtn = document.getElementById('pqMiniStopBtn');
  if (fill && typeof pct === 'number') fill.style.width = pct + '%';
  if (pctEl && typeof pct === 'number') pctEl.textContent = pct + '%';
  if (labelEl && label) labelEl.textContent = label;
  if (detailEl && detail !== undefined) detailEl.textContent = detail;
  if (stopBtn) stopBtn.style.display = (status === 'success' || status === 'error' || status === 'stopped') ? 'none' : 'inline-flex';
  if (status === 'success') {
    mini.style.borderColor = 'rgba(34,197,94,0.6)';
    if (pctEl) pctEl.style.color = '#34d399';
  } else if (status === 'error') {
    mini.style.borderColor = 'rgba(239,68,68,0.6)';
    if (pctEl) pctEl.style.color = '#f87171';
  } else if (status === 'stopped') {
    mini.style.borderColor = 'rgba(148,163,184,0.6)';
    if (pctEl) pctEl.style.color = '#cbd5e1';
  } else {
    mini.style.borderColor = 'rgba(99,102,241,0.55)';
    if (pctEl) pctEl.style.color = '#fbbf24';
  }
}

function showQueueMiniBar() {
  ensureQueueMiniBar();
  document.getElementById('pqRunMiniBar').style.display = 'block';
}

function hideQueueMiniBar() {
  const mini = document.getElementById('pqRunMiniBar');
  if (mini) mini.style.display = 'none';
}

function createQueueRunModal(items, intervalLabel) {
  const existing = document.getElementById('pqRunModal');
  if (existing) existing.remove();
  hideQueueMiniBar(); // 새 모달 생성 시 이전 미니바 정리

  const cards = items.map((item, index) => `
    <div class="pqr-card" data-pqr-index="${index}">
      <div class="pqr-card-no">${index + 1}</div>
      <div class="pqr-card-body">
        <div class="pqr-title">${escHtml(item.keyword)}</div>
        <div class="pqr-meta">${escHtml(labelOf('contentMode', item.mode))} · 썸네일 ${escHtml(labelOf('thumb', item.thumb))} · 본문 ${escHtml(labelOf('thumb', item.h2ImageSource || item.thumb))} · 배치 ${escHtml(labelOf('h2ImageMode', item.h2ImageMode))} · CTA ${escHtml(labelOf('cta', item.ctaMode))} · ${escHtml(labelOf('postingMode', item.postingMode))}</div>
        ${(item.contentUrl || item.sourceUrl) ? `<div class="pqr-url">${escHtml(item.contentUrl || item.sourceUrl)}</div>` : ''}
      </div>
      <span class="pqr-status" data-pqr-status>대기</span>
    </div>
  `).join('');

  document.body.insertAdjacentHTML('beforeend', `
<div id="pqRunModal">
  <style>
    #pqRunModal { position: fixed; inset: 0; z-index: 100000; background: rgba(2,6,23,0.88); backdrop-filter: blur(14px); display: flex; align-items: center; justify-content: center; padding: 14px; color: #f8fafc; letter-spacing: 0; }
    #pqRunModal * { box-sizing: border-box; letter-spacing: 0; }
    .pqr-shell { width: min(1880px, calc(100vw - 28px)); height: min(980px, calc(100vh - 28px)); background: linear-gradient(135deg,#0f172a,#172033 55%,#111827); border: 1px solid rgba(129,140,248,0.35); border-radius: 20px; box-shadow: 0 34px 100px rgba(0,0,0,0.65); display: grid; grid-template-rows: auto auto 1fr auto; overflow: hidden; }
    .pqr-head { padding: 22px 26px 16px; display: flex; justify-content: space-between; gap: 18px; border-bottom: 1px solid rgba(255,255,255,0.08); }
    .pqr-head h2 { margin: 0; font-size: 24px; font-weight: 900; color: #fff; }
    .pqr-sub { margin-top: 5px; color: rgba(196,181,253,0.9); font-size: 12px; }
    .pqr-head-actions { display: flex; align-items: flex-start; gap: 10px; flex: 0 0 auto; }
    .pqr-stop { min-height: 38px; padding: 9px 14px; border-radius: 10px; border: 1px solid rgba(248,113,113,0.58); background: rgba(239,68,68,0.16); color: #fecaca; font-weight: 900; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 8px; white-space: nowrap; }
    .pqr-stop:hover { background: rgba(239,68,68,0.26); border-color: rgba(248,113,113,0.82); color: #fff; }
    .pqr-stop:disabled { opacity: 0.75; cursor: wait; }
    .pqr-close { min-height: 38px; padding: 9px 14px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.18); background: rgba(255,255,255,0.08); color: #fff; font-weight: 800; cursor: pointer; }
    .pqr-progress { padding: 14px 26px; border-bottom: 1px solid rgba(255,255,255,0.08); background: rgba(30,41,59,0.48); }
    .pqr-progress-row { display: flex; justify-content: space-between; gap: 12px; margin-bottom: 9px; color: rgba(226,232,240,0.86); font-size: 13px; font-weight: 800; }
    .pqr-bar { height: 12px; border-radius: 999px; background: rgba(15,23,42,0.86); border: 1px solid rgba(148,163,184,0.18); overflow: hidden; }
    .pqr-bar-fill { height: 100%; width: 0%; background: linear-gradient(90deg,#22c55e,#60a5fa,#a78bfa); transition: width 0.35s ease; }
    .pqr-main { min-height: 0; display: grid; grid-template-columns: minmax(500px, 0.9fr) minmax(680px, 1.25fr); gap: 18px; padding: 20px 28px; overflow: hidden; }
    .pqr-panel { min-height: 0; border: 1px solid rgba(148,163,184,0.16); border-radius: 14px; background: rgba(15,23,42,0.58); overflow: hidden; display: flex; flex-direction: column; }
    .pqr-panel-title { padding: 14px 16px; border-bottom: 1px solid rgba(255,255,255,0.07); font-size: 13px; color: #c4b5fd; font-weight: 900; }
    .pqr-list { padding: 12px; overflow-y: auto; display: grid; gap: 9px; }
    .pqr-card { display: flex; align-items: flex-start; gap: 10px; padding: 11px; border-radius: 12px; border: 1px solid rgba(148,163,184,0.14); background: rgba(30,41,59,0.54); }
    .pqr-card.running { border-color: rgba(96,165,250,0.62); background: rgba(59,130,246,0.12); }
    .pqr-card.done { border-color: rgba(34,197,94,0.48); background: rgba(34,197,94,0.10); }
    .pqr-card.failed { border-color: rgba(239,68,68,0.55); background: rgba(239,68,68,0.10); }
    .pqr-card.stopped { border-color: rgba(251,191,36,0.62); background: rgba(251,191,36,0.11); }
    .pqr-card-no { width: 30px; height: 30px; display: grid; place-items: center; flex: 0 0 auto; border-radius: 9px; background: rgba(99,102,241,0.18); color: #c4b5fd; font-size: 12px; font-weight: 900; }
    .pqr-card-body { min-width: 0; flex: 1; }
    .pqr-title { color: #fff; font-size: 13px; font-weight: 900; line-height: 1.35; word-break: keep-all; overflow-wrap: anywhere; }
    .pqr-meta { margin-top: 4px; color: rgba(203,213,225,0.72); font-size: 11px; line-height: 1.35; }
    .pqr-url { margin-top: 5px; color: #86efac; font-size: 10px; line-height: 1.35; word-break: break-all; }
    .pqr-status { flex: 0 0 auto; padding: 5px 8px; border-radius: 999px; background: rgba(15,23,42,0.7); color: rgba(226,232,240,0.78); font-size: 11px; font-weight: 900; }
    .pqr-images { padding: 14px; overflow-y: auto; display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; align-content: start; }
    .pqr-image-empty { grid-column: 1 / -1; min-height: 180px; display: grid; place-items: center; color: rgba(148,163,184,0.74); border: 1px dashed rgba(148,163,184,0.25); border-radius: 14px; }
    .pqr-img-card { border-radius: 13px; overflow: hidden; border: 1px solid rgba(148,163,184,0.16); background: rgba(2,6,23,0.45); box-shadow: 0 10px 26px rgba(0,0,0,0.22); }
    .pqr-img-card img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; background: #020617; cursor: zoom-in; }
    .pqr-img-card div { padding: 8px 9px; color: rgba(226,232,240,0.82); font-size: 11px; line-height: 1.35; }
    .pqr-lightbox { position: fixed; inset: 0; z-index: 100001; display: none; align-items: center; justify-content: center; padding: 22px; background: rgba(0,0,0,0.88); backdrop-filter: blur(8px); }
    .pqr-lightbox.open { display: flex; }
    .pqr-lightbox-inner { width: min(1540px, 98vw); max-height: 96vh; display: grid; grid-template-rows: auto minmax(0, 1fr); gap: 10px; }
    .pqr-lightbox-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; color: #fff; font-size: 14px; font-weight: 900; }
    .pqr-lightbox-close { width: 42px; height: 42px; border-radius: 50%; border: 1px solid rgba(255,255,255,0.18); background: rgba(15,23,42,0.72); color: #fff; font-size: 24px; line-height: 1; cursor: pointer; }
    .pqr-lightbox img { width: 100%; max-height: calc(96vh - 58px); object-fit: contain; border-radius: 12px; background: #020617; box-shadow: 0 24px 90px rgba(0,0,0,0.62); }
    .pqr-log { height: 170px; padding: 10px 28px 16px; border-top: 1px solid rgba(255,255,255,0.08); background: rgba(2,6,23,0.42); overflow-y: auto; font-size: 12px; line-height: 1.55; color: rgba(226,232,240,0.82); }
    .pqr-log-line { padding: 2px 0; border-bottom: 1px solid rgba(255,255,255,0.035); }
    @media (max-width: 980px) {
      .pqr-shell { height: calc(100vh - 20px); width: calc(100vw - 20px); }
      .pqr-main { grid-template-columns: 1fr; overflow-y: auto; }
      .pqr-panel { min-height: 320px; }
    }
  </style>
  <div class="pqr-shell">
    <div class="pqr-head">
      <div>
        <h2>즉시 순차발행 진행</h2>
        <div class="pqr-sub">총 ${items.length}개 · 간격 ${escHtml(intervalLabel)} · 한 글 완료 후 다음 글 시작</div>
      </div>
      <div class="pqr-head-actions">
        <button class="pqr-stop" id="pqrStopBtn" type="button">⏹ 연속발행 중지</button>
        <button class="pqr-close" id="pqrCloseBtn">닫기</button>
      </div>
    </div>
    <div class="pqr-progress">
      <div class="pqr-progress-row">
        <span id="pqrProgressText">준비 중</span>
        <span id="pqrProgressPct">0%</span>
      </div>
      <div class="pqr-bar"><div class="pqr-bar-fill" id="pqrProgressFill"></div></div>
    </div>
    <div class="pqr-main">
      <section class="pqr-panel">
        <div class="pqr-panel-title">대기 / 예약 / 발행 글</div>
        <div class="pqr-list">${cards}</div>
      </section>
      <section class="pqr-panel">
        <div class="pqr-panel-title">생성 이미지 미리보기</div>
        <!-- v3.8.119: 글마다 서브탭으로 이미지 보관 — 이전 글 이미지도 클릭으로 확인 가능 -->
        <div id="pqrImageTabs" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid rgba(148,163,184,0.18);"></div>
        <div class="pqr-images" id="pqrImages"><div class="pqr-image-empty">이미지가 생성되면 여기에 표시됩니다.</div></div>
      </section>
    </div>
    <div class="pqr-log" id="pqrLog"></div>
  </div>
  <div class="pqr-lightbox" id="pqrImageLightbox" aria-hidden="true">
    <div class="pqr-lightbox-inner">
      <div class="pqr-lightbox-head">
        <span id="pqrLightboxLabel"></span>
        <button type="button" class="pqr-lightbox-close" id="pqrLightboxClose" aria-label="닫기">×</button>
      </div>
      <img id="pqrLightboxImage" alt="">
    </div>
  </div>
</div>`);

  const modal = document.getElementById('pqRunModal');
  const logEl = document.getElementById('pqrLog');
  let currentIndex = 0;
  let completed = 0;
  let closed = false;
  let imageAccepting = false;
  let currentImageToken = '';

  const log = (message) => {
    if (!logEl || closed) return;
    const line = document.createElement('div');
    line.className = 'pqr-log-line';
    const time = new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    line.textContent = `[${time}] ${String(message || '')}`;
    logEl.appendChild(line);
    while (logEl.children.length > 260) logEl.firstElementChild?.remove();
    logEl.scrollTop = logEl.scrollHeight;
  };

  const updateOverall = (itemProgress = 0, label = '') => {
    const total = Math.max(1, items.length);
    const pct = Math.max(0, Math.min(100, Math.round(((completed + itemProgress / 100) / total) * 100)));
    const fill = document.getElementById('pqrProgressFill');
    const pctEl = document.getElementById('pqrProgressPct');
    const textEl = document.getElementById('pqrProgressText');
    const displayLabel = label || `${completed}/${items.length} 완료`;
    if (fill) fill.style.width = `${pct}%`;
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (textEl) textEl.textContent = displayLabel;
    // v3.8.140: 미니바도 같이 갱신 (모달이 숨겨져 있을 때만 의미 있음)
    updateQueueMiniBar({
      pct,
      label: finished ? queueStatusLabel(lastStatus) : '연속발행 진행 중…',
      detail: displayLabel,
      status: lastStatus,
    });
  };

  const setItemStatus = (index, status, message) => {
    currentIndex = index;
    const card = modal?.querySelector(`[data-pqr-index="${index}"]`);
    if (!card) return;
    card.classList.remove('running', 'done', 'failed', 'stopped');
    if (status) card.classList.add(status);
    const statusEl = card.querySelector('[data-pqr-status]');
    if (statusEl) statusEl.textContent = message || status || '대기';
  };

  const openImageLightbox = (url, label) => {
    const lightbox = document.getElementById('pqrImageLightbox');
    const img = document.getElementById('pqrLightboxImage');
    const labelEl = document.getElementById('pqrLightboxLabel');
    if (!lightbox || !img) return;
    img.src = url;
    if (labelEl) labelEl.textContent = label || '이미지 미리보기';
    lightbox.classList.add('open');
    lightbox.setAttribute('aria-hidden', 'false');
  };

  const closeImageLightbox = () => {
    const lightbox = document.getElementById('pqrImageLightbox');
    const img = document.getElementById('pqrLightboxImage');
    if (!lightbox) return;
    lightbox.classList.remove('open');
    lightbox.setAttribute('aria-hidden', 'true');
    if (img) img.removeAttribute('src');
  };

  // v3.8.119: 글마다 이미지 별도 보관 (서브탭 전환 시 표시)
  const imagesByIndex = new Map();
  let activeViewIndex = 0;

  const renderImageTabs = () => {
    const tabBar = document.getElementById('pqrImageTabs');
    if (!tabBar) return;
    const indices = Array.from(imagesByIndex.keys()).sort((a, b) => a - b);
    if (indices.length === 0) {
      tabBar.innerHTML = '<span style="color:#94a3b8;font-size:11px;">아직 생성된 이미지가 없습니다.</span>';
      return;
    }
    tabBar.innerHTML = indices.map((idx) => {
      const arr = imagesByIndex.get(idx) || [];
      const count = arr.length;
      const isActive = idx === activeViewIndex;
      const isCurrent = idx === currentIndex;
      return `<button data-pqr-img-tab="${idx}" style="padding:6px 12px;border-radius:8px;border:1px solid ${isActive ? 'rgba(99,102,241,0.7)' : 'rgba(148,163,184,0.25)'};background:${isActive ? 'linear-gradient(135deg,rgba(99,102,241,0.25),rgba(139,92,246,0.25))' : 'rgba(15,23,42,0.6)'};color:${isActive ? '#fff' : '#cbd5e1'};font-size:12px;font-weight:${isActive ? '900' : '600'};cursor:pointer;display:flex;align-items:center;gap:6px;">${isCurrent ? '🟢' : ''}${idx + 1}번 (${count}장)</button>`;
    }).join('');
    tabBar.querySelectorAll('[data-pqr-img-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.getAttribute('data-pqr-img-tab'), 10);
        if (!Number.isNaN(idx)) showImagesFor(idx);
      });
    });
  };

  const showImagesFor = (index) => {
    activeViewIndex = index;
    const host = document.getElementById('pqrImages');
    if (!host) return;
    const arr = imagesByIndex.get(index) || [];
    if (arr.length === 0) {
      const keyword = items[index]?.keyword || '';
      const label = keyword ? `${index + 1}번 글 "${keyword}"` : `${index + 1}번 글`;
      host.innerHTML = `<div class="pqr-image-empty">${escHtml(label)} 이미지가 생성되면 여기에 표시됩니다.</div>`;
    } else {
      host.innerHTML = '';
      arr.forEach(({ url, label }) => {
        const card = document.createElement('div');
        card.className = 'pqr-img-card';
        const img = document.createElement('img');
        img.src = url;
        img.alt = label;
        img.title = label;
        img.addEventListener('click', () => openImageLightbox(url, label));
        const caption = document.createElement('div');
        caption.textContent = label;
        card.appendChild(img);
        card.appendChild(caption);
        host.appendChild(card);
      });
    }
    renderImageTabs();
  };

  const resetImages = (index) => {
    // v3.8.119: 이전 글 이미지 유지, 새 글 빈 그룹 추가 + 자동 활성
    if (!imagesByIndex.has(index)) imagesByIndex.set(index, []);
    showImagesFor(index);
    closeImageLightbox();
  };

  const addImage = (payload) => {
    if (!imageAccepting || closed) return;
    const payloadToken = String(payload?.queueImageToken || payload?.runToken || '');
    if (currentImageToken && !payloadToken) {
      log(`출처가 불명확한 이미지 이벤트 무시: ${payload?.label || payload?.kind || '이미지'}`);
      return;
    }
    if (payloadToken && currentImageToken && payloadToken !== currentImageToken) {
      log(`이전 글 이미지 이벤트 무시: ${payload?.label || payload?.kind || '이미지'}`);
      return;
    }
    const url = payload?.url || payload?.dataUrl || '';
    if (!url) return;
    const label = payload?.label || payload?.kind || items[currentIndex]?.keyword || '이미지';

    // v3.8.119: 현재 진행 글(currentIndex)에 저장
    if (!imagesByIndex.has(currentIndex)) imagesByIndex.set(currentIndex, []);
    imagesByIndex.get(currentIndex).push({ url, label });

    // 사용자가 현재 글 탭을 보고 있으면 DOM에 즉시 추가, 다른 탭 보고 있으면 카운트만 갱신
    if (activeViewIndex === currentIndex) {
      const host = document.getElementById('pqrImages');
      if (host) {
        host.querySelector('.pqr-image-empty')?.remove();
        const card = document.createElement('div');
        card.className = 'pqr-img-card';
        const img = document.createElement('img');
        img.src = url;
        img.alt = label;
        img.title = label;
        img.addEventListener('click', () => openImageLightbox(url, label));
        const caption = document.createElement('div');
        caption.textContent = label;
        card.appendChild(img);
        card.appendChild(caption);
        host.prepend(card);
      }
    }
    renderImageTabs();
    log(`이미지 미리보기 추가 (${currentIndex + 1}번 글): ${label}`);
  };

  document.getElementById('pqrLightboxClose')?.addEventListener('click', closeImageLightbox);
  document.getElementById('pqrImageLightbox')?.addEventListener('click', (e) => {
    if (e.target?.id === 'pqrImageLightbox') closeImageLightbox();
  });
  document.getElementById('pqrStopBtn')?.addEventListener('click', () => {
    const accepted = requestQueueStop('stop-button');
    if (accepted) {
      log('\uc0ac\uc6a9\uc790\uac00 \uc5f0\uc18d\ubc1c\ud589 \uc911\uc9c0\ub97c \uc694\uccad\ud588\uc2b5\ub2c8\ub2e4.');
      updateOverall(0, '\uc911\uc9c0 \uc694\uccad\ub428 - \ud604\uc7ac \uc791\uc5c5 \uc815\ub9ac \uc911');
    }
  });
  const lightboxKeyHandler = (e) => {
    if (e.key === 'Escape') closeImageLightbox();
  };
  document.addEventListener('keydown', lightboxKeyHandler);

  const unsubs = [];
  const api = window.blogger || window.electronAPI;
  try {
    if (api?.onProgress) {
      unsubs.push(api.onProgress((p) => {
        const sub = Number(p?.p ?? p?.percent ?? 0);
        const label = p?.label || p?.message || '진행 중';
        updateOverall(Number.isFinite(sub) ? sub : 0, `${currentIndex + 1}/${items.length} · ${label}`);
      }));
    }
    if (api?.onSwImageGenerated) {
      unsubs.push(api.onSwImageGenerated(addImage));
    }
    if (api?.onLog) {
      unsubs.push(api.onLog((line) => {
        if (/QUEUE|DROPSHOT|NANO|PROGRESS|발행|이미지|썸네일/i.test(String(line || ''))) log(line);
      }));
    }
  } catch (e) {
    console.warn('[QUEUE-RUN] progress subscribe failed:', e);
  }

  let finished = false; // finish() 호출 여부
  let lastStatus = 'running'; // 'running' | 'success' | 'error'

  const cleanup = () => {
    closed = true;
    unsubs.forEach(fn => { try { fn?.(); } catch {} });
    document.removeEventListener('keydown', lightboxKeyHandler);
    hideQueueMiniBar();
  };

  // v3.8.140: 진행 중 닫기 → 모달 숨김 + 미니바 표시 (cleanup X)
  //          완료/실패 후 닫기 → 완전 종료 (cleanup + 미니바 제거)
  document.getElementById('pqrCloseBtn')?.addEventListener('click', () => {
    if (finished) {
      // 완료 상태 — 완전 종료
      cleanup();
      modal?.remove();
    } else {
      // 진행 중 — 모달 숨기고 미니바로
      if (modal) modal.style.display = 'none';
      const pctEl = document.getElementById('pqrProgressPct');
      const textEl = document.getElementById('pqrProgressText');
      const pct = parseInt((pctEl?.textContent || '0').replace('%', ''), 10) || 0;
      showQueueMiniBar();
      updateQueueMiniBar({
        pct,
        label: '연속발행 진행 중…',
        detail: textEl?.textContent || `${completed}/${items.length}`,
        status: 'running',
      });
    }
  });

  log(`연속발행 시작 준비: ${items.length}개`);
  updateOverall(0, '대기열 준비 완료');

  return {
    log,
    setCurrent(index, token = '') {
      currentIndex = index;
      currentImageToken = String(token || '');
      imageAccepting = true;
      resetImages(index);
      setItemStatus(index, 'running', '진행 중');
      updateOverall(0, `${index + 1}/${items.length} · 시작`);
    },
    markDone(index, message = '완료') {
      imageAccepting = false;
      completed = Math.max(completed, index + 1);
      setItemStatus(index, 'done', message);
      if (index < items.length - 1) resetImages(index + 1);
      updateOverall(0, `${completed}/${items.length} 완료`);
    },
    markFailed(index, message = '실패') {
      imageAccepting = false;
      completed = Math.max(completed, index + 1);
      setItemStatus(index, 'failed', message);
      if (index < items.length - 1) resetImages(index + 1);
      updateOverall(0, `${completed}/${items.length} 처리`);
    },
    markStopped(index, message = '\uc911\uc9c0') {
      imageAccepting = false;
      setItemStatus(index, 'stopped', message);
      updateOverall(0, '\uc911\uc9c0\ub428');
    },
    /**
     * @param {string} message
     * @param {'success'|'error'|'stopped'} [status] decided from the counts by the caller. Without it the old
     *   word test is the fallback (preflight failure messages), but the queue loop always passes it: "실패 0개"
     *   in a stopped summary used to turn the label into "일부 실패".
     */
    finish(message, status) {
      const stoppedRun = status === 'stopped';
      // A stopped run keeps its real progress (완료 0 · 남은 4 must not read 100%).
      if (!stoppedRun) completed = items.length;
      finished = true;
      lastStatus = status || (/실패/.test(message || '') ? 'error' : 'success');
      updateOverall(stoppedRun ? 0 : 100, message || '전체 완료');
      log(message || '전체 완료');
      // v3.8.140: 완료 후 미니바도 완료 상태로 표시 (사용자가 클릭해서 결과 확인 가능)
      if (!stoppedRun) {
        updateQueueMiniBar({
          pct: 100,
          label: queueStatusLabel(lastStatus),
          detail: message || '전체 완료',
          status: lastStatus,
        });
      }
    },
    cleanup,
  };
}

async function runOneQueueItem(item) {
  const maxWaitMs = 45 * 60 * 1000;
  const stopSignal = createQueueStopSignal();
  if (typeof window.runPosting === 'function') {
    try {
      return await Promise.race([
        Promise.resolve(window.runPosting()).then((runResult) => {
          const publishResult = runResult || window.__lastPublishResult || {};
          return {
            timeout: false,
            source: 'runPosting',
            result: publishResult,
            ok: publishResult?.ok === true,
            error: publishResult?.error || '',
          };
        }),
        stopSignal.promise,
        new Promise(resolve => setTimeout(() => resolve({ timeout: true }), maxWaitMs)),
      ]);
    } finally {
      stopSignal.cleanup();
    }
  }

  const btn = document.getElementById('publishBtn') || document.querySelector('[data-action="publish"]');
  if (!btn) {
    stopSignal.cleanup();
    throw new Error('발행 버튼을 찾지 못했습니다.');
  }
  const completion = new Promise((resolve) => {
    const handler = (e) => {
      window.removeEventListener('bgpt:publish-complete', handler);
      clearTimeout(timer);
      const publishResult = e?.detail?.result || e?.detail || {};
      resolve({
        timeout: false,
        detail: e?.detail,
        result: publishResult,
        ok: publishResult?.ok === true,
        error: publishResult?.error || '',
      });
    };
    const timer = setTimeout(() => {
      window.removeEventListener('bgpt:publish-complete', handler);
      resolve({ timeout: true });
    }, maxWaitMs);
    window.addEventListener('bgpt:publish-complete', handler);
  });
  btn.click();
  try {
    return await Promise.race([completion, stopSignal.promise]);
  } finally {
    stopSignal.cleanup();
  }
}

function bindModalEvents() {
  // 간격 컨트롤 동기화
  hydrateIntervalControlsFromStorage();
  document.getElementById('pq-interval-mode')?.addEventListener('change', () => syncIntervalControl());
  document.getElementById('pq-interval-value')?.addEventListener('input', () => syncIntervalControl());
  document.getElementById('pq-interval-value')?.addEventListener('change', () => syncIntervalControl());
  syncIntervalControl();
  ensureQueueFolderImagePanel();

  // v3.8.145: Tistory 일괄 카테고리 dropdown — 환경설정 #tistoryDefaultCategory option 자동 복제
  // v3.8.146: WordPress 일괄 카테고리 dropdown도 같이 — #wpCategory option 자동 복제
  const cloneEnvOptions = (bulkSelId, envSelId) => {
    try {
      const bulk = document.getElementById(bulkSelId);
      const env = document.getElementById(envSelId);
      if (!bulk || !env) return;
      Array.from(env.options).forEach((o) => {
        if (!o.value) return;
        const opt = document.createElement('option');
        opt.value = o.value;
        opt.textContent = o.textContent;
        bulk.appendChild(opt);
      });
    } catch {}
  };
  cloneEnvOptions('pq-bulk-tistory-category', 'tistoryDefaultCategory');
  cloneEnvOptions('pq-bulk-wp-category', 'wpCategory');

  // v3.8.150: 환경설정 라디오 platform 기준으로 일괄 dropdown 조건부 노출
  //   WP 선택: WordPress 카테고리만 / Tistory 선택: Tistory 카테고리·공개상태 / Blogger 선택: 둘 다 숨김
  const updateBulkPlatformVisibility = () => {
    /**
     * v3.8.547 — 일괄 플랫폼 칸이 생겼으므로 그 값이 우선이다.
     * 여기서 Tistory 로 일괄 변경하려는데 카테고리·공개상태 칸이 환경설정(예: WordPress)
     * 기준으로 숨어 있으면, 플랫폼만 바뀌고 카테고리는 못 고르는 반쪽이 된다.
     */
    const bulkPick = normalizeQueuePlatform(document.getElementById('pq-bulk-platform')?.value || '');
    const hasBulkPick = !!(document.getElementById('pq-bulk-platform')?.value || '').trim();
    const current = hasBulkPick
      ? bulkPick
      : (document.querySelector('input[name="platform"]:checked')?.value || 'blogger').toLowerCase();
    const isWP = current === 'wordpress';
    const isTistory = current === 'tistory';
    const wpWrap = document.getElementById('pq-bulk-wp-cat-wrap');
    const tisCatWrap = document.getElementById('pq-bulk-tistory-cat-wrap');
    const tisVisWrap = document.getElementById('pq-bulk-tistory-vis-wrap');
    if (wpWrap) wpWrap.style.display = isWP ? 'flex' : 'none';
    if (tisCatWrap) tisCatWrap.style.display = isTistory ? 'flex' : 'none';
    if (tisVisWrap) tisVisWrap.style.display = isTistory ? 'flex' : 'none';
  };
  updateBulkPlatformVisibility();
  // 환경설정 라디오 변경 감지 — 모달이 열려 있을 때 즉시 반영
  document.querySelectorAll('input[name="platform"]').forEach((r) => {
    r.addEventListener('change', updateBulkPlatformVisibility);
  });
  // v3.8.547: 일괄 플랫폼 칸 변경도 같은 갱신을 탄다
  document.getElementById('pq-bulk-platform')?.addEventListener('change', updateBulkPlatformVisibility);

  // v3.8.137: 발행 방식 = 예약 발행 선택 시 날짜/시간 input 자동 노출
  const bulkPostingSelect = document.getElementById('pq-bulk-posting');
  const bulkScheduleWrap = document.getElementById('pq-bulk-schedule-wrap');
  const bulkScheduleInput = document.getElementById('pq-bulk-schedule');
  const toggleBulkSchedule = () => {
    if (!bulkScheduleWrap) return;
    bulkScheduleWrap.style.display = bulkPostingSelect?.value === 'schedule' ? 'flex' : 'none';
    if (bulkPostingSelect?.value === 'schedule' && bulkScheduleInput && !bulkScheduleInput.value) {
      // 기본값: 1시간 뒤 정각
      const d = new Date(Date.now() + 60 * 60 * 1000);
      d.setMinutes(0, 0, 0);
      const pad = (n) => String(n).padStart(2, '0');
      bulkScheduleInput.value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
  };
  bulkPostingSelect?.addEventListener('change', toggleBulkSchedule);
  toggleBulkSchedule();
  // v3.8.549: 일괄 예약 시간에도 같은 [📅 달력 열기] + 시/분 드롭다운을 붙인다
  try {
    if (bulkScheduleInput) enhanceAllScheduleInputs(bulkScheduleInput.parentElement || document);
  } catch (e) { console.warn('[QUEUE] 일괄 예약 시간 도구 부착 실패:', e); }

  // 일괄 적용
  document.getElementById('pq-bulk-apply')?.addEventListener('click', () => {
    const m = document.getElementById('pq-bulk-mode')?.value;
    const t = document.getElementById('pq-bulk-thumb')?.value;
    const h = document.getElementById('pq-bulk-h2')?.value;
    const hm = document.getElementById('pq-bulk-h2-mode')?.value;
    // v3.8.770: "" = leave as is, 'on' = draw the text, 'off' = no text
    const bulkThumbText = document.getElementById('pq-bulk-thumb-text')?.value || '';
    const bulkH2Text = document.getElementById('pq-bulk-h2-text')?.value || '';
    const c = document.getElementById('pq-bulk-cta')?.value;
    const p = document.getElementById('pq-bulk-platform')?.value;
    const pm = document.getElementById('pq-bulk-posting')?.value;
    const sc = document.getElementById('pq-bulk-section')?.value;
    const title = document.getElementById('pq-bulk-title')?.value;
    const tone = document.getElementById('pq-bulk-tone')?.value;
    const fact = document.getElementById('pq-bulk-fact')?.value;
    const scheduleVal = (document.getElementById('pq-bulk-schedule')?.value || '').trim();
    // 📝 v3.8.751: 요청사항 일괄 적용. 비어 있으면 손대지 않는다(항목별 요청을 지우지 않는다).
    const bulkRequest = (document.getElementById('pq-bulk-request')?.value || '').trim();
    // v3.8.145: Tistory 카테고리/공개상태 일괄 적용
    const tistoryCat = document.getElementById('pq-bulk-tistory-category')?.value;
    const tistoryVis = document.getElementById('pq-bulk-tistory-visibility')?.value;
    // v3.8.146: WordPress 카테고리 일괄 적용
    const wpCat = document.getElementById('pq-bulk-wp-category')?.value;
    // 예약 발행 선택했는데 시간 비어있으면 경고
    if (pm === 'schedule' && !scheduleVal) {
      alert('⚠️ "예약 발행"을 선택했습니다 — 날짜·시간을 입력해주세요.');
      document.getElementById('pq-bulk-schedule')?.focus();
      return;
    }
    /**
     * ⚠️ v3.8.563 — **반대 방향도 막는다.**
     *
     * 사장님 실측(2026-08-25): "분명 다음날로 맞춰뒀는데" 워드프레스에서 보니 즉시발행이었다.
     *
     * 여기가 그 자리다. 아래 적용 루프는 이렇게 돼 있다:
     *     if (pm) item.postingMode = ...
     *     if (pm === 'schedule' && scheduleVal) item.scheduleDate = scheduleVal;
     * 발행 방식을 "(변경 안 함)"으로 두고 날짜만 넣으면 **두 줄 다 건너뛴다.**
     * 날짜를 분명히 입력했는데 아무 데도 안 들어가고, 발행 방식은 기본값 '즉시'로 남는다.
     * 그러면 payload 조립에서 `postingMode !== 'schedule'` 이라 예약 시각이 통째로 빠지고,
     * 백엔드는 예약 정보가 없으니 그냥 발행한다 — **경고 한 줄 없이.**
     *
     * 연속발행 모드에서는 메인 발행 탭이 숨겨져 있어(v3.8.117) 여기 말고는 바꿀 데도 없다.
     * 그래서 입력만 받고 조용히 버리는 이 조합을 아예 못 넘어가게 막는다.
     */
    if (scheduleVal && pm !== 'schedule') {
      alert(
        '⚠️ 예약 날짜·시간을 입력했는데 발행 방식이 "예약 발행"이 아닙니다.\n\n'
        + '이대로 적용하면 입력한 시각이 무시되고 글이 바로 발행됩니다.\n'
        + '발행 방식을 "예약 발행"으로 골라주세요.',
      );
      document.getElementById('pq-bulk-posting')?.focus();
      return;
    }
    STATE.keywords.forEach(item => {
      if (m) item.mode = m;
      if (t) item.thumb = normalizeThumbEngine(t);
      if (h === 'same') item.h2ImageSource = normalizeThumbEngine(item.thumb);
      else if (h) item.h2ImageSource = normalizeThumbEngine(h);
      if (hm) synchronizeQueueItemImageMode(item, hm);
      if (bulkThumbText) item.thumbnailNoText = bulkThumbText === 'off';
      if (bulkH2Text) item.h2TextIncluded = bulkH2Text === 'on';
      delete item.agentImageManaged;
      delete item.imageManagedBy;
      if (c) item.ctaMode = c;
      if (p) item.platform = normalizeQueuePlatform(p);
      if (pm) item.postingMode = normalizePostingMode(pm);
      if (sc) item.sectionCount = normalizeSectionCount(sc);
      if (title) applyTitleOptionToItem(item, title);
      if (tone) item.toneStyle = tone;
      if (fact) item.factCheckMode = fact;
      if (bulkRequest) item.userRequest = bulkRequest;   // v3.8.751
      // v3.8.137: 예약 발행 + 시간 입력 시 모든 항목에 일괄 적용 (발행 간격은 별도 옵션이 분산 처리)
      if (pm === 'schedule' && scheduleVal) item.scheduleDate = scheduleVal;
      // v3.8.145: Tistory 카테고리/공개상태 일괄 적용
      if (tistoryCat) item.tistoryCategory = tistoryCat;
      if (tistoryVis) item.tistoryVisibility = tistoryVis;
      // v3.8.146: WordPress 카테고리 일괄 적용
      if (wpCat) item.wordpressCategory = wpCat;
      if (item.mode === 'adsense') item.ctaMode = 'none';
      if (item.ctaMode === 'manual') ensureItemManualCta(item);
      touchItemSnapshot(item);
    });
    persistQueue();
    refreshList();
  });

  /**
   * 📝 v3.8.751 — 요청사항만 전부 지운다.
   * 일괄 적용 칸은 "비우면 변경 안 함"이라 **지우는 길이 따로 있어야** 한다.
   * 없으면 항목을 하나씩 열어 지워야 하고, 그러다 하나를 빠뜨리면 그 글만 옛 요청으로 나간다.
   */
  document.getElementById('pq-bulk-request-clear')?.addEventListener('click', () => {
    const withRequest = STATE.keywords.filter((item) => String(item.userRequest || '').trim());
    if (withRequest.length === 0) {
      alert('요청사항이 적힌 항목이 없습니다.');
      return;
    }
    if (!confirm(`대기열 ${withRequest.length}개 항목의 요청사항을 모두 지울까요?\n(다른 설정은 그대로입니다)`)) return;
    STATE.keywords.forEach((item) => {
      item.userRequest = '';
      touchItemSnapshot(item);
    });
    const bulkBox = document.getElementById('pq-bulk-request');
    if (bulkBox) bulkBox.value = '';
    persistQueue();
    refreshList();
  });

  // v3.8.151: 각 카테고리 dropdown 옆 🔄 동기화 — 환경설정에서 카테고리 다시 불러와 큐 dropdown에 반영
  const syncDropdownFromEnv = (bulkSelId, envSelId) => {
    try {
      const bulk = document.getElementById(bulkSelId);
      const env = document.getElementById(envSelId);
      if (!bulk || !env) return;
      // 현재 선택값 보존
      const currentVal = bulk.value;
      // "변경 안 함" 외 모두 제거
      Array.from(bulk.options).slice(1).forEach((o) => o.remove());
      // 환경설정 option 추가
      Array.from(env.options).forEach((o) => {
        if (!o.value) return;
        const opt = document.createElement('option');
        opt.value = o.value;
        opt.textContent = o.textContent;
        bulk.appendChild(opt);
      });
      // 선택값 복원 (있으면)
      if (currentVal && Array.from(bulk.options).some(o => o.value === currentVal)) {
        bulk.value = currentVal;
      }
    } catch {}
  };
  // v3.8.153: 동기화 버튼 = env 파일에서 직접 자격증명 읽기 → 직접 fetch IPC 호출 → dropdown 채우기
  //   환경설정 모달 input element 의존성 제거 (모달 안 열려있어도 동작)
  const setBtnLoading = (btn, loading, defaultText = '🔄 동기화') => {
    if (!btn) return;
    if (loading) {
      btn.dataset.origText = btn.textContent;
      btn.textContent = '⏳ 불러오는 중...';
      btn.disabled = true;
    } else {
      btn.textContent = btn.dataset.origText || defaultText;
      btn.disabled = false;
    }
  };
  const fillDropdownWithCategories = (selId, categories, keyField = 'id', labelField = 'name') => {
    const sel = document.getElementById(selId);
    if (!sel) return;
    const currentVal = sel.value;
    Array.from(sel.options).slice(1).forEach((o) => o.remove());
    categories.forEach((cat) => {
      const opt = document.createElement('option');
      opt.value = String(cat[keyField] || cat.id || cat.value || '');
      opt.textContent = String(cat[labelField] || cat.name || cat.label || opt.value);
      sel.appendChild(opt);
    });
    if (currentVal && Array.from(sel.options).some((o) => o.value === currentVal)) {
      sel.value = currentVal;
    }
  };

  document.getElementById('pq-bulk-wp-cat-sync')?.addEventListener('click', async () => {
    const btn = document.getElementById('pq-bulk-wp-cat-sync');
    setBtnLoading(btn, true);
    try {
      // env 파일에서 자격증명 직접 로드 (환경설정 모달 input 의존 X)
      // v3.8.154: 응답 구조 {ok, data} + 대문자 언더스코어 키 (WORDPRESS_SITE_URL) 정확 처리
      const envRes = await (window.electronAPI?.envLoad?.() || window.electronAPI?.getEnv?.());
      const env = envRes?.data || envRes?.env || envRes || {};
      // env 파일 저장 시 wordpressSiteUrl → WORDPRESS_SITE_URL로 변환되므로 대문자 우선
      const wpUrl = env.WORDPRESS_SITE_URL || env.wordpressSiteUrl || env.wpSiteUrl || env.WP_SITE_URL;
      const wpUsername = env.WORDPRESS_USERNAME || env.wordpressUsername || env.wpUsername || env.WP_USERNAME;
      const wpPassword = env.WORDPRESS_PASSWORD || env.wordpressPassword || env.wpPassword || env.WP_PASSWORD || env.WORDPRESS_APP_PASSWORD;
      console.log('[QUEUE-SYNC] env 자격증명 확인:', { hasUrl: !!wpUrl, hasUser: !!wpUsername, hasPw: !!wpPassword, envKeys: Object.keys(env).filter(k => k.toUpperCase().includes('WORD') || k.toUpperCase().includes('WP')) });
      if (!wpUrl || !wpUsername || !wpPassword) {
        const missing = [];
        if (!wpUrl) missing.push('URL');
        if (!wpUsername) missing.push('사용자명');
        if (!wpPassword) missing.push('비밀번호');
        alert('WordPress 연결 정보 누락: ' + missing.join(', ') + '\n환경설정에서 저장 후 다시 시도해주세요.');
        return;
      }
      const result = await window.electronAPI.loadWpCategories({ wpUrl, wpUsername, wpPassword });
      if (result?.ok && Array.isArray(result.categories)) {
        fillDropdownWithCategories('pq-bulk-wp-category', result.categories, 'id', 'name');
        // 환경설정 select에도 같이 반영 (default 설정용)
        fillDropdownWithCategories('wpCategory', result.categories, 'id', 'name');
        console.log(`[QUEUE] ✅ WordPress 카테고리 ${result.categories.length}개 불러옴`);
      } else {
        alert('WP 카테고리 불러오기 실패: ' + (result?.error || '응답 없음'));
      }
    } catch (e) {
      console.warn('[QUEUE] WP 카테고리 동기화 실패:', e);
      alert('WP 카테고리 불러오기 실패: ' + (e?.message || e));
    } finally {
      setBtnLoading(btn, false);
    }
  });

  document.getElementById('pq-bulk-tistory-cat-sync')?.addEventListener('click', async () => {
    const btn = document.getElementById('pq-bulk-tistory-cat-sync');
    setBtnLoading(btn, true);
    try {
      // Tistory는 fetch IPC가 환경설정 함수에 묶여 있음 — 그래도 호출 가능
      const fn = window.loadTistoryCategoriesFromSettings;
      if (typeof fn === 'function') {
        await fn();
        // 결과는 #tistoryDefaultCategory에 들어가니 거기서 복제
        syncDropdownFromEnv('pq-bulk-tistory-category', 'tistoryDefaultCategory');
      } else {
        alert('티스토리 카테고리 로드 함수가 준비되지 않았어요. 환경설정 탭에서 한 번 로그인해주세요.');
      }
    } catch (e) {
      console.warn('[QUEUE] Tistory 카테고리 동기화 실패:', e);
      alert('Tistory 카테고리 불러오기 실패: ' + (e?.message || e));
    } finally {
      setBtnLoading(btn, false);
    }
  });

  // 큐 비우기
  document.getElementById('pq-action-clear')?.addEventListener('click', () => {
    if (!confirm('대기열을 비우시겠습니까?')) return;
    STATE.keywords = [];
    persistQueue();
    refreshList();
    syncBadge();
  });

  // 스케줄 추가 — 사용자가 선택한 발행 간격 사용
  document.getElementById('pq-action-schedule')?.addEventListener('click', async () => {
    const enabled = STATE.keywords.filter(k => k.enabled && k.keyword.trim());
    if (enabled.length === 0) return alert('활성화된 키워드가 없습니다.');
    enabled.forEach(item => applySnapshotToItem(item));
    // v3.8.563: 일괄 편집에 골라 놓고 [⚡ 일괄 적용]을 안 누른 채 시작하는 걸 막는다
    if (blockOnUnappliedBulkSchedule(enabled)) return;
    if (!validateQueueManualCtas(enabled)) return;

    /**
     * 🗓️ v3.8.545 — 예약발행은 "생성 시각"과 "발행 시각"이 다른 일이다.
     *
     * 사장님 지적: "예약발행을 하면 7분 발행간격을 지킬 필요 없지 않니?"
     * 맞는 말이었다. 7분은 발행이 아니라 **생성** 때문에 생긴 값이다
     * (PQ_INTERVAL_FLOORS 주석 — 이미지 엔진 레이트리밋·브라우저 자동화·쿠팡 조회).
     * 그런데 예전엔 두 시각이 한 값이라, 발행 시각까지 7분씩 벌어졌다.
     *
     *   생성 시각(generateAt)      : 지금부터 레이트리밋 간격으로 순차 — 바닥값 유지
     *   발행 시각(scheduleDateTime): 사장님이 정한 대로 — 바닥값 없음(1분 간격도 가능)
     *
     * 생성이 끝나면 아직 미래인 발행 시각을 플랫폼 예약으로 올리므로,
     * 생성만 끝나면 앱을 꺼도 발행된다.
     */
    const genIntervalMs = getQueueMinPublishIntervalMs(enabled);
    const intervalReason = getQueueIntervalReason(enabled);
    const schedIntervalMode = document.getElementById('pq-interval-mode')?.value || 'minutes';
    // 무작위 모드는 4~8시간이라 바닥값이 의미 없다 — 기존 동작 그대로 둔다.
    const pubIntervalMs = schedIntervalMode === 'random' ? null : getRawIntervalMs();

    /**
     * 🕐 v3.8.546 — 항목마다 찍어둔 "예약 시간"을 그대로 쓴다.
     *
     * 사장님: "아니 예약발행인데?? 원하는시간대에 예약하는 발행말이야"
     * 맞다. 큐 카드에는 예약 시간 입력칸(.pq-item-schedule)이 **이미 있었고**,
     * 값도 잘 저장되고 칩으로도 보였는데, 정작 스케줄을 만들 때 그 값을 버리고
     * 간격으로 시각을 다시 계산하고 있었다. 찍어도 안 먹히니 예약발행이 아니었다.
     *   (또 조용한 미배선 — 입력은 받는데 쓰는 곳이 없었다)
     *
     * 이제 두 갈래로 나눈다:
     *   · 카드에서 직접 고른 시각(scheduleDateManual) → **그 시각 그대로**
     *   · 안 고른 항목                                → 예전처럼 간격으로 자동 배치
     * 섞어 써도 된다. 자동 배치 커서는 자동인 항목에서만 전진하므로
     * 직접 고른 시각이 자동 배치 순서를 밀어내지 않는다.
     */
    const autoBaseMs = (() => {
      // 일괄 편집으로 넣은 시각(= 시작 시각)이 있으면 그걸 기준으로 벌린다
      const inherited = enabled
        .filter(it => !it.scheduleDateManual)
        .map(queueItemScheduleMs)
        .filter(v => v !== null && v > Date.now());
      return inherited.length ? Math.min(...inherited) : getScheduleBaseDate().getTime();
    })();

    let cursor = autoBaseMs;
    const plan = enabled.map((it) => {
      const manualMs = it.scheduleDateManual ? queueItemScheduleMs(it) : null;
      if (manualMs !== null) return { it, publishMs: manualMs, manual: true };
      const publishMs = cursor;
      cursor += (pubIntervalMs === null ? getIntervalMs({ minMs: genIntervalMs }) : pubIntervalMs);
      return { it, publishMs, manual: false };
    });

    /**
     * 생성 순서는 **발행 시각 순**이다 — 먼저 나갈 글부터 만든다.
     * 큐에 넣은 순서대로 만들면, 뒤에 넣었지만 먼저 나가야 할 글이
     * 제 발행 시각을 넘긴 뒤에 만들어져 즉시발행으로 떨어진다.
     */
    const genOrder = new Map();
    [...plan].sort((a, b) => a.publishMs - b.publishMs).forEach((p, rank) => genOrder.set(p.it, rank));

    const genStartMs = Date.now(); // 첫 글은 다음 30초 틱에 바로 생성 시작
    const lateItems = []; // 발행 시각이 제 생성 시각보다 이른 항목 = 진짜 예약이 못 된다
    let genCursor = genStartMs;

    const newSchedules = plan.map(({ it, publishMs }, i) => {
      const d = new Date(publishMs);
      const scheduleDateIso = d.toISOString();
      const genMs = genStartMs + (genOrder.get(it) || 0) * genIntervalMs;
      const generateAtIso = new Date(genMs).toISOString();
      genCursor = Math.max(genCursor, genMs);
      if (publishMs <= genMs) lateItems.push(it.keyword);
      const postingMode = normalizePostingMode(it.postingMode || getCurrentPostingMode());
      const platform = normalizeQueuePlatform(it.platform || getCurrentPublishPlatform());
      const itemMode = it.mode || 'external';
      const isAdsense = itemMode === 'adsense';
      const h2Sections = getDefaultH2Sections();
      const h2ImageMode = normalizeH2ImageMode(it.h2ImageMode || 'all');
      const payload = buildQueuePayloadOverrides(it, scheduleDateIso);
      const item = {
        id: Date.now() + i,
        topic: it.keyword,
        keywords: [it.keyword],
        date: d.toISOString().slice(0, 10),
        time: d.toTimeString().slice(0, 5),
        scheduleDateTime: scheduleDateIso,
        generateAt: generateAtIso, // v3.8.545: 앱이 깨어나 글을 만드는 시각 (발행 시각과 별개)
        contentMode: itemMode,
        ctaMode: isAdsense ? 'none' : it.ctaMode,
        manualCtas: payload.manualCtas,
        publishType: postingMode,
        postingMode,
        scheduleDate: postingMode === 'schedule' ? scheduleDateIso : undefined,
        thumbnailMode: payload.thumbnailMode,
        platform,
        h2Images: payload.h2Images,
        h2ImageSource: payload.h2ImageSource,
        leonardoModel: it.leonardoModel || 'seedream-4.5',
        h2ImageMode,
        h2ImageSections: h2Sections,
        skipImages: h2ImageMode === 'none',
        sourceUrl: it.contentUrl || it.sourceUrl || undefined,
        contentUrl: it.contentUrl || it.sourceUrl || undefined,
        manualCrawlUrls: (it.contentUrl || it.sourceUrl) ? [it.contentUrl || it.sourceUrl] : undefined,
        payload,
        settingsSnapshot: snapshotFromItem(it),
        adsenseMinScore: isAdsense ? 78 : undefined,
        adsenseScoreGate: isAdsense ? true : undefined,
        adsensePolicyScan: isAdsense ? true : undefined,
        adsenseHardeningScan: isAdsense ? true : undefined,
        status: 'pending',
        createdAt: new Date().toISOString(),
        fromQueue: true,
      };
      return item;
    });
    // 발행 시각 순으로 정렬해 저장 — 목록·안내가 실제 나가는 순서와 같아야 한다
    newSchedules.sort((a, b) => new Date(a.scheduleDateTime).getTime() - new Date(b.scheduleDateTime).getTime());

    try {
      const existing = JSON.parse(localStorage.getItem('scheduledPosts') || '[]');
      localStorage.setItem('scheduledPosts', JSON.stringify([...existing, ...newSchedules]));
      if (window.electronAPI?.addSchedule) {
        for (const schedule of newSchedules) {
          await window.electronAPI.addSchedule({
            topic: schedule.topic,
            keywords: Array.isArray(schedule.keywords) ? schedule.keywords : [schedule.topic],
            platform: schedule.platform === 'blogspot' ? 'blogger' : schedule.platform,
            publishType: schedule.publishType || 'schedule',
            scheduleDateTime: schedule.scheduleDateTime,
            // v3.8.545: 이 줄이 빠지면 스케줄러가 발행 시각에 깨어나 즉시발행으로 되돌아간다
            generateAt: schedule.generateAt,
            payload: {
              ...(schedule.payload || {}),
              scheduleDate: schedule.scheduleDateTime,
              scheduleDateTime: schedule.scheduleDateTime,
              generateAt: schedule.generateAt,
              settingsSnapshot: schedule.settingsSnapshot,
            },
            maxRetries: 3,
          });
        }
        try { await window.electronAPI.startScheduleMonitoring?.(); } catch {}
      }
      /**
       * v3.8.545 — 두 시각을 나눠서 알린다.
       * "앱을 언제까지 켜둬야 하나"가 사장님이 실제로 알아야 할 정보다.
       */
      const lastGenStart = new Date(genCursor);
      const manualCount = plan.filter(p => p.manual).length;
      const lateNote = lateItems.length
        ? `\n\n⚠️ ${lateItems.length}개는 발행 시각이 제 생성 시각보다 일러서, 예약이 아니라 만들어지는 대로 바로 나갑니다.`
          + `\n   (${lateItems.slice(0, 3).join(', ')}${lateItems.length > 3 ? ` 외 ${lateItems.length - 3}개` : ''})`
          + `\n   그 항목의 예약 시간을 ${lastGenStart.toLocaleString('ko-KR')} 이후로 옮기면 예약으로 나갑니다.`
        : '';
      alert(
        `✅ ${newSchedules.length}개 스케줄 추가됨`
        + (manualCount ? ` (${manualCount}개는 직접 고른 시각 그대로)` : '')
        + `\n\n`
        + `🖊️ 생성: 지금부터 순차 — 앞 글이 끝나면 바로 다음 글\n`
        + `   최소 간격 ${formatIntervalMs(genIntervalMs)} (${intervalReason}) · 생성이 더 오래 걸리면 그만큼만 걸립니다\n`
        + `   마지막 글 생성 시작 ${lastGenStart.toLocaleString('ko-KR')} 무렵 — 그때까지 앱을 켜두세요\n\n`
        + `🗓️ 발행: ${newSchedules[0].date} ${newSchedules[0].time} ~ `
        + `${newSchedules[newSchedules.length - 1].date} ${newSchedules[newSchedules.length - 1].time}\n`
        + `   생성이 끝나면 플랫폼 예약으로 올라가므로 앱을 꺼도 발행됩니다.`
        + lateNote,
      );
      /**
       * 📝 v3.8.751 — 스케줄에 넘긴 요청사항은 예약 payload 안에 이미 저장됐다.
       * 화면 칸에 남겨 두면 다음 글에 또 실린다 — 발행과 같은 규칙으로 비운다.
       */
      try {
        const noteBox = document.getElementById('userRequestNote');
        if (noteBox) noteBox.value = '';
        const warnBox = document.getElementById('userRequestWarn');
        if (warnBox) { warnBox.style.display = 'none'; warnBox.innerHTML = ''; }
        const bulkBox = document.getElementById('pq-bulk-request');
        if (bulkBox) bulkBox.value = '';
      } catch (e) { /* ignore */ }
      STATE.keywords = [];
      persistQueue();
      close();
      syncBadge();
    } catch (e) {
      alert('❌ 스케줄 저장 실패: ' + (e?.message || e));
    }
  });

  // 즉시 순차 발행 — 사용자가 선택한 발행 간격 사용
  document.getElementById('pq-action-publish')?.addEventListener('click', async () => {
    const enabled = STATE.keywords.filter(k => k.enabled && k.keyword.trim());
    if (enabled.length === 0) return alert('활성화된 키워드가 없습니다.');
    enabled.forEach(item => applySnapshotToItem(item));
    // v3.8.563: 일괄 편집에 골라 놓고 [⚡ 일괄 적용]을 안 누른 채 시작하는 걸 막는다
    if (blockOnUnappliedBulkSchedule(enabled)) return;
    if (!validateQueueManualCtas(enabled)) return;
    persistQueue();
    const intervalMode = document.getElementById('pq-interval-mode')?.value || 'hours';
    const minIntervalMs = getQueueMinPublishIntervalMs(enabled);
    const rawFixedIntervalMs = getRawIntervalMs();
    const fixedIntervalMs = getIntervalMs({ minMs: minIntervalMs });
    const corrected = intervalMode !== 'random' && rawFixedIntervalMs < minIntervalMs;
    const intervalLabel = intervalMode === 'random'
      ? `4-8시간 무작위 (${getQueueIntervalReason(enabled)} 적용)`
      : `${formatIntervalMs(fixedIntervalMs)}${corrected ? ' · 자동 보정됨' : ''}`;
    // v3.8.167: 연속발행 시작 시 503 회복 시간 주의사항 모달
    const proceed = await new Promise((resolve) => {
      const modalId = 'pq-precheck-modal';
      document.getElementById(modalId)?.remove();
      const html = `
<div id="${modalId}" style="position:fixed;inset:0;z-index:100001;background:rgba(2,6,23,0.86);backdrop-filter:blur(10px);display:flex;align-items:center;justify-content:center;padding:20px;">
  <div style="width:min(640px,100%);background:linear-gradient(135deg,#0f172a,#1e293b);border:1px solid rgba(99,102,241,0.4);border-radius:16px;box-shadow:0 24px 60px rgba(0,0,0,0.7);padding:28px;color:#f1f5f9;font-family:'Noto Sans KR',sans-serif;">
    <div style="display:flex;align-items:center;gap:14px;margin-bottom:18px;">
      <div style="width:48px;height:48px;border-radius:12px;background:linear-gradient(135deg,#6366f1,#8b5cf6);display:flex;align-items:center;justify-content:center;font-size:24px;">⚡</div>
      <div>
        <h2 style="margin:0;font-size:20px;font-weight:900;">연속발행 시작 전 확인</h2>
        <p style="margin:4px 0 0 0;color:#94a3b8;font-size:12px;">발행 진행 사항</p>
      </div>
    </div>
    <div style="background:rgba(15,23,42,0.6);border:1px solid rgba(148,163,184,0.2);border-radius:10px;padding:16px;margin-bottom:14px;">
      <div style="display:flex;justify-content:space-between;color:#cbd5e1;font-size:13px;margin-bottom:8px;"><span>📋 발행 글 수</span><strong style="color:#fbbf24;">${enabled.length}개</strong></div>
      <div style="display:flex;justify-content:space-between;color:#cbd5e1;font-size:13px;margin-bottom:8px;"><span>⏰ 글 사이 간격</span><strong style="color:#a5f3fc;">${escHtml(intervalLabel)}</strong></div>
      <div style="display:flex;justify-content:space-between;color:#cbd5e1;font-size:13px;"><span>🖼️ 이미지 기준</span><strong style="color:#fcd34d;">${escHtml(getQueueIntervalReason(enabled))}</strong></div>
    </div>
    <div style="background:linear-gradient(135deg,rgba(251,191,36,0.12),rgba(245,158,11,0.08));border:1px solid rgba(251,191,36,0.35);border-radius:10px;padding:14px 16px;margin-bottom:14px;">
      <div style="color:#fbbf24;font-size:13px;font-weight:800;margin-bottom:8px;">⚠️ Gemini 503 과부하 시 자동 대기</div>
      <div style="color:#fde68a;font-size:12px;line-height:1.6;">
        Google AI 서버 일시 과부하(503) 발생 시 <strong style="color:#fff;">사용자가 선택한 엔진 그대로</strong> 다음 시간만큼 자동 대기 후 재시도합니다:
      </div>
      <div style="display:flex;gap:6px;margin-top:10px;flex-wrap:wrap;">
        <span style="padding:4px 10px;background:rgba(15,23,42,0.6);border:1px solid rgba(251,191,36,0.3);border-radius:6px;font-size:11px;color:#fde68a;font-weight:700;">1차 2분</span>
        <span style="padding:4px 10px;background:rgba(15,23,42,0.6);border:1px solid rgba(251,191,36,0.3);border-radius:6px;font-size:11px;color:#fde68a;font-weight:700;">2차 5분</span>
        <span style="padding:4px 10px;background:rgba(15,23,42,0.6);border:1px solid rgba(251,191,36,0.3);border-radius:6px;font-size:11px;color:#fde68a;font-weight:700;">3차 10분</span>
        <span style="padding:4px 10px;background:rgba(15,23,42,0.6);border:1px solid rgba(251,191,36,0.3);border-radius:6px;font-size:11px;color:#fde68a;font-weight:700;">4차 20분</span>
        <span style="padding:4px 10px;background:rgba(15,23,42,0.6);border:1px solid rgba(251,191,36,0.3);border-radius:6px;font-size:11px;color:#fde68a;font-weight:700;">5차 30분</span>
        <span style="padding:4px 10px;background:rgba(239,68,68,0.16);border:1px solid rgba(239,68,68,0.35);border-radius:6px;font-size:11px;color:#fca5a5;font-weight:700;">총 최대 67분</span>
      </div>
      <div style="color:#fca5a5;font-size:11px;margin-top:10px;line-height:1.5;">
        ⚠️ 5회 모두 실패 시 해당 글은 실패로 표시되고 다음 글로 진행. 큰 과부하면 1~2시간 발행 멈추는 사례 있음.
      </div>
    </div>
    <div style="background:rgba(99,102,241,0.08);border:1px solid rgba(99,102,241,0.25);border-radius:10px;padding:12px 14px;margin-bottom:18px;color:#c7d2fe;font-size:12px;line-height:1.6;">
      💡 <strong>권장</strong>: 발행 간격 7분 이상 + AI 엔진은 평소 잘 되는 것 사용. 503 대기 시간이 합쳐지면 글당 평균 시간이 늘어남.
    </div>
    <div style="display:flex;gap:10px;">
      <button id="pq-precheck-cancel" style="flex:1;padding:12px;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.18);border-radius:10px;color:#cbd5e1;font-weight:800;cursor:pointer;">취소</button>
      <button id="pq-precheck-ok" style="flex:2;padding:12px;background:linear-gradient(135deg,#22c55e,#16a34a);border:none;border-radius:10px;color:#fff;font-weight:900;font-size:14px;cursor:pointer;box-shadow:0 6px 20px rgba(34,197,94,0.4);">⚡ 이해했어요 — 발행 시작</button>
    </div>
  </div>
</div>`;
      document.body.insertAdjacentHTML('beforeend', html);
      const cleanup = (result) => {
        document.getElementById(modalId)?.remove();
        resolve(result);
      };
      document.getElementById('pq-precheck-ok')?.addEventListener('click', () => cleanup(true));
      document.getElementById('pq-precheck-cancel')?.addEventListener('click', () => cleanup(false));
    });
    if (!proceed) return;
    close();
    const runModal = createQueueRunModal(enabled, intervalLabel);

    const agentPreflight = await verifyQueueAgentExecutionReadiness(runModal, enabled);
    if (!agentPreflight.ok) {
      runModal.finish(`실패: Agent 실행 준비 확인 실패 — ${agentPreflight.error}`);
      return;
    }

    const dropshotPreflight = await verifyQueueDropshotReadiness(runModal, enabled);
    if (!dropshotPreflight.ok) {
      runModal.finish(`실패: Dropshot 실행 준비 확인 실패 — ${dropshotPreflight.error}`);
      return;
    }

    // v3.8.383: 클러스터 키워드 분화 검사 — 생성 전 경고(차단 안 함).
    //   실측(2026-07-28): 수식어만 다른 키워드 4개("목돈 마법/목돈 마련 완벽/비법/비밀")가
    //   본문 유사도 0.47 글을 만들어 구글이 "중복 페이지"로 색인에서 탈락시켰다.
    //   토큰을 쓰기 전에 알려주면 비용과 색인 손실을 동시에 막는다.
    try {
      const clusterCheck = await window.electronAPI?.invoke?.('keywords:check-cluster', enabled.map((it) => it.keyword));
      if (clusterCheck && clusterCheck.ok === false) {
        runModal.log('⚠️ 키워드 중복 위험이 감지되었습니다 (발행은 계속 진행합니다):');
        (clusterCheck.warnings || []).forEach((w) => runModal.log(`   ${w}`));
      }
    } catch (clusterErr) {
      console.warn('[QUEUE] 키워드 분화 검사 스킵:', clusterErr?.message);
    }

    // 🛡️ v3.5.84: 큐 모드 플래그 — posting.js가 단발 모달 대신 누적하도록 신호
    // v3.8.382: 이전 실행에서 남은 인증 만료 플래그 초기화 (재로그인 후 재시작이 막히지 않도록)
    try { window.__agentAuthRevoked = false; } catch { /* noop */ }
    resetQueueStopRequest();
    const queueStartedAt = Date.now();
    window.__queueRunning = true;
    window.__queueProgressActive = true;
    updateQueueStopUi(false);
    try { window.clearQualityAccumulator?.(); } catch {}

    /**
     * 🗓️ v3.8.563 — 즉시 순차발행도 **항목에 찍어 둔 예약 시각**을 쓴다.
     *
     * 사장님 보고: "예약발행을 연속발행으로 하면 첫글은 예약이 되는데, 두번째글부터
     *   첫번째 글 예약발행한 시간부터 그냥 순차적으로 즉시발행이 되어버린다"
     *
     * 원인: 이 루프가 `item.scheduleDate` 를 **한 번도 안 읽었다.**
     *   메인 폼 #scheduleDateTime 하나만 보고 거기에 간격을 더해 시각을 다시 만들었다.
     *   그런데 연속발행 모드에서는 발행 탭이 숨겨져 있어(v3.8.117) 그 칸이 대개 비어 있고,
     *   비면 `지금+1시간` 으로 떨어진다. 그래서 카드에 찍거나 일괄편집으로 넣은 시각이
     *   통째로 버려지고, 2번째부터는 "기준시각 + 7분씩" 으로 줄줄이 나갔다.
     *   거기에 생성이 간격보다 오래 걸리면 예약 시각이 발행 순간엔 이미 과거라
     *   퍼블리셔가 "과거 날짜입니다. 즉시 발행합니다" 로 떨어뜨린다.
     *
     * ⚠️ 같은 버그를 v3.8.546 에서 [스케줄에 추가] 경로만 고치고 여기는 안 고쳤다.
     *    규칙을 그쪽과 똑같이 맞춘다 — 찍은 건 그대로, 안 찍은 것만 간격으로 자동 배치.
     */
    const scheduleBaseDate = (() => {
      // 카드에 직접 찍지 않은 항목들이 물려받은 시각(= 일괄편집으로 넣은 시작 시각)을 먼저 본다
      const inherited = enabled
        .filter((it) => !it.scheduleDateManual)
        .map(queueItemScheduleMs)
        .filter((v) => v !== null && v > Date.now());
      return inherited.length ? new Date(Math.min(...inherited)) : getScheduleBaseDate();
    })();
    let scheduleOffsetMs = 0;
    /** 자동 배치 항목이 발행 순간에 과거로 떨어지지 않도록 확보하는 최소 여유 */
    const MIN_SCHEDULE_LEAD_MS = 3 * 60 * 1000;
    const completedIds = new Set();
    const failedIds = new Set();

    try {
      for (let i = 0; i < enabled.length; i++) {
        if (isQueueStopRequested()) {
          runModal.log('\uc911\uc9c0 \uc694\uccad\uc73c\ub85c \ub0a8\uc740 \ub300\uae30\uc5f4\uc744 \uc2e4\ud589\ud558\uc9c0 \uc54a\uc2b5\ub2c8\ub2e4.');
          break;
        }
        const it = enabled[i];
        // An earlier job (e.g. one stopped a moment ago whose agent run is still winding down) holds the posting
        // lock. Starting now would fail instantly with already_running and then wait a whole interval for nothing.
        const earlier = await waitForPreviousRunToFinish({
          isLocked: () => !!window.__runPostingInFlight,
          isStopped: isQueueStopRequested,
          now: Date.now,
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          maxMs: 15 * 60 * 1000,
          onWait: (ms) => runModal.log(`앞 작업이 아직 끝나지 않아 기다립니다 (${Math.round(ms / 1000)}초째) — 끝나면 ${i + 1}번을 시작합니다`),
        });
        if (earlier.state === 'stopped') {
          runModal.log('중지 요청으로 앞 작업을 기다리다 멈춥니다.');
          break;
        }
        if (earlier.state === 'timeout') {
          runModal.log('앞 작업이 15분 안에 끝나지 않았습니다 — 그래도 시작해 보고, 막히면 사유를 적습니다.');
        }
        // v3.8.546: 간격은 "끝난 뒤 더 기다리는 시간"이 아니라 "시작과 시작 사이의 최소 간격"이다.
        //   그래서 항목이 시작한 시각을 재둔다 (아래 대기 계산에서 쓴다).
        const itemStartedAt = Date.now();

        // ── 이 항목의 예약 시각을 정한다 (v3.8.563) ──
        // 카드에 직접 찍은 시각이 있으면 **그 시각 그대로**. 없으면 기준시각 + 누적 간격.
        const itemPostingMode = normalizePostingMode(it.postingMode || getCurrentPostingMode());
        const manualScheduleMs = it.scheduleDateManual ? queueItemScheduleMs(it) : null;
        let scheduleMs = manualScheduleMs !== null
          ? manualScheduleMs
          : scheduleBaseDate.getTime() + scheduleOffsetMs;
        /** 로그는 "N/M 시작" 다음에 나와야 읽힌다 — 여기서는 모아만 둔다 */
        const scheduleNotes = [];

        /**
         * ⚠️ v3.8.563 — **예약 시각은 있는데 발행 방식이 예약이 아닌 경우.**
         *
         * 사장님 실측(2026-08-25): 워드프레스에서 확인해 보니 예약이 아니라 즉시발행이었다.
         * 분명 다음날로 맞춰 뒀는데도 그랬다.
         *
         * 이 조합이면 buildQueuePayloadOverrides 가
         *   `scheduleDate: postingMode === 'schedule' ? ... : undefined`
         * 에서 시각을 통째로 버리고, 퍼블리셔는 예약 정보가 없으니 그냥 즉시 발행한다.
         * **에러도 경고도 없이** 조용히 그렇게 된다 — 그래서 여태 못 잡았다.
         *
         * 값을 마음대로 바꾸지는 않는다(찍어 둔 시각이 낡은 값일 수도 있다).
         * 대신 **반드시 보이게 만든다** — 침묵이 이 버그를 여기까지 끌고 왔다.
         */
        const strandedScheduleMs = itemPostingMode !== 'schedule' ? queueItemScheduleMs(it) : null;
        if (strandedScheduleMs !== null) {
          scheduleNotes.push(
            `   ⚠️ 예약 시각(${new Date(strandedScheduleMs).toLocaleString('ko-KR')})이 찍혀 있는데`
            + ` 발행 방식이 '${itemPostingMode === 'draft' ? '임시 저장' : '즉시 발행'}'입니다.`,
          );
          scheduleNotes.push(
            `      → 이대로면 예약이 무시되고 바로 발행됩니다.`
            + ` 대기열 카드의 발행 방식을 '예약 발행'으로 바꿔 주세요.`,
          );
        }

        if (itemPostingMode === 'schedule') {
          if (manualScheduleMs !== null && scheduleMs <= Date.now()) {
            // 사장님이 직접 찍은 시각은 임의로 밀지 않는다 — 대신 조용히 넘어가지 않는다.
            scheduleNotes.push(
              `   ⚠️ 찍어 둔 예약 시각(${new Date(scheduleMs).toLocaleString('ko-KR')})이 이미 지났습니다`
              + ` — 이 글은 예약이 아니라 바로 발행됩니다.`,
            );
          } else if (manualScheduleMs === null && scheduleMs < Date.now() + MIN_SCHEDULE_LEAD_MS) {
            /**
             * 자동 배치 항목이 과거로 떨어지면 예약이 통째로 무너진다(= 이 버그의 증상).
             * 앞 글 생성이 예상보다 오래 걸린 경우이므로, 밀어서라도 **예약을 지킨다.**
             * 밀었다는 사실은 반드시 남긴다 — 조용히 바뀌면 또 못 알아챈다.
             */
            const pushed = Date.now() + MIN_SCHEDULE_LEAD_MS;
            scheduleNotes.push(
              `   ⚠️ 앞 글 생성이 길어져 예약 시각이 지났습니다`
              + ` — ${new Date(pushed).toLocaleString('ko-KR')}로 밀어 예약을 유지합니다.`,
            );
            scheduleMs = pushed;
          }
        }
        const itemScheduleDate = new Date(scheduleMs).toISOString();
        const queueImageToken = `pq-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 8)}`;
        runModal.setCurrent(i, queueImageToken);
        runModal.log(`${i + 1}/${enabled.length} 시작: ${it.keyword}`);
        /**
         * 📅 v3.8.563 — **예약이 걸렸으면 몇 시로 걸렸는지 말해 준다.**
         *
         * 사장님: "예약발행이 되었으면 언제 예약발행되었고 예약 시간을 알려줘야 되잖아"
         * 맞다. 예전엔 이 값을 화면에 한 번도 안 보여 줬다. 그래서 시각이 사장님이 정한
         * 것과 달라도 알 길이 없었고, "그냥 즉시발행됐다"로만 보였다.
         * 어디서 온 시각인지(찍은 것 / 자동 배치)까지 같이 남긴다 —
         * 자동이라고 나오는데 사장님이 찍은 기억이 있다면 그 자체가 신호다.
         */
        if (itemPostingMode === 'schedule') {
          runModal.log(
            `   📅 예약 시각: ${new Date(scheduleMs).toLocaleString('ko-KR')}`
            + ` (${manualScheduleMs !== null ? '카드에 직접 찍은 시각' : '자동 배치'})`,
          );
        } else if (itemPostingMode === 'draft') {
          runModal.log(`   📝 임시 저장 항목입니다 (발행 아님)`);
        } else {
          runModal.log(`   ⚡ 즉시 발행 항목입니다 (예약 아님)`);
        }
        scheduleNotes.forEach((note) => runModal.log(note));
        console.log(`[QUEUE] 🚀 ${i + 1}/${enabled.length}: ${it.keyword} (${it.mode}/${it.thumb}/${it.h2ImageSource})`);

        applyItemToMainForm(it, itemScheduleDate);
        window.__publishQueueActiveImageToken = queueImageToken;
        window.__publishForceOptions = {
          urlImageSource: it.url || '',
          urlImageAiCheck: !!it.urlAiCheck,
          urlImageAiFill: !!it.urlAiFill,
          urlImageThreshold: Number(it.urlThreshold) || 60,
          contentUrl: it.contentUrl || it.sourceUrl || '',
          sourceUrl: it.contentUrl || it.sourceUrl || '',
        };
        window.__publishQueuePayloadOverrides = {
          ...buildQueuePayloadOverrides(it, itemScheduleDate),
          queueImageToken,
        };

        await new Promise(r => setTimeout(r, 200));
        if (isQueueStopRequested()) {
          runModal.markStopped(i, '\uc911\uc9c0');
          runModal.log(`${i + 1}\ubc88 \ud56d\ubaa9 \uc2dc\uc791 \uc804 \uc911\uc9c0\ub418\uc5c8\uc2b5\ub2c8\ub2e4.`);
          break;
        }

        const startedAt = Date.now();
        try {
          const result = await runOneQueueItem(it);
          const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(0);
          if (result.stopped) {
            runModal.markStopped(i, '\uc911\uc9c0');
            runModal.log(`${i + 1}\ubc88 \uc911\uc9c0 \uc694\uccad \ucc98\ub9ac (${elapsedSec}\ucd08): \ub0a8\uc740 \ub300\uae30\uc5f4\uc740 \ubcf4\uc874\ub429\ub2c8\ub2e4.`);
            break;
          } else if (result.timeout) {
            failedIds.add(it.id);
            runModal.markFailed(i, '타임아웃');
            runModal.log(`${i + 1}번 타임아웃: 45분 내 완료 이벤트 없음`);
          } else if (result.ok !== true) {
            failedIds.add(it.id);
            const errorText = result.error || result.result?.error || result.detail?.result?.error || 'publish_failed';
            runModal.markFailed(i, '실패');
            runModal.log(`${i + 1}번 실패 (${elapsedSec}초): ${describeItemError(errorText)}`);
          } else {
            completedIds.add(it.id);
            // v3.8.378: 항목 단위 즉시 영속화 — 10개 중 8개 발행 후 크래시하면 완료된 8개가
            //   대기열에 남아 재시작 시 중복 발행되던 문제. 완료 즉시 큐에서 빼고 저장한다.
            //   (루프는 enabled 스냅샷을 돌므로 STATE.keywords 변경이 순회에 영향 없음.
            //    루프 종료 후 최종 필터는 멱등 이중 안전망으로 유지)
            STATE.keywords = STATE.keywords.filter(item => item.id !== it.id);
            persistQueue();
            syncBadge();
            // v3.8.563 — 예약 항목은 완료 줄에도 몇 시로 걸렸는지 같이 남긴다.
            //   끝나고 나서 위로 스크롤하지 않아도 결과만 훑어볼 수 있어야 한다.
            const doneSchedule = itemPostingMode === 'schedule'
              ? ` · 📅 ${new Date(scheduleMs).toLocaleString('ko-KR')} 발행 예정`
              : '';
            runModal.markDone(i, `${elapsedSec}초`);
            runModal.log(`${i + 1}번 완료 (${elapsedSec}초)${doneSchedule}`);
          }
        } catch (itemErr) {
          const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(0);
          if (isQueueStopRequested()) {
            runModal.markStopped(i, '\uc911\uc9c0');
            runModal.log(`${i + 1}\ubc88 \uc911\uc9c0 \uc694\uccad \ucc98\ub9ac (${elapsedSec}\ucd08): ${itemErr?.message || itemErr || '\uc0ac\uc6a9\uc790 \uc911\uc9c0'}`);
            break;
          }
          failedIds.add(it.id);
          runModal.markFailed(i, '실패');
          runModal.log(`${i + 1}번 실패 (${elapsedSec}초): ${itemErr?.message || itemErr}`);
        }

        try { window.__publishQueuePayloadOverrides = null; } catch {}
        try { window.__publishQueueActiveImageToken = null; } catch {}

        // v3.8.382: Agent 인증이 만료되면 남은 항목은 전부 같은 실패를 반복한다 — 즉시 중단.
        //   사전 점검(codex login status)은 로컬 파일만 읽어 서버측 토큰 무효화를 못 잡으므로,
        //   실제 실행에서 드러난 시점에 멈추는 것이 유일한 방어다.
        if (window.__agentAuthRevoked) {
          runModal.log('Agent 인증이 만료되어 남은 항목을 실행하지 않습니다. 환경설정 → Agent 계정에서 재로그인해주세요.');
          break;
        }

        if (isQueueStopRequested()) {
          runModal.log('\uc911\uc9c0 \uc694\uccad\uc73c\ub85c \ub2e4\uc74c \ud56d\ubaa9\uc73c\ub85c \ub118\uc5b4\uac00\uc9c0 \uc54a\uc2b5\ub2c8\ub2e4.');
          break;
        }

        if (i < enabled.length - 1) {
          /**
           * ⏱️ v3.8.546 — 간격을 **더하지 않고 흡수한다.**
           *
           * 사장님: "발행하나당 10분잡고 5개를 예약발행한다면 50분정도 걸리는데
           *          여기에 7분 발행간격이 적용되면 35분이 추가되자나"
           *
           * 맞다. 예전엔 항목이 다 끝난 **뒤에** 간격을 통째로 더 잤다.
           *   생성 10분 + 대기 7분 = 편당 17분 → 5편이면 35분이 순수하게 늘었다.
           *
           * 7분은 이미지 엔진 레이트리밋을 위한 **시작-시작 최소 간격**이지
           * 매 편 뒤에 붙이는 추가 휴식이 아니다. 생성이 이미 그 시간을 넘겼다면
           * 레이트리밋 관점에서 기다릴 이유가 없다 — 모자란 만큼만 채운다.
           */
          /**
           * ⏱️ v3.8.563 — **생성 간격과 발행 간격은 다른 값이다.**
           *
           * 사장님 실측(2026-08-25 발행 이력):
           *   발행 3:30 → 3:38 → 3:46 (8분 간격)  ·  생성 2:38 → 2:46 → 2:53
           *   입력한 값은 **1분**이었는데 결과는 8분 = max(바닥값 7분, 실제 생성 8분).
           *
           * 바닥값 7분은 **이미지 엔진 레이트리밋 때문에 생성에 필요한 값**이지
           * 글이 블로그에 뜨는 시각까지 벌려야 하는 값이 아니다.
           * v3.8.545 가 [스케줄에 추가] 경로에서 이미 갈라 놓은 규칙인데 여기만 안 갈랐다.
           * 화면 안내문("예약발행의 발행 시각은 입력한 N분 그대로")도 그동안 거짓이었다.
           *
           *   targetGapMs  — 다음 글 **생성**을 시작하기까지의 최소 간격 (바닥값 적용)
           *   publishGapMs — 예약 **발행 시각**을 벌리는 간격 (사장님 입력 그대로)
           */
          const targetGapMs = intervalMode === 'random' ? getIntervalMs({ minMs: minIntervalMs }) : fixedIntervalMs;
          const publishGapMs = intervalMode === 'random' ? targetGapMs : rawFixedIntervalMs;
          const elapsedMs = Date.now() - itemStartedAt;
          const waitMs = Math.max(0, targetGapMs - elapsedMs);
          /**
           * 다음 항목의 예약 시각도 실제로 흐른 시간을 반영해야 한다.
           * v3.8.563 — 두 가지를 더 지킨다:
           *   · 커서는 **실제로 배정된 시각**에서 이어 간다 (위에서 밀렸으면 그만큼 반영)
           *   · 카드에 직접 찍은 항목은 자동 배치 순서를 밀어내지 않는다
           *     ([스케줄에 추가] 경로와 같은 규칙이다)
           */
          if (manualScheduleMs === null) {
            const assignedOffset = scheduleMs - scheduleBaseDate.getTime();
            // ⚠️ max(targetGapMs, elapsedMs) 가 아니다 — 그게 1분 입력을 8분으로 만든 자리다.
            //    발행 시각은 사장님이 입력한 간격만큼만 벌린다. 생성이 오래 걸려
            //    그 시각이 지나 버리면 위쪽 MIN_SCHEDULE_LEAD_MS 가드가 밀고 로그를 남긴다.
            scheduleOffsetMs = Math.max(scheduleOffsetMs, assignedOffset) + publishGapMs;
          }
          if (waitMs <= 0) {
            runModal.log(
              `생성에 ${formatIntervalMs(elapsedMs)}가 걸려 최소 간격(${formatIntervalMs(targetGapMs)})을 이미 넘겼습니다 — 바로 다음 항목으로`,
            );
          } else {
            runModal.log(
              `다음 항목까지 ${formatIntervalMs(waitMs)} 대기`
              + ` (최소 간격 ${formatIntervalMs(targetGapMs)} 중 ${formatIntervalMs(elapsedMs)}는 생성으로 채움)`,
            );
            const waited = await sleepQueueInterval(waitMs, runModal);
            if (!waited) break;
          }
        }
      }
      STATE.keywords = STATE.keywords.filter(item => !completedIds.has(item.id));
      persistQueue();
      syncBadge();
      const stopped = isQueueStopRequested();
      const successCount = completedIds.size;
      const remainingCount = Math.max(0, enabled.length - successCount - failedIds.size);
      const outcome = summarizeQueueOutcome({
        stopped,
        stopReason: stopped ? describeStopReason(window.__publishQueueStopInfo, queueStartedAt) : '',
        successCount,
        failedCount: failedIds.size,
        remainingCount,
        total: enabled.length,
      });
      runModal.finish(outcome.message, outcome.status);
    } finally {
      window.__queueRunning = false;
      window.__queueProgressActive = false;
      resetQueueStopRequest();
      try { window.__publishQueueActiveImageToken = null; } catch (e) { /* ignore */ }
      try { window.__publishForceOptions = null; } catch (e) { /* ignore */ }
      try { window.__publishQueuePayloadOverrides = null; } catch (e) { /* ignore */ }
      /**
       * 📝 v3.8.751 — 연속발행이 끝나면 요청사항 칸을 비운다.
       *
       * 큐가 도는 동안 applyItemToMainForm 이 화면 칸에 항목의 요청을 세워 뒀다.
       * 그대로 두면 다음 단일 발행에 **남의 글 요청**이 조용히 실린다
       * (마지막 항목이 실패해 resetArticleStateAfterPublish 가 안 돈 경우에도 여기서 지운다).
       * 대기열에 남은 항목의 요청사항은 항목 안에 있으므로 사라지지 않는다.
       */
      try {
        const noteBox = document.getElementById('userRequestNote');
        if (noteBox) noteBox.value = '';
        const warnBox = document.getElementById('userRequestWarn');
        if (warnBox) { warnBox.style.display = 'none'; warnBox.innerHTML = ''; }
        const bulkBox = document.getElementById('pq-bulk-request');
        if (bulkBox) bulkBox.value = '';
      } catch (e) { /* ignore */ }
      try { window.showQueueQualityReport?.(); } catch (e) { console.warn('[QUEUE] 종합 리포트 표시 실패:', e); }
    }
  });
}

// ════════════════════════════════════════════
// 공개 API
// ════════════════════════════════════════════

/** 현재 textarea의 키워드들을 STATE에 누적 추가 (덮어쓰기 X, 중복 제거) */
function addCurrent() {
  restoreQueue();
  const entries = getQueueInputEntries();
  if (entries.length < 1) {
    alert('키워드를 1개 이상 입력해 주세요.');
    return;
  }

  const snapshot = getCurrentQueueSnapshot();

  // 기존 STATE에 있는 키워드 문자열 집합
  const existing = new Set(STATE.keywords.map(k => (k.contentUrl || k.sourceUrl || k.keyword || '').trim().toLowerCase()));
  let added = 0;
  let skipped = 0;

  entries.forEach((entry, i) => {
    const norm = (entry.contentUrl || entry.sourceUrl || entry.keyword || '').trim().toLowerCase();
    if (!norm) return;
    if (existing.has(norm)) { skipped++; return; }
    existing.add(norm);
    const contentUrl = entry.contentUrl || entry.sourceUrl || '';
    STATE.keywords.push(applySnapshotToItem({
      id: `pq-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
      keyword: entry.keyword.trim(),
      mode: snapshot.contentMode,
      // v3.8.433: 쇼핑모드 연속발행 — 항목마다 자기 상품 링크를 들고 간다
      affiliateLink: entry.affiliateLink || '',
      affiliateProvider: snapshot.affiliateProvider || '',
      thumb: snapshot.thumbnailMode,
      h2ImageSource: snapshot.h2ImageSource,
      leonardoModel: snapshot.leonardoModel,
      h2ImageMode: snapshot.h2ImageMode,
      ctaMode: snapshot.ctaMode,
      platform: snapshot.platform,
      postingMode: snapshot.postingMode,
      scheduleDate: snapshot.scheduleDate,
      sectionCount: snapshot.sectionCount,
      titleMode: snapshot.titleMode,
      toneStyle: snapshot.toneStyle,
      factCheckMode: snapshot.factCheckMode,
      gensparkResearch: snapshot.gensparkResearch,
      useKeywordAsTitle: snapshot.useKeywordAsTitle,
      keywordFront: snapshot.keywordFront,
      // 📝 v3.8.751: 화면의 「이 글 요청사항」을 담는 순간 복사한다 (그 뒤엔 카드가 진실)
      userRequest: snapshot.userRequest || '',
      enabled: true,
      // 🆕 URL 이미지 — 단일 발행 UI 현재값을 큐 항목 기본값으로 상속
      url: snapshot.urlImageSource || '',
      urlAiCheck: snapshot.urlAiCheck,
      urlAiFill: snapshot.urlAiFill,
      urlThreshold: snapshot.urlThreshold,
      // 🆕 v3.7.15 — 본문 콘텐츠 소스 URL (URL 모드 연속발행). 빈 값이면 키워드 모드.
      //   main form의 `#contentUrl` input 현재값을 항목별로 스냅샷.
      sourceUrl: contentUrl,
      contentUrl,
      // 🔗 URL로 생성 항목 표시 — keyword는 라벨일 뿐이라 주제로 쓰면 안 된다.
      urlBased: entry.urlBased === true,
    }, snapshot));
    added++;
  });

  // textarea 비우기 (다음 묶음 입력을 위해)
  const ta = document.getElementById('keywordInput');
  if (ta) ta.value = '';
  if (getSingleInputMode() === 'url') {
    const urlTa = document.getElementById('referenceUrl');
    if (urlTa) urlTa.value = '';
  }

  persistQueue();
  syncBadge();

  const msg = skipped > 0
    ? `✅ ${added}개 추가됨 (중복 ${skipped}개 제외)\n현재 대기열: 총 ${STATE.keywords.length}개`
    : `✅ ${added}개 추가됨\n현재 대기열: 총 ${STATE.keywords.length}개`;
  alert(msg);
}

function open() {
  restoreQueue();
  // STATE가 비어있으면 textarea의 키워드로 초기 채움
  if (STATE.keywords.length === 0) {
    const entries = getQueueInputEntries();
    if (entries.length < 1) {
      alert('대기열이 비어있습니다.\n키워드를 입력하고 "➕ 대기열에 추가"를 먼저 누르세요.');
      return;
    }
    const snapshot = getCurrentQueueSnapshot();
    STATE.keywords = entries.map((entry, i) => applySnapshotToItem({
      id: `pq-${Date.now()}-${i}`,
      keyword: entry.keyword,
      mode: snapshot.contentMode,
      thumb: snapshot.thumbnailMode,
      h2ImageSource: snapshot.h2ImageSource,
      leonardoModel: snapshot.leonardoModel,
      h2ImageMode: snapshot.h2ImageMode,
      ctaMode: snapshot.ctaMode,
      platform: snapshot.platform,
      postingMode: snapshot.postingMode,
      scheduleDate: snapshot.scheduleDate,
      sectionCount: snapshot.sectionCount,
      titleMode: snapshot.titleMode,
      toneStyle: snapshot.toneStyle,
      factCheckMode: snapshot.factCheckMode,
      gensparkResearch: snapshot.gensparkResearch,
      useKeywordAsTitle: snapshot.useKeywordAsTitle,
      keywordFront: snapshot.keywordFront,
      userRequest: snapshot.userRequest || '',   // v3.8.751
      enabled: true,
      sourceUrl: entry.contentUrl || entry.sourceUrl || '',
      contentUrl: entry.contentUrl || entry.sourceUrl || '',
      urlBased: entry.urlBased === true,
    }, snapshot));
    persistQueue();
  }
  // STATE에 이미 항목이 있으면 저장된 상세설정 스냅샷 기준으로 누락 필드만 보정한다.
  STATE.keywords.forEach(item => applySnapshotToItem(item, item.settingsSnapshot || undefined));
  persistQueue();

  // 모달 렌더
  let host = document.getElementById('publishQueueModal');
  if (host) host.remove();
  document.body.insertAdjacentHTML('beforeend', buildModalHtml());
  STATE.isOpen = true;
  refreshList();
  bindModalEvents();
  syncBadge();
}

function close() {
  const host = document.getElementById('publishQueueModal');
  if (host) host.remove();
  STATE.isOpen = false;
}

export function initPublishQueue() {
  bindMainIntervalControl();
  if (!window.__publishQueuePreGeneratedListenerBound) {
    window.__publishQueuePreGeneratedListenerBound = true;
    window.addEventListener('leadernam:preGeneratedImagesChanged', () => {
      refreshQueueFolderImagesBadge();
      const chipbar = document.getElementById('pq-current-settings');
      if (chipbar) chipbar.innerHTML = buildSnapshotChips(getCurrentQueueSnapshot());
    });
  }
  // textarea 변경 감지 → 배지 표시/숨김 동기화
  const ta = document.getElementById('keywordInput');
  if (ta) {
    ta.addEventListener('input', syncBadge);
    ta.addEventListener('change', syncBadge);
    setTimeout(syncBadge, 200);
  }
  const refTa = document.getElementById('referenceUrl');
  if (refTa) {
    refTa.addEventListener('input', syncBadge);
    refTa.addEventListener('change', syncBadge);
  }

  // 서브탭 (단일 / 연속) 토글 바인딩
  bindPublishModeTabs();

  // 전역 노출
  window.__publishQueue = {
    open,
    close,
    addCurrent,
    syncBadge,
    getCurrentMode,
    stop: requestQueueStop,
    isStopRequested: isQueueStopRequested,
    _state: STATE,
  };
  console.log('[PUBLISH-QUEUE] ✅ 연속발행 대기열 모듈 + 서브탭 초기화 완료');
}
