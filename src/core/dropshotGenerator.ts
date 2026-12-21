/**
 * 🍌 Dropshot 이미지 생성 엔진 (UI 자동화 방식)
 *
 * 드롭샷 이미지 보드의 Nano Banana Pro 또는 2 Lite 무제한 모드 사용.
 * - 같은 profile 영구 세션 (~/.blogger-gpt/dropshot-profile/)
 * - 결과는 DOM의 `<img src="data:image/png;base64,...">`에서 직접 scrape
 *
 * ⚠️ 비용:
 * - 구독명으로 추정하지 않고 실제 모델·무제한 스위치·수량·생성 버튼을 확인한다.
 *
 * 패턴 출처: docs/IMAGE_SITE_AUTOMATION_PORTING.md
 */

import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { launchPersistentContextWithAutoInstall } from '../utils/playwright-browser-installer';
import { isDropshotJobResultAddress } from './dropshotResultAddress';
import { createDropshotLoginWatcher, probeDropshotContextSession } from './dropshotLoginWatch';
import {
  DROPSHOT_LOGIN_BUSY_MESSAGE,
  DROPSHOT_LOGIN_CLOSED_MESSAGE,
  DROPSHOT_PROFILE_IN_USE_MESSAGE,
  DropshotProfileInUseError,
  createSingleFlight,
  dropshotFailureMessage,
  isDropshotProfileInUseError,
  isDropshotProfileLockHeld,
  isDropshotProfileOwnedByRunningBrowser,
  summarizeDropshotLaunchError,
} from './dropshotProfileLock';

const BOARD_URL = 'https://aistudio.dropshot.io/ko/workspace/board?panel=image&imageModelName=google/nano-banana-pro';
const DROPSHOT_AUTH_URL = `https://stock.dropshot.io/ko/logIn?redirectTo=${encodeURIComponent(BOARD_URL)}`;
const PROFILE_NAME = 'dropshot-profile';
/**
 * v3.8.756 — 드롭샷이 보드 컨트롤 모양을 바꿨다(실측 2026-10-08, 보드 화면 DOM).
 *   무제한 모드: input[role=switch] → button[role=switch] (aria-checked · data-state, 옆에 숨은 checkbox)
 *   수량 줄이기: aria-label "decrease" → "생성 개수 줄이기"
 * 옛 선택자만 찾아서 무제한 구독자도 "무제한 모드 토글을 찾지 못했습니다" 로 매번 실패했다
 * (고객 신고: 무제한 플랜인데 썸네일이 무료 대체 엔진으로만 나옴). 옛 모양도 같이 받는다.
 */
const DROPSHOT_SWITCH_SELECTOR = '[role="switch"]';
const DROPSHOT_DECREASE_SELECTOR = 'button[aria-label="decrease"], button[aria-label="생성 개수 줄이기"]';
const PROMPT_SELECTORS = [
  'textarea[placeholder="어떤 장면을 만들고 싶나요?"]',
  'textarea[placeholder*="어떤"]',
  'textarea[placeholder*="장면"]',
  'textarea[placeholder*="만들"]',
  'textarea[placeholder*="prompt"]',
  'textarea[placeholder*="describe"]',
  'textarea:not([disabled])',
  '[role="textbox"][contenteditable="true"]',
  '[role="textbox"]',
  '[data-slate-editor="true"]',
  '.ProseMirror',
  '[contenteditable="true"]',
];

let cachedContext: any = null;
let cachedPage: any = null;
let _ensurePagePromise: Promise<any> | null = null;

export type DropshotLoginStatus = {
  loggedIn: boolean;
  userId?: string;
  userName?: string;
  email?: string;
  subscription?: 'pro' | 'free' | 'unknown';
  subscriptionKnown?: boolean;
  subscriptionLabel?: string;
  message?: string;
  cached?: boolean;
};

type DropshotClickResult = {
  clicked: boolean;
  detail: string;
  diagnostics?: string;
};

type DropshotGenerateControlResult = DropshotClickResult & {
  ready: boolean;
  candidate?: string;
  buttonIndex?: number;
};

export type DropshotGenerationReadiness = DropshotLoginStatus & {
  ready: boolean;
  generateControl?: string;
  diagnostics?: string;
};

/** 보드에서 읽은 이미지 후보 — width/height 는 원본, rendered* 는 화면에 실제로 그려진 크기 */
export type DropshotRawImageCandidate = {
  src: string;
  width: number;
  height: number;
  renderedWidth: number;
  renderedHeight: number;
  kind: string;
  /** 왼쪽 "내 작업" 목록(a[href*="/workspace/board/"]) 안 */
  inJobList: boolean;
  /** 홍보 팝업 등 대화상자 안 */
  inDialog: boolean;
};

/**
 * v3.8.759 — 내 생성 결과만 고른다.
 * 실측(2026-10-10): "내 작업" 목록 썸네일은 화면 32×32 · 원본 1280×698 이라 예전 규칙(원본 크기)을 통과했고,
 * 목록에는 같은 계정의 다른 작업이 섞여 있었다. 로그인 직후 홍보 팝업 · 비로그인 배너도 큰 새 이미지였다.
 * 그래서 화면에 크게 보이는 것 · 작업 결과 주소(/jobs/)만 받고, 목록·팝업 안은 버린다.
 */
export function isOwnDropshotResultCandidate(c: DropshotRawImageCandidate): boolean {
  const src = String(c?.src || '').trim();
  if (!src || c.inJobList || c.inDialog) return false;
  if ((c.renderedWidth || 0) < 200 || (c.renderedHeight || 0) < 120) return false;
  if (src.startsWith('data:image/')) return src.length > 20_000;
  if (src.startsWith('blob:')) return true;
  // v3.8.773: the board now serves results through /api/media/image?src=<cdn address> - look at the embedded address too.
  return isDropshotJobResultAddress(src);
}

let _loginCheckCache: { ts: number; result: DropshotLoginStatus } | null = null;
const LOGIN_CHECK_OK_TTL_MS = 10 * 60 * 1000;
const LOGIN_CHECK_FAIL_TTL_MS = 30 * 1000;
// v3.8.773: measured 36 s / 162 s / 179 s for the same request on 2026-11-12 - 210 s left almost no margin.
const DROPSHOT_RESULT_WAIT_MS = 360_000;
const DROPSHOT_RESULT_POLL_MS = 2_500;
const DROPSHOT_GENERATION_START_WAIT_MS = 12_000;
const DROPSHOT_LOGIN_SURFACE_WAIT_MS = 12_000;

function normalizeDropshotSubscription(value: unknown): 'pro' | 'free' | 'unknown' {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'pro' || raw.includes('pro') || raw.includes('paid') || raw.includes('premium')) return 'pro';
  if (raw === 'free' || raw === 'basic' || raw.includes('free')) return 'free';
  return 'unknown';
}

function getDropshotSubscriptionLabel(subscription: unknown): string {
  const normalized = normalizeDropshotSubscription(subscription);
  if (normalized === 'pro') return 'Pro 구독자 무제한';
  if (normalized === 'free') return '무료 사용자';
  // v3.8.371: 등급 조회 API가 실제로 존재하지 않아(전 엔드포인트 404/CORS) 등급은 알 수 없다.
  //   다만 실제 생성 권한은 makeDropshotImage가 "무제한 모드 토글 ON"을 강제 확인하고
  //   실패 시 예외로 생성을 중단하므로, 등급 미확인이 기능 저하를 뜻하지 않는다.
  //   사용자에게 불필요한 불안을 주지 않도록 '연동됨'으로 표기한다.
  return '연동됨';
}

function withDropshotSubscriptionMeta<T extends DropshotLoginStatus>(status: T): T {
  if (!status?.loggedIn) return status;
  const subscription = normalizeDropshotSubscription(status.subscription);
  return {
    ...status,
    subscription,
    subscriptionKnown: subscription !== 'unknown',
    subscriptionLabel: status.subscriptionLabel || getDropshotSubscriptionLabel(subscription),
  };
}

async function closeDropshotContext(context: any, delayMs = 350): Promise<void> {
  if (!context) return;
  const browser = typeof context.browser === 'function' ? context.browser() : null;
  if (context === cachedContext) {
    cachedContext = null;
    cachedPage = null;
  }
  try { await context.close(); } catch { /* ignore */ }
  // Persistent contexts own a dedicated browser process. Closing the process as well
  // prevents Chromium from leaving a blank last-tab window behind on Windows.
  try {
    if (browser && (typeof browser.isConnected !== 'function' || browser.isConnected())) {
      await browser.close();
    }
  } catch { /* context.close() already closed it in most Playwright builds */ }
  if (delayMs > 0) await wait(delayMs);
}

// v3.7.3: generation mutex — dropshot은 단일 브라우저 페이지 공유하므로
//   동시 호출 시 textarea가 덮어써져 마지막 prompt만 처리됨 (모든 결과가 마지막 prompt로 도배).
//   해결: 한 번에 한 호출만 진행. 큐 기반 직렬화.
let _generationChain: Promise<any> = Promise.resolve();

function getProfileDir(): string {
  const dir = path.join(os.homedir(), '.blogger-gpt', PROFILE_NAME);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// v3.8.773: the login window owns the profile while it is open - nothing else may launch a browser on it
//   (a second Chrome only hands a blank tab to that window), and a second [login] press must not start another run.
let loginWindowContext: any = null;
const loginFlight = createSingleFlight<DropshotLoginResult>();

async function focusDropshotLoginWindow(): Promise<void> {
  try {
    const pages = loginWindowContext?.pages?.() || [];
    await pages[0]?.bringToFront?.();
  } catch { /* best effort */ }
}

async function launchBrowser(profileDir: string, headless: boolean, onLog?: (msg: string) => void): Promise<any> {
  if (loginWindowContext) throw new DropshotProfileInUseError(DROPSHOT_LOGIN_BUSY_MESSAGE);
  // A running browser owns the profile (lock read from disk): launching another one only hands it a blank tab.
  if (await isDropshotProfileOwnedByRunningBrowser(profileDir)) throw new DropshotProfileInUseError(DROPSHOT_PROFILE_IN_USE_MESSAGE);
  const effectiveHeadless = headless !== false;
  const engines: Array<{ label: string; chromium: any }> = [];
  try {
    engines.push({ label: 'patchright', chromium: (await import('patchright' as any)).chromium });
  } catch { /* fallback below */ }
  try {
    engines.push({ label: 'playwright', chromium: (await import('playwright')).chromium });
  } catch { /* no usable engine */ }
  if (!engines.length) throw new Error('Chrome/Edge/Chromium 실행 실패');

  const baseOptions: any = {
    headless: effectiveHeadless,
    args: [
      '--no-first-run',
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--lang=ko-KR,ko',
      '--window-size=1280,900',
      // v3.8.395: headless 에서도 GPU 를 끈다.
      //   기존에는 아래 `if (!effectiveHeadless)` 안에서만 --disable-gpu 를 넣었는데,
      //   요즘 headless 는 실제 GPU 경로를 탄다. 사용자 PC 가 하루 3번
      //   0x10E VIDEO_MEMORY_MANAGEMENT_INTERNAL 로 재부팅됐다(실측 2026-08-01,
      //   Intel Iris Xe 드라이버 2023-06-15 판). 이미지 스크래핑에 GPU 가속은 불필요하다.
      '--disable-gpu',
      '--disable-gpu-compositing',
    ],
    viewport: { width: 1280, height: 900 },
    locale: 'ko-KR',
    timezoneId: (() => {
      try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Seoul'; }
      catch { return 'Asia/Seoul'; }
    })(),
    ignoreDefaultArgs: ['--enable-automation'],
  };

  if (!effectiveHeadless) {
    // Use a real browser window for the one explicit user-login action. Avoid
    // system Chrome's GPU/window quirks that could leave a blank white surface.
    baseOptions.viewport = null;
    baseOptions.args.push(
      '--start-maximized',
      '--disable-gpu',
      '--use-angle=swiftshader',
      '--disable-features=CalculateNativeWinOcclusion',
    );
    engines.sort((a, b) => (a.label === 'playwright' ? -1 : 1) - (b.label === 'playwright' ? -1 : 1));
  }

  const stealthInit = () => {
    Object.defineProperty(navigator, 'languages', {
      get: () => ['ko-KR', 'ko', 'en-US', 'en'],
      configurable: true,
    });
  };

  // Background work must never surface a browser. Explicit login first uses
  // bundled Chromium, then falls back to installed browsers only if necessary.
  const channels: Array<'chrome' | 'msedge' | undefined> = effectiveHeadless
    ? [undefined]
    : [undefined, 'msedge', 'chrome'];

  let lastError: any = null;
  engineLoop:
  for (const engine of engines) {
    for (const channel of channels) {
      try {
        const opts = channel ? { ...baseOptions, channel } : { ...baseOptions };
        const ctx = await launchPersistentContextWithAutoInstall(engine.chromium, profileDir, opts, onLog);
        try { await ctx.addInitScript(stealthInit); } catch { /* ignore */ }
        if (!effectiveHeadless) {
          try { await ctx.pages()[0]?.bringToFront(); } catch { /* ignore */ }
        }
        onLog?.(`[Dropshot] ${effectiveHeadless ? 'background' : 'login'} browser ready: ${engine.label}${channel ? `/${channel}` : '/bundled'}`);
        return ctx;
      } catch (error: any) {
        lastError = error;
        onLog?.(`[Dropshot] ${engine.label}${channel ? `/${channel}` : ''} launch failed: ${summarizeDropshotLaunchError(error)}`);
        // v3.8.773: an owned profile cannot be opened by another engine/channel either - every retry only adds a blank tab.
        if (isDropshotProfileInUseError(error) || isDropshotProfileLockHeld(profileDir)) break engineLoop;
      }
    }
  }
  // The raw launch log (pid, argument list) stays in the console; the screen gets one short line.
  console.warn('[Dropshot] browser launch failed:', String(lastError?.message || lastError || 'usable browser not found').slice(0, 2000));
  if (isDropshotProfileInUseError(lastError) || isDropshotProfileLockHeld(profileDir)) throw new DropshotProfileInUseError(DROPSHOT_PROFILE_IN_USE_MESSAGE);
  throw new Error(`드롭샷용 브라우저(Chrome/Edge)를 열지 못했습니다. 잠시 뒤 다시 시도해 주세요. (${summarizeDropshotLaunchError(lastError)})`);
}

/** 사이트가 로그인 상태인지 — board 페이지 로드 후 "플랜 업그레이드" 또는 "이미지 생성" 메뉴 보이면 OK */
/**
 * v3.7.1: dropshot UI 컨트롤 자동 설정
 *   - 무제한 모드 토글 ON (Pro 구독자 무제한 권한 활성화)
 *   - 카운터(생성 장수)를 1로 (기본 2개씩 생성 → 1개로 변경 — 우리는 1프롬프트=1이미지)
 *   호출 시점: makeDropshotImage 진입 시 매번 (idempotent — 이미 정상이면 no-op)
 */
async function ensureDropshotControlsLegacy(page: any, onLog?: (m: string) => void): Promise<void> {
  try {
    // 1. 무제한 모드 토글 ON
    const switchHandles = await page.$$('input[role="switch"]');
    for (const sw of switchHandles) {
      const isOn = await sw.evaluate((el: any) => el.checked === true || el.getAttribute('aria-checked') === 'true');
      if (!isOn) {
        // sr-only input은 직접 클릭 안 되므로 부모 label/button 클릭
        const parent = await sw.evaluateHandle((el: any) => el.closest('label') || el.closest('button') || el.parentElement);
        if (parent) {
          try { await parent.click({ timeout: 2000 }); } catch {}
          await new Promise(r => setTimeout(r, 300));
          onLog?.('🎛️ [Dropshot] 무제한 모드 자동 ON');
        }
      }
    }

    // 2. 카운터(생성 장수) 1로 설정 — 우리는 1프롬프트=1이미지 정책
    await page.evaluate(() => {
      // input[type="number"] 직접 변경 + React 이벤트 dispatch
      const numberInputs = Array.from(document.querySelectorAll('input[type="number"]')) as HTMLInputElement[];
      for (const inp of numberInputs) {
        const v = Number(inp.value);
        // 의도된 카운터만 (1~10 범위)
        if (v >= 2 && v <= 10) {
          // React-controlled input은 native setter 호출 필요
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(inp, '1');
          else inp.value = '1';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          inp.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      // 폴백: number input 없으면 - 버튼 반복 클릭
      if (numberInputs.length === 0) {
        const allBtns = Array.from(document.querySelectorAll('button'));
        const minusBtns = allBtns.filter(b => {
          const t = (b.textContent || '').trim();
          if (t === '-' || t === '−') return true;
          if (b.querySelector('img[src*="ic_minus"]')) return true;
          return false;
        });
        for (const minus of minusBtns) {
          // 같은 카운터 그룹의 숫자 찾기
          const grp = minus.parentElement;
          const numTxt = grp?.querySelector('span:not(:has(img))')?.textContent || '';
          let cur = parseInt(numTxt, 10) || 0;
          let safety = 10;
          while (cur > 1 && safety-- > 0) {
            (minus as HTMLButtonElement).click();
            // 다시 읽기
            cur = parseInt(grp?.querySelector('span:not(:has(img))')?.textContent || '0', 10);
          }
        }
      }
    });
  } catch (e: any) {
    onLog?.(`⚠️ [Dropshot] 컨트롤 자동 조정 실패 (무시): ${(e.message || '').slice(0, 80)}`);
  }
}

type DropshotEditorControls = {
  selectedNanoBananaPro: boolean;
  selectedLite: boolean;
  liteOptionIndex: number;
  unlimitedEnabled: boolean;
  imageCount: number;
  modelPickerIndex: number;
  nanoBananaOptionIndex: number;
  unlimitedSwitchIndex: number;
  imageCountDecreaseIndex: number;
};

export async function inspectDropshotEditorControls(page: any): Promise<DropshotEditorControls> {
  return await page.evaluate(({ switchSelector, decreaseSelector }: { switchSelector: string; decreaseSelector: string }) => {
    const isVisible = (node: Element | null): boolean => {
      if (!node) return false;
      const rect = (node as HTMLElement).getBoundingClientRect?.();
      const style = window.getComputedStyle?.(node);
      return !!rect && rect.width > 4 && rect.height > 4
        && style?.display !== 'none' && style?.visibility !== 'hidden'
        && Number(style?.opacity || '1') > 0;
    };
    const ancestorsContain = (node: Element | null, pattern: RegExp, limit: number): boolean => {
      let current = node;
      for (let depth = 0; depth < limit && current && !current.matches('form,body'); depth += 1, current = current.parentElement) {
        const text = String((current as HTMLElement).innerText || current.textContent || '');
        if (pattern.test(text)) return true;
      }
      return false;
    };
    const buttons = Array.from(document.querySelectorAll('button')) as HTMLButtonElement[];
    // The new board keeps hidden audio and video forms mounted. Preserve global
    // indices for Playwright, but only inspect the visible image editor.
    const label = (b: HTMLButtonElement) =>
      [b.innerText || b.textContent, b.title, b.getAttribute('aria-label')].filter(Boolean).join(' ');
    const picker = /모델\s*변경|change\s*model/i;
    const pro = /나노\s*바나나\s*프로|nano\s*banana\s*pro\b/i;
    const lite = /나노\s*바나나\s*2\s*라이트|nano\s*banana\s*2\s*lite\b/i;
    const modelPickerIndex = buttons.findIndex(b => isVisible(b) && picker.test(label(b))
      && (pro.test(label(b)) || lite.test(label(b)) || !b.closest('form') || !!b.closest('form')?.querySelector(decreaseSelector)));
    const modelButton = buttons[modelPickerIndex];
    const form = modelButton?.closest('form');
    const inEditor = (e: Element) => !form || form.contains(e);
    const modelPickerText = modelButton ? label(modelButton) : '';
    const selectedNanoBananaPro = pro.test(modelPickerText);
    const selectedLite = lite.test(modelPickerText);
    const option = (model: RegExp) => buttons.findIndex(b => isVisible(b) && !b.disabled
      && !picker.test(label(b)) && model.test(label(b)) && /무제한|unlimited/i.test(label(b)));
    const nanoBananaOptionIndex = option(pro);
    const liteOptionIndex = option(lite);
    const switches = Array.from(document.querySelectorAll(switchSelector)) as HTMLElement[];
    const unlimitedSwitchIndex = switches.findIndex(sw => inEditor(sw)
      && (isVisible(sw) || isVisible(sw.closest('label')))
      && ancestorsContain(sw, /무제한\s*모드|unlimited\s*mode/i, 3));
    const sw = switches[unlimitedSwitchIndex];
    const unlimitedEnabled = !!sw && ((sw as HTMLInputElement).checked === true
      || sw.getAttribute('aria-checked') === 'true' || sw.getAttribute('data-state') === 'checked');
    const decreaseButtons = Array.from(document.querySelectorAll(decreaseSelector)) as HTMLButtonElement[];
    const imageCountDecreaseIndex = decreaseButtons.findIndex(b => inEditor(b) && isVisible(b)
      && /\d+\s*장/.test(String(b.parentElement?.innerText || '')));
    const imageCount = Number(decreaseButtons[imageCountDecreaseIndex]?.parentElement?.innerText.match(/(\d+)\s*장/)?.[1] || 0);
    return {
      selectedNanoBananaPro,
      selectedLite, liteOptionIndex, unlimitedEnabled, imageCount,
      modelPickerIndex,
      nanoBananaOptionIndex,
      unlimitedSwitchIndex,
      imageCountDecreaseIndex,
    };
  }, { switchSelector: DROPSHOT_SWITCH_SELECTOR, decreaseSelector: DROPSHOT_DECREASE_SELECTOR });
}

async function waitForDropshotEditorControls(page: any, timeoutMs = 18_000): Promise<DropshotEditorControls> {
  const deadline = Date.now() + timeoutMs;
  let lastControls: DropshotEditorControls | null = null;
  let lastError = '';
  while (Date.now() < deadline) {
    try {
      const controls = await inspectDropshotEditorControls(page);
      lastControls = controls;
      // v3.8.376: 모델 버튼만 뜬 하이드레이션 중간 스냅샷을 그대로 쓰면 이후 nth(index)가
      //   다른 스위치를 집을 수 있다 — 무제한 토글 인덱스까지 잡힌 뒤에만 반환한다.
      //   Pro 유료 전용 화면에는 스위치가 없으므로 수량까지 뜨면 모델 목록을 검사한다.
      if (controls.modelPickerIndex >= 0 && controls.unlimitedSwitchIndex >= 0 && controls.imageCount > 0) return controls;
      if (controls.modelPickerIndex >= 0 && controls.imageCountDecreaseIndex >= 0 && Date.now() > deadline - timeoutMs + 2_000) return controls;
    } catch (error: any) {
      lastError = error?.message || String(error);
    }
    await wait(500);
  }
  const state = lastControls
    ? `modelPicker=${lastControls.modelPickerIndex}, nanoOption=${lastControls.nanoBananaOptionIndex}, switch=${lastControls.unlimitedSwitchIndex}`
    : 'controls=unavailable';
  throw new Error(`Dropshot 편집 보드가 준비되지 않았습니다 (${state}${lastError ? `; ${lastError.slice(0, 120)}` : ''})`);
}

async function getDropshotEditorDiagnostics(page: any): Promise<string> {
  return await page.evaluate(() => {
    const isVisible = (node: Element | null): boolean => {
      if (!node) return false;
      const rect = (node as HTMLElement).getBoundingClientRect?.();
      const style = window.getComputedStyle?.(node);
      return !!rect && rect.width > 4 && rect.height > 4
        && style?.display !== 'none' && style?.visibility !== 'hidden';
    };
    const buttons = Array.from(document.querySelectorAll('button')) as HTMLButtonElement[];
    const labels = buttons.filter(isVisible).slice(0, 12)
      .map((button) => String(button.innerText || button.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 48))
      .filter(Boolean);
    return `url=${location.href}; ready=${document.readyState}; buttons=${buttons.length}; visible=${labels.join(' | ') || 'none'}`;
  }).catch((error: any) => `diagnostics failed: ${error?.message || error}`);
}

async function ensureDropshotNanoBananaProModel(page: any, controls: DropshotEditorControls, onLog?: (m: string) => void): Promise<DropshotEditorControls> {
  if ((controls.selectedNanoBananaPro || controls.selectedLite) && controls.unlimitedSwitchIndex >= 0) return controls;
  if (controls.modelPickerIndex < 0) {
    throw new Error('Dropshot 모델 선택 버튼을 찾지 못했습니다. 사이트 UI 변경 여부를 확인해주세요.');
  }

  const picker = page.locator('button:visible[title*="모델 변경"],button:visible[aria-label*="모델 변경"]');
  if (await picker.count() === 1) await picker.click({ timeout: 5000 });
  else await page.locator('button').nth(controls.modelPickerIndex).click({ timeout: 5_000 });
  let choosePro = false;
  let found = false;
  for (let i = 0; i < 12 && !found; i++) {
    await wait(250);
    const pickerOpen = await inspectDropshotEditorControls(page);
    choosePro = pickerOpen.nanoBananaOptionIndex >= 0 && !controls.selectedNanoBananaPro;
    found = choosePro || pickerOpen.liteOptionIndex >= 0;
  }
  if (!found) {
    await page.keyboard.press('Escape');
    throw new Error('Dropshot 모델 목록에서 Nano Banana Pro 또는 2 Lite 무제한 옵션을 확인하지 못했습니다.');
  }
  // Other panels mount while the picker opens, shifting every button index.
  const modelName = choosePro ? /나노\s*바나나\s*프로|nano\s*banana\s*pro\b/i : /나노\s*바나나\s*2\s*라이트|nano\s*banana\s*2\s*lite\b/i;
  await page.locator('button:visible').filter({ hasText: modelName }).filter({ hasText: /무제한|unlimited/i })
    .first().click({ timeout: 5_000 });
  const selected = await waitForDropshotEditorControls(page, 6000);
  if (choosePro ? !selected.selectedNanoBananaPro : !selected.selectedLite) {
    throw new Error('Dropshot 나노 바나나 모델 선택을 확인하지 못했습니다.');
  }
  onLog?.('🍌 [Dropshot] ' + (selected.selectedLite ? 'Nano Banana 2 Lite' : 'Nano Banana Pro') + ' 선택 확인');
  return selected;
}

// The site can wrap a fixed overlay in a zero-size dialog. The backdrop,
// not the dialog itself, receives the click.
async function hasDropshotDialog(page: any): Promise<boolean> {
  return page.evaluate(() => Array.from(document.querySelectorAll('[role="dialog"],[role="alertdialog"]'))
    .some(el => el.getBoundingClientRect().width > 0 && getComputedStyle(el).visibility !== 'hidden'));
}

/** v3.8.756: 실제 보드에 대고 확인할 수 있게 내보낸다(사이트가 모양을 또 바꾸면 바로 잴 수 있게) */
export async function ensureDropshotControls(page: any, onLog?: (m: string) => void): Promise<void> {
  let lastError: any = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      let controls = await waitForDropshotEditorControls(page);
      // A full-screen promotion intercepts even forced pointer clicks.
      if (await hasDropshotDialog(page)) {
        await page.keyboard.press('Escape');
        await wait(600);
        if (await hasDropshotDialog(page)) throw new Error('드롭샷 보드에 열린 팝업을 닫지 못했습니다.');
        controls = await inspectDropshotEditorControls(page);
      }
      controls = await ensureDropshotNanoBananaProModel(page, controls, onLog);

      if (controls.unlimitedSwitchIndex < 0) {
        throw new Error('Dropshot 무제한 모드 토글을 찾지 못했습니다. 사이트 UI 변경 여부를 확인해주세요.');
      }
      const unlimitedSwitch = page.locator(DROPSHOT_SWITCH_SELECTOR).nth(controls.unlimitedSwitchIndex);
      // v3.8.756: 버튼형 스위치는 checked 가 없다 — aria-checked · data-state 로 읽는다
      const readSwitchState = () => unlimitedSwitch.evaluate((el: any) => el.checked === true
        || el.getAttribute('aria-checked') === 'true'
        || el.getAttribute('data-state') === 'checked', undefined, { timeout: 2500 });
      let unlimitedEnabled = await readSwitchState();
      if (!unlimitedEnabled) {
        // v3.8.376: sr-only input은 직접 클릭이 실제 토글로 이어지지 않는다 (연속발행 "인증오류"의 주범).
        //   구버전(ensureDropshotControlsLegacy)에 있던 부모 label/button 클릭 우회를 복원한다.
        //   기존 코드는 이미 ON인 따뜻한 페이지에서만 통과했고, cold board(OFF)에서는 절대 못 켰다.
        const handle = await unlimitedSwitch.elementHandle().catch(() => null);
        if (handle) {
          const parentHandle = await handle.evaluateHandle(
            (el: any) => el.closest('button') || el.closest('label') || el.parentElement,
          ).catch(() => null);
          const parentEl = parentHandle?.asElement?.();
          if (parentEl) {
            await parentEl.click({ force: true, timeout: 5_000 }).catch(() => {});
            await wait(700);
            unlimitedEnabled = await readSwitchState();
          }
        }
      }
      if (!unlimitedEnabled) {
        // 부모 클릭도 실패하면 기존 방식 재시도 (일부 렌더링에서는 직접 클릭이 유효)
        if (await hasDropshotDialog(page)) {
          throw new Error('드롭샷에서 무제한 이용 권한 또는 추가 확인이 필요합니다. 유료 크레딧 모드로는 자동 생성하지 않습니다.');
        }
        try {
          await unlimitedSwitch.check({ force: true, timeout: 5_000 });
        } catch {
          await unlimitedSwitch.click({ force: true, timeout: 5_000 }).catch(() => {});
        }
        await wait(500);
        unlimitedEnabled = await readSwitchState();
      }
      if (!unlimitedEnabled) throw new Error('Dropshot 계정에서 무제한 모드를 켤 수 없습니다. 드롭샷의 무제한 이용 권한을 확인해 주세요. 유료 크레딧 모드로는 자동 생성하지 않습니다.');
      onLog?.('🎛️ [Dropshot] 무제한 모드 ON 확인');

      controls = await inspectDropshotEditorControls(page);
      if (controls.imageCountDecreaseIndex < 0) {
        throw new Error('Dropshot 이미지 수량 컨트롤을 찾지 못했습니다. 사이트 UI 변경 여부를 확인해주세요.');
      }
      let safety = 8;
      while (controls.imageCount > 1 && safety-- > 0) {
        const decreaseButton = page.locator(DROPSHOT_DECREASE_SELECTOR).nth(controls.imageCountDecreaseIndex);
        await decreaseButton.click({ timeout: 5_000 });
        await wait(250);
        controls = await inspectDropshotEditorControls(page);
      }
      const count = controls.imageCount;
      if (count !== 1) throw new Error(`Dropshot 이미지 수량을 1장으로 설정하지 못했습니다 (현재 ${count || '알 수 없음'}장).`);
      onLog?.('🖼️ [Dropshot] 이미지 수량 1장 확인');
      return;
    } catch (error: any) {
      lastError = error;
      if (isDropshotLoginUrl(page.url())) {
        throw new Error('Dropshot 로그인이 만료되었습니다. [리더스 나노바나나 로그인]으로 다시 로그인해주세요.');
      }
      if (error?.message?.includes('유료 크레딧 모드')) break;
      if (attempt < 3) {
        const detail = await getDropshotEditorDiagnostics(page);
        onLog?.(`🔄 [Dropshot] 편집 보드 갱신 감지, 설정 재시도 (${attempt}/3): ${(error?.message || error).slice(0, 120)} | ${detail.slice(0, 220)}`);
        await wait(750);
      }
    }
  }

  const message = lastError?.message || String(lastError || 'unknown');
  onLog?.(`❌ [Dropshot] 무제한 설정 확인 실패: ${message.slice(0, 180)}`);
  throw new Error(message);
}

// v3.8.386: 죽은 신호 → 살아있는 신호로 교체.
//   구버전은 /api/me 와 CognitoIdentityServiceProvider 쿠키만 봤는데, 실측상 전자는 404이고
//   후자는 현재 사이트가 쓰지 않는다(지금은 ds.session-token.*). 그래서 정상 로그인 상태에서도
//   계정(userName/email)이 늘 비었고, 화면엔 "로그인 세션 · 연동됨"만 떠서
//   "무제한이 인식이 안 된다"로 보였다. 기능은 되는데 표기만 죽어 있던 셈이다.
//   실측 2026-07-30: /api/auth/session -> 200 { user: { id, email, name, firebaseUid } }
async function getDropshotSessionInfo(page: any): Promise<Pick<DropshotLoginStatus, 'loggedIn' | 'userId' | 'userName' | 'email' | 'message'>> {
  try {
    const raw = await page.evaluate(async (sessionUrl: string) => {
      try {
        const res = await fetch(sessionUrl, { credentials: 'include' });
        if (!res.ok) return { ok: false, status: res.status };
        const body: any = await res.json().catch(() => null);
        const user = body && body.user;
        // 로그아웃 상태에서는 빈 객체/401이 온다 — id 또는 email이 있어야 실제 세션이다.
        if (!user || !(user.id || user.email)) return { ok: false, status: res.status };
        return {
          ok: true,
          userId: user.id ? String(user.id) : '',
          userName: user.name ? String(user.name) : '',
          email: user.email ? String(user.email) : '',
        };
      } catch (e: any) {
        return { ok: false, err: String(e?.message || e).slice(0, 80) };
      }
    }, DROPSHOT_SESSION_API);

    if (raw?.ok) {
      const info: Pick<DropshotLoginStatus, 'loggedIn' | 'userId' | 'userName' | 'email' | 'message'> = {
        loggedIn: true,
        message: 'OK',
      };
      // exactOptionalPropertyTypes — 빈 값은 아예 넣지 않는다.
      if (raw.userId) info.userId = raw.userId;
      if (raw.userName) info.userName = raw.userName;
      if (raw.email) info.email = raw.email;
      return info;
    }

    // API가 네트워크/CORS로 실패했을 때의 보조 신호. 계정 정보는 못 채우지만 로그인은 인정한다.
    if (await hasDropshotSessionCookie(page)) {
      return { loggedIn: true, message: '세션 쿠키로 확인 (계정 정보는 조회하지 못함)' };
    }
    return { loggedIn: false, message: 'Dropshot 인증 세션을 확인하지 못했습니다.' };
  } catch (error: any) {
    return { loggedIn: false, message: `session evaluate err: ${error?.message || error}` };
  }
}

async function wait(ms: number): Promise<void> {
  await new Promise(r => setTimeout(r, ms));
}

type DropshotGenerationSession = {
  authenticated: boolean;
  message: string;
};

function isDropshotBoardUrl(url: string): boolean {
  return /aistudio\.dropshot\.io\/ko\/workspace\/board/i.test(String(url || ''));
}

function isDropshotLoginUrl(url: string): boolean {
  return /stock\.dropshot\.io\/ko\/login/i.test(String(url || ''));
}

// v3.8.369: 로그인 직후에도 "생성 연동 준비 안됨"이 뜨던 문제 fix
//   과거: 무조건 로그인 URL로 goto 한 뒤 7초 안에 board로 리다이렉트되는지만 봤다.
//         사용자가 방금 로그인해 이미 board에 있는 페이지조차 로그인 URL로 되돌려 보냈고,
//         크로스 도메인 리다이렉트(stock -> aistudio)가 7초를 넘기면 미인증으로 오판했다.
//         (goto는 45초를 기다리는데 리다이렉트 확인은 7초라 불균형도 컸다)
//   현재: 이미 board에 있으면 인증 API로 직접 확인한다. 편집기 셸은 로그아웃 상태에서도
//         렌더되지만 API는 401/403을 돌려주므로, URL만 보는 것보다 강한 신호다.
//         API가 불확실할 때만 기존 리다이렉트 검사로 폴백하며, 대기 시간을 20초로 늘렸다.
const DROPSHOT_AUTH_REDIRECT_WAIT_MS = 20_000;

// v3.8.370: 실제 브라우저로 엔드포인트를 실측해 확정한 인증 신호.
//   실측 결과 (aistudio.dropshot.io board, 로그인 상태):
//     api.aistudio.dropshot.io/v1/user/subscription  -> TypeError: Failed to fetch (엔드포인트 없음/CORS)
//     /api/me, /api/user, /api/v1/me                 -> 404
//     /api/auth/session                              -> 200 {"user":{"id","email","name",...},"idToken":"..."}
//   즉 기존 코드가 쓰던 구독 API는 항상 예외로 떨어져 catch에 삼켜지고 있었다.
//   유일하게 동작하는 인증 신호는 /api/auth/session 이며, 세션 쿠키는 ds.session-token.* 이다.
const DROPSHOT_SESSION_API = 'https://aistudio.dropshot.io/api/auth/session';

type DropshotSessionProbe = { ok: boolean; status?: number; name?: string; signedOut?: boolean };

/**
 * Reads one /api/auth/session reply. `signedOut` is true only for "the site answered 200 with valid JSON and nobody is in it"
 * (measured 2026-11-10: a logged-out profile stays on the board and gets 200 + `null`). Errors, 401/403, 5xx and non-JSON
 * (e.g. a challenge page) stay "unknown" - they must not be reported as an expired login.
 */
export function classifyDropshotSessionResponse(status: number, bodyText: string): DropshotSessionProbe {
  if (!(status >= 200 && status < 300)) return { ok: false, status };
  let body: any;
  try { body = JSON.parse(String(bodyText ?? '')); } catch { return { ok: false, status }; }
  const user = body && typeof body === 'object' ? body.user : null;
  const name = user ? String(user.name || user.email || '') : '';
  // user.id 또는 email이 있어야 실제 로그인 세션 (로그아웃 시엔 null/빈 객체/401)
  if (user && (user.id || user.email)) return { ok: true, status, name };
  return { ok: false, status, signedOut: true };
}

async function probeDropshotAuthApi(page: any): Promise<DropshotSessionProbe> {
  try {
    const raw: any = await page.evaluate(async (sessionUrl: string) => {
      try {
        const res = await fetch(sessionUrl, { credentials: 'include' });
        return { status: res.status, text: await res.text().catch(() => '') };
      } catch {
        return null;
      }
    }, DROPSHOT_SESSION_API);
    if (!raw || typeof raw.status !== 'number') return { ok: false };
    return classifyDropshotSessionResponse(raw.status, raw.text);
  } catch {
    return { ok: false };
  }
}

// 세션 쿠키 존재 여부 — API가 네트워크 문제로 실패했을 때의 보조 신호.
// 실측 확인: 로그인 시 .dropshot.io 도메인에 ds.session-token.0 / ds.session-token.1 (httpOnly)이 생성된다.
async function hasDropshotSessionCookie(page: any): Promise<boolean> {
  try {
    const context = typeof page.context === 'function' ? page.context() : null;
    if (!context || typeof context.cookies !== 'function') return false;
    const cookies = await context.cookies();
    return (cookies || []).some((c: any) =>
      /dropshot/i.test(String(c?.domain || '')) &&
      /^ds\.session-token/i.test(String(c?.name || '')) &&
      String(c?.value || '').length > 100,
    );
  } catch {
    return false;
  }
}

export async function verifyDropshotGenerationSession(page: any): Promise<DropshotGenerationSession> {
  try {
    // v3.8.370 실측: 로그인 URL(stock.dropshot.io/ko/logIn?redirectTo=board)은
    //   로그인이 완료된 상태에서도 board로 자동 리다이렉트하지 않는다(16초 관찰 결과 그대로 머무름).
    //   따라서 "로그인 URL로 보내서 리다이렉트되는지 본다"는 기존 판정은 항상 실패했다.
    //   → board로 직접 이동한 뒤 세션 API로 확인한다. 로그인 안 됐으면 board가 로그인 페이지로 튕긴다.
    if (!isDropshotBoardUrl(String(page.url?.() || ''))) {
      await page.goto(BOARD_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    }

    const deadline = Date.now() + DROPSHOT_AUTH_REDIRECT_WAIT_MS;
    // True only when the latest check in the window was "site answered 200 and nobody is signed in".
    // The 20 s polling stays: right after a login the session can be briefly empty (v3.8.369).
    let lastAnswerWasSignedOut = false;
    while (Date.now() < deadline) {
      lastAnswerWasSignedOut = false;
      const url = String(page.url?.() || '');
      if (isDropshotLoginUrl(url)) {
        return { authenticated: false, message: 'Dropshot 생성 권한 인증이 필요합니다. Google 또는 Kakao 로그인을 완료해주세요.' };
      }
      if (isDropshotBoardUrl(url)) {
        const probe = await probeDropshotAuthApi(page);
        if (probe.ok) {
          return {
            authenticated: true,
            message: `Dropshot 생성 권한 세션 확인${probe.name ? ` (${probe.name})` : ''}`,
          };
        }
        if (probe.status === 401 || probe.status === 403) {
          return { authenticated: false, message: 'Dropshot 생성 권한 인증이 필요합니다. Google 또는 Kakao 로그인을 완료해주세요.' };
        }
        // 세션 API가 네트워크 오류로 불확실할 때만 쿠키를 보조 신호로 사용
        if (!probe.signedOut && await hasDropshotSessionCookie(page)) {
          return { authenticated: true, message: 'Dropshot 생성 권한 세션 확인 (세션 쿠키)' };
        }
        lastAnswerWasSignedOut = probe.signedOut === true;
      }
      await wait(500);
    }
    const finalUrl = String(page.url?.() || '');
    if (isDropshotLoginUrl(finalUrl)) {
      return { authenticated: false, message: 'Dropshot 생성 권한 인증이 필요합니다. Google 또는 Kakao 로그인을 완료해주세요.' };
    }
    // The site stays on the board when logged out (200 + no user): tell the user to log in again instead of "could not verify".
    if (lastAnswerWasSignedOut) {
      return { authenticated: false, message: 'Dropshot 로그인이 만료되었습니다. [리더스 나노바나나 로그인]으로 다시 로그인해주세요.' };
    }
    return { authenticated: false, message: `Dropshot 생성 권한을 확인하지 못했습니다 (${finalUrl || 'unknown URL'})` };
  } catch (error: any) {
    return { authenticated: false, message: `Dropshot 생성 권한 확인 실패: ${error?.message || error}` };
  }
}

type DropshotLoginSurface = {
  ready: boolean;
  textLength: number;
  controls: number;
  title: string;
  url: string;
};

async function inspectDropshotLoginSurface(page: any): Promise<DropshotLoginSurface> {
  return await page.evaluate(() => {
    const body = document.body;
    const text = String(body?.innerText || '').replace(/\s+/g, ' ').trim();
    const controls = body
      ? body.querySelectorAll('button, a[href], input, textarea, [role="button"], [role="textbox"]').length
      : 0;
    return {
      ready: text.length >= 24 && controls > 0,
      textLength: text.length,
      controls,
      title: document.title || '',
      url: location.href,
    };
  });
}

async function waitForDropshotLoginSurface(page: any, timeoutMs = DROPSHOT_LOGIN_SURFACE_WAIT_MS): Promise<DropshotLoginSurface> {
  const deadline = Date.now() + timeoutMs;
  let last: DropshotLoginSurface = {
    ready: false,
    textLength: 0,
    controls: 0,
    title: '',
    url: '',
  };
  while (Date.now() < deadline) {
    last = await inspectDropshotLoginSurface(page);
    if (last.ready) return last;
    await wait(500);
  }
  return last;
}

async function clearDropshotBrowserCache(page: any): Promise<void> {
  try {
    const context = typeof page.context === 'function' ? page.context() : null;
    const session = context && typeof context.newCDPSession === 'function'
      ? await context.newCDPSession(page)
      : null;
    if (!session) return;
    try {
      await session.send('Network.clearBrowserCache');
      await session.send('Network.setCacheDisabled', { cacheDisabled: true });
    } finally {
      if (typeof session.detach === 'function') await session.detach().catch(() => undefined);
    }
  } catch {
    // Cache recovery is best-effort. Cookies remain untouched so a login session is preserved.
  }
}

async function openDropshotLoginSurface(page: any): Promise<DropshotLoginSurface> {
  let last: DropshotLoginSurface | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await clearDropshotBrowserCache(page);
    const url = attempt === 0
      ? DROPSHOT_AUTH_URL
      : `${DROPSHOT_AUTH_URL}&orbit_login_retry=${Date.now()}`;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    try { await page.bringToFront(); } catch { /* ignore */ }
    last = await waitForDropshotLoginSurface(page);
    if (last.ready) return last;
  }

  const detail = last
    ? `text=${last.textLength}, controls=${last.controls}, title=${last.title || 'none'}`
    : 'no document state';
  throw new Error(`Dropshot 로그인 화면을 불러오지 못했습니다 (${detail}). 네트워크 상태를 확인한 뒤 다시 시도해주세요.`);
}

async function resetDropshotBoard(page: any, onLog?: (m: string) => void): Promise<void> {
  const session = await verifyDropshotGenerationSession(page);
  if (!session.authenticated) {
    throw new Error(session.message);
  }
  onLog?.('🔄 [Dropshot] 새 board 화면으로 초기화');
}

async function fillDropshotPrompt(page: any, prompt: string): Promise<void> {
  for (const selector of PROMPT_SELECTORS) {
    try {
      const handles = await page.$$(selector);
      for (const el of handles) {
        const usable = await el.evaluate((node: any) => {
          const rect = node.getBoundingClientRect?.();
          const style = window.getComputedStyle?.(node);
          const tag = String(node.tagName || '').toLowerCase();
          const role = String(node.getAttribute?.('role') || '').toLowerCase();
          const className = String(node.className || '');
          const disabled = node.disabled === true || node.getAttribute?.('aria-disabled') === 'true';
          const visible = !!rect && rect.width > 20 && rect.height > 10
            && style?.display !== 'none'
            && style?.visibility !== 'hidden'
            && Number(style?.opacity || '1') > 0;
          const editable = tag === 'textarea'
            || tag === 'input'
            || node.isContentEditable
            || role === 'textbox'
            || node.getAttribute?.('data-slate-editor') === 'true'
            || /ProseMirror/i.test(className);
          const type = String(node.getAttribute?.('type') || '').toLowerCase();
          const excluded = ['hidden', 'password', 'email', 'search', 'url'].includes(type);
          return visible && editable && !disabled && !excluded;
        }).catch(() => false);
        if (!usable) continue;

        await el.click({ timeout: 3000 }).catch(() => {});
        const filled = await el.evaluate((node: any, value: string) => {
          const tag = String(node.tagName || '').toLowerCase();
          if (tag === 'textarea' || tag === 'input') {
            const proto = tag === 'textarea' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(node, value);
            else node.value = value;
            node.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
            node.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          }
          return false;
        }, prompt).catch(() => false);

        if (!filled) {
          await page.keyboard.press('Control+A').catch(() => {});
          await page.keyboard.press('Backspace').catch(() => {});
          await page.keyboard.insertText(prompt).catch(async () => {
            await page.keyboard.type(prompt, { delay: 2 });
          });
        }

        const hasValue = await el.evaluate((node: any, expected: string) => {
          const current = String(node.value || node.textContent || node.innerText || '');
          return current.includes(expected.slice(0, 24)) || current.length >= Math.min(24, expected.length);
        }, prompt).catch(() => false);
        if (hasValue) return;
      }
    } catch { /* try next selector */ }
  }

  const diagnostics = await page.evaluate(() => {
    const candidates = Array.from(document.querySelectorAll('textarea,input,[contenteditable="true"],[role="textbox"],[data-slate-editor="true"],.ProseMirror'))
      .slice(0, 12)
      .map((node: any) => {
        const rect = node.getBoundingClientRect?.();
        const tag = String(node.tagName || '').toLowerCase();
        const attrs = [
          node.getAttribute?.('placeholder'),
          node.getAttribute?.('aria-label'),
          node.getAttribute?.('data-placeholder'),
          node.getAttribute?.('role'),
        ].filter(Boolean).join('/');
        return `${tag}[${Math.round(rect?.width || 0)}x${Math.round(rect?.height || 0)}] ${attrs}`.trim();
      });
    return `url=${location.href}; candidates=${candidates.join(' | ') || 'none'}`;
  }).catch((e: any) => `diagnostics failed: ${e?.message || e}`);

  throw new Error(`Dropshot 프롬프트 입력창을 찾지 못했습니다 (${diagnostics})`);
}

export async function resolveDropshotGenerateControl(page: any, preflight = false): Promise<DropshotGenerateControlResult> {
  return await page.evaluate((allowEmptyPrompt: boolean) => {
    const isVisible = (node: Element | null): boolean => {
      if (!node) return false;
      const rect = (node as HTMLElement).getBoundingClientRect?.();
      const style = window.getComputedStyle?.(node);
      return !!rect
        && rect.width > 4
        && rect.height > 4
        && style?.display !== 'none'
        && style?.visibility !== 'hidden'
        && Number(style?.opacity || '1') > 0;
    };

    const actionMeta = (button: HTMLButtonElement): string => [
      button.textContent,
      button.getAttribute('aria-label'),
      button.title,
      button.getAttribute('data-testid'),
      button.getAttribute('data-action'),
      button.getAttribute('name'),
      button.className,
    ].filter(Boolean).join(' ').trim();

    const buttonText = (button: HTMLButtonElement): string => {
      const meta = actionMeta(button);
      return `${meta} type=${button.getAttribute('type') || 'button'}`.trim();
    };

    const hasExplicitGenerateIntent = (button: HTMLButtonElement): boolean => {
      const meta = actionMeta(button);
      return /이미지\s*(?:생성|만들기)|생성(?:하기)?|만들기|생성\s*실행|generate|create|submit|send|제출|보내기/i.test(meta);
    };

    const isBadButton = (button: HTMLButtonElement): boolean => {
      // Unlimited can also be a badge on the actual submit button.
      const meta = button.type === 'submit' && /생성하기|generate/i.test(button.innerText)
        ? actionMeta(button).replace(/무제한|unlimited/gi, '') : actionMeta(button);
      return /업로드|upload|reference|참조|삭제|remove|trash|취소|cancel|닫기|close|로그인|login|요금|결제|구독|플랜|plan|upgrade|무제한|unlimited|minus|plus|증가|감소|새\s*창|프롬프트\s*자동\s*완성|자동\s*완성|autocomplete|auto[\s_-]*complete|suggest(?:ion)?|추천|enhance/i.test(meta);
    };

    const findPrompt = (): Element | null => {
      const exact = document.querySelector('textarea[placeholder="어떤 장면을 만들고 싶나요?"]');
      if (isVisible(exact)) return exact;
      const candidates = Array.from(document.querySelectorAll('textarea,[contenteditable="true"],[role="textbox"],[data-slate-editor="true"],.ProseMirror'));
      return candidates.find((node: any) => {
        const rect = node.getBoundingClientRect?.();
        const style = window.getComputedStyle?.(node);
        const meta = [
          node.getAttribute?.('placeholder'),
          node.getAttribute?.('aria-label'),
          node.getAttribute?.('data-placeholder'),
          node.getAttribute?.('role'),
          node.value,
          node.textContent,
        ].filter(Boolean).join(' ');
        return rect && rect.width > 20 && rect.height > 10
          && style?.display !== 'none'
          && style?.visibility !== 'hidden'
          && /장면|만들|prompt|describe|image|textbox/i.test(meta);
      }) || null;
    };

    const promptEl = findPrompt();
    const promptRect = promptEl ? (promptEl as HTMLElement).getBoundingClientRect?.() : null;
    const promptForm = promptEl?.closest('form') as HTMLFormElement | null;
    const isPromptSubmit = (button: HTMLButtonElement): boolean => {
      if (button.type !== 'submit' || !promptForm) return false;
      const owner = button.form || button.closest('form');
      return owner === promptForm || promptForm.contains(button);
    };

    const scoreButton = (button: HTMLButtonElement): number => {
      if (!isVisible(button) || button.closest('[role="dialog"],[role="alertdialog"]')) return -999;
      if (promptForm && !promptForm.contains(button) && button.form !== promptForm) return -999;
      if (button.type !== 'submit' && /생성\s*개수|increase|decrease|만들고 싶나요/i.test(actionMeta(button))) return -999;
      const empty = promptEl && !String((promptEl as HTMLTextAreaElement).value || promptEl.textContent || '').trim();
      if (!(allowEmptyPrompt && empty && isPromptSubmit(button))
        && (button.disabled || button.getAttribute('aria-disabled') === 'true')) return -999;
      if (isBadButton(button)) return -500;
      const explicit = hasExplicitGenerateIntent(button);
      const promptSubmit = isPromptSubmit(button);
      // Proximity and icons are only tie-breakers. They must never turn a
      // helper such as "프롬프트 자동완성" into a generation action.
      if (!explicit && (!promptSubmit || promptForm!.querySelectorAll('button[type="submit"]').length > 1)) return -400;
      let score = explicit ? 180 : 0;
      if (promptSubmit) score += 140;
      if (button.querySelector('svg,img')) score += 12;
      const rect = button.getBoundingClientRect();
      if (promptRect) {
        const closeToPrompt = rect.left >= promptRect.left - 40
          && rect.right <= promptRect.right + 120
          && rect.top >= promptRect.top - 80
          && rect.bottom <= promptRect.bottom + 140;
        if (closeToPrompt) score += 35;
        if (rect.left > promptRect.left + promptRect.width * 0.55) score += 15;
      }
      return score;
    };

    const allButtons = Array.from(document.querySelectorAll('button')) as HTMLButtonElement[];
    const candidates = allButtons
      .map(button => ({
        button,
        score: scoreButton(button),
        explicit: hasExplicitGenerateIntent(button),
        promptSubmit: isPromptSubmit(button),
      }))
      .filter(item => item.score >= 120 && (item.explicit || item.promptSubmit))
      .sort((a, b) => b.score - a.score);
    const best = candidates[0];
    if (best) {
      // The compact submit button has a second line with the credit price in paid mode.
      const price = best.button.innerText.match(/(?:생성(?:하기)?|generate|create)\s*(?:크레딧|credits?)?\s*([\d,]+)/i);
      if ((price?.[1] && Number(price[1].replace(/,/g, '')) > 0)
        || /[1-9][\d,]*\s*(?:크레딧|credits?)/i.test(best.button.innerText)) {
        return { ready: false, clicked: false, detail: 'Dropshot 생성 버튼에 크레딧 비용이 표시되어 생성을 중단했습니다.' };
      }
      const detail = `button score=${best.score} text="${buttonText(best.button).slice(0, 120)}"`;
      return {
        ready: true,
        clicked: false,
        detail,
        candidate: actionMeta(best.button).slice(0, 160),
        buttonIndex: allButtons.indexOf(best.button),
      };
    }

    const diagnostics = allButtons.slice(0, 24).map((button, idx) => {
      const rect = button.getBoundingClientRect();
      return `${idx + 1}:${button.disabled ? 'disabled' : 'enabled'}:${Math.round(rect.width)}x${Math.round(rect.height)}:${buttonText(button).slice(0, 80)}`;
    }).join(' | ');
    return {
      ready: false,
      clicked: false,
      detail: '실제 이미지 생성 버튼 후보를 찾지 못함',
      diagnostics,
    };
  }, preflight);
}

async function clickDropshotGenerate(page: any): Promise<DropshotClickResult> {
  const control = await resolveDropshotGenerateControl(page);
  if (!control.ready || typeof control.buttonIndex !== 'number') return control;

  // A DOM-side button.click() is not treated as a real user action by every
  // Dropshot control. Use Playwright's input pipeline so the site's React
  // handler and the resulting POST request are both reliably triggered.
  const buttons = await page.$$('button');
  const button = buttons[control.buttonIndex];
  if (!button) {
    return {
      ...control,
      clicked: false,
      detail: '생성 버튼이 화면 갱신으로 변경되었습니다. 다시 확인해주세요.',
    };
  }

  try {
    await button.scrollIntoViewIfNeeded?.().catch(() => {});
    const verified = await inspectDropshotEditorControls(page);
    const current = await resolveDropshotGenerateControl(page);
    if (!current.ready || current.buttonIndex !== control.buttonIndex || current.candidate !== control.candidate) {
      return { clicked: false, detail: current.ready ? 'Dropshot 생성 버튼이 변경되었습니다.' : current.detail };
    }
    if (!verified.unlimitedEnabled || verified.imageCount !== 1 || !(verified.selectedNanoBananaPro || verified.selectedLite)
      || !await button.evaluate((el: HTMLButtonElement, index: number) =>
        document.querySelectorAll('button')[index] === el && !el.disabled && el.getAttribute('aria-disabled') !== 'true',
      control.buttonIndex)) {
      return { clicked: false, detail: 'Dropshot 모델·무제한 모드·수량 또는 생성 버튼이 바뀌어 생성을 중단했습니다.' };
    }
    await button.click({ timeout: 5_000 });
    return {
      ...control,
      clicked: true,
      detail: `${control.detail}; Playwright 실제 클릭 완료`,
    };
  } catch (error: any) {
    return {
      ...control,
      clicked: false,
      detail: `생성 버튼 실제 클릭 실패: ${error?.message || error}`,
    };
  }
}

function createDropshotGenerationStartObserver(page: any) {
  let requestUrl = '';
  let requestSeenAt = 0;
  let responseStatus: number | null = null;
  let responseStatusText = '';
  const isGenerationRequest = (request: any): boolean => {
    const url = String(request?.url?.() || '');
    const method = String(request?.method?.() || '').toUpperCase();
    return method === 'POST'
      && /dropshot\.io/i.test(url)
      && /generat|image|task|job|create|run|queue/i.test(url)
      && !/analytics|telemetry|sentry|event/i.test(url);
  };
  const onRequest = (request: any) => {
    try {
      if (isGenerationRequest(request)) {
        requestUrl = String(request?.url?.() || '');
        requestSeenAt = Date.now();
      }
    } catch {
      // Request diagnostics are advisory. The DOM fallback below remains valid.
    }
  };
  const onResponse = (response: any) => {
    try {
      const request = response?.request?.();
      if (!isGenerationRequest(request)) return;
      responseStatus = Number(response?.status?.() || 0) || null;
      responseStatusText = String(response?.statusText?.() || '').trim();
    } catch {
      // The request itself is sufficient to confirm that a click reached Dropshot.
    }
  };
  try { page.on?.('request', onRequest); } catch { /* no event bridge */ }
  try { page.on?.('response', onResponse); } catch { /* no event bridge */ }

  const hasDomStartSignal = async (): Promise<boolean> => {
    return await page.evaluate(() => {
      const isVisible = (node: Element | null): boolean => {
        if (!node) return false;
        const rect = (node as HTMLElement).getBoundingClientRect?.();
        const style = window.getComputedStyle?.(node);
        return !!rect && rect.width > 4 && rect.height > 4
          && style?.display !== 'none' && style?.visibility !== 'hidden'
          && Number(style?.opacity || '1') > 0;
      };
      const bodyText = document.body?.innerText || '';
      if (/이미지\s*생성\s*중|생성\s*중|generating|processing|queued|queue\s*position|대기열/i.test(bodyText)) return true;
      return Array.from(document.querySelectorAll('[aria-busy="true"], [data-state="loading"], [data-loading="true"], .animate-spin, .loading, .loader'))
        .some(node => isVisible(node));
    }).catch(() => false);
  };

  return {
    async waitForStart(): Promise<{ started: boolean; detail: string }> {
      const deadline = Date.now() + DROPSHOT_GENERATION_START_WAIT_MS;
      while (Date.now() < deadline) {
        if (responseStatus !== null) {
          const detail = `POST ${requestUrl} -> ${responseStatus}${responseStatusText ? ` ${responseStatusText}` : ''}`;
          return responseStatus >= 200 && responseStatus < 300
            ? { started: true, detail }
            : { started: false, detail: `Dropshot 생성 요청이 거부되었습니다: ${detail}` };
        }
        if (requestUrl && Date.now() - requestSeenAt >= 1_500) {
          return { started: true, detail: `POST ${requestUrl} 전송 확인 (서버 응답 대기)` };
        }
        if (await hasDomStartSignal()) return { started: true, detail: 'board 생성 진행 상태 확인' };
        await wait(500);
      }
      return { started: false, detail: '생성 요청 POST 또는 board 진행 상태를 확인하지 못함' };
    },
    dispose(): void {
      try { page.off?.('request', onRequest); } catch { /* ignore */ }
      try { page.off?.('response', onResponse); } catch { /* ignore */ }
    },
  };
}

async function getDropshotImageSnapshot(page: any): Promise<string[]> {
  return await page.evaluate(() => {
    const out = new Set<string>();
    const add = (value: string | null | undefined) => {
      const raw = String(value || '').trim();
      if (!raw) return;
      for (const part of raw.split(',')) {
        const url = part.trim().split(/\s+/)[0];
        if (url) out.add(url);
      }
    };
    for (const img of Array.from(document.querySelectorAll('img')) as HTMLImageElement[]) {
      add(img.src);
      add(img.currentSrc);
      add(img.getAttribute('src'));
      add(img.getAttribute('srcset'));
    }
    for (const source of Array.from(document.querySelectorAll('source')) as HTMLSourceElement[]) {
      add(source.srcset);
    }
    for (const node of Array.from(document.querySelectorAll('*')) as HTMLElement[]) {
      const bg = window.getComputedStyle(node).backgroundImage || '';
      const match = bg.match(/url\(["']?([^"')]+)["']?\)/);
      if (match?.[1]) add(match[1]);
    }
    return Array.from(out).filter(src =>
      (src.startsWith('data:image/')
        || src.startsWith('blob:')
        || /^https?:\/\//i.test(src))
      && !/\/icons?\/|\/sample\/|placeholder|avatar|logo|sprite|favicon|blank/i.test(src)
    );
  });
}

async function getDropshotGenerationDiagnostics(page: any): Promise<string> {
  return await page.evaluate(() => {
    const text = (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 360);
    const imgs = Array.from(document.querySelectorAll('img')) as HTMLImageElement[];
    const buttons = Array.from(document.querySelectorAll('button')) as HTMLButtonElement[];
    const imageSummary = imgs.slice(-8).map((img, idx) => {
      const src = img.currentSrc || img.src || '';
      return `${idx + 1}:${img.naturalWidth}x${img.naturalHeight}:${src.slice(0, 70)}`;
    }).join(' | ');
    const buttonSummary = buttons.slice(-10).map((button, idx) => {
      const meta = [button.textContent, button.getAttribute('aria-label'), button.title, button.getAttribute('type')]
        .filter(Boolean).join('/').replace(/\s+/g, ' ').slice(0, 60);
      return `${idx + 1}:${button.disabled ? 'disabled' : 'enabled'}:${meta}`;
    }).join(' | ');
    return `url=${location.href}; imgs=${imgs.length}; buttons=${buttons.length}; text="${text}"; recentImgs=${imageSummary}; recentButtons=${buttonSummary}`;
  }).catch((e: any) => `diagnostics failed: ${e?.message || e}`);
}

export async function urlToDataUrlInPage(page: any, url: string): Promise<string | null> {
  if (url.startsWith('data:image/')) return url;
  const inPage = await page.evaluate(async (imageUrl: string) => {
    const response = await fetch(imageUrl);
    if (!response.ok) throw new Error(`fetch failed ${response.status}`);
    const blob = await response.blob();
    if (!blob.type.startsWith('image/')) throw new Error(`not image ${blob.type}`);
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result as string);
      reader.onerror = () => reject(new Error('blob read failed'));
      reader.readAsDataURL(blob);
    });
  }, url).catch(() => null);
  if (inPage) return inPage;
  // v3.8.759: 결과 이미지는 img.aistudio.dropshot.io(다른 주소)라 페이지 안 fetch 가 CORS 로 막힌다(실측 "Failed to fetch").
  //   같은 쿠키를 쓰는 브라우저 요청으로 받는다 — 실측 200 image/jpeg 55,874B. blob: 은 페이지 밖에서 못 받는다.
  if (!/^https?:\/\//i.test(url)) return null;
  try {
    const res = await page.context().request.get(url, { timeout: 30_000 });
    if (!res.ok()) return null;
    const type = String(res.headers()['content-type'] || '').split(';')[0]!.trim();
    if (!type.startsWith('image/')) return null;
    const body: Buffer = await res.body();
    return `data:${type};base64,${body.toString('base64')}`;
  } catch {
    return null;
  }
}

/** v3.8.759: 보드에서 다시 재 볼 수 있게 내보낸다 — 새 이미지 중 isOwnDropshotResultCandidate 를 통과한 것만 쓴다 */
export async function findDropshotResultDataUrl(page: any, beforeSrcs: string[], onLog?: (m: string) => void): Promise<string | null> {
  const raw: DropshotRawImageCandidate[] = await page.evaluate((before: string[]) => {
    const beforeSet = new Set(before);
    const out: DropshotRawImageCandidate[] = [];
    const add = (src: string | null | undefined, width: number, height: number, node: Element, kind: string) => {
      const value = String(src || '').trim();
      if (!value || beforeSet.has(value)) return;
      if (!(value.startsWith('data:image/') || value.startsWith('blob:') || /^https?:\/\//i.test(value))) return;
      const rect = node.getBoundingClientRect();
      out.push({
        src: value,
        width,
        height,
        renderedWidth: rect.width,
        renderedHeight: rect.height,
        kind,
        inJobList: !!node.closest('a[href*="/workspace/board/"]'),
        inDialog: !!node.closest('[role="dialog"],[role="alertdialog"]'),
      });
    };

    for (const img of Array.from(document.querySelectorAll('img')) as HTMLImageElement[]) {
      const width = img.naturalWidth || img.width || 0;
      const height = img.naturalHeight || img.height || 0;
      add(img.currentSrc || img.src, width, height, img, 'img');
      add(img.getAttribute('src'), width, height, img, 'img-src');
      const srcset = img.getAttribute('srcset') || '';
      for (const part of srcset.split(',')) add(part.trim().split(/\s+/)[0], width, height, img, 'img-srcset');
    }

    for (const node of Array.from(document.querySelectorAll('*')) as HTMLElement[]) {
      const bg = window.getComputedStyle(node).backgroundImage || '';
      const match = bg.match(/url\(["']?([^"')]+)["']?\)/);
      if (match?.[1]) add(match[1], 0, 0, node, 'background');
    }
    return out;
  }, beforeSrcs).catch(() => []);

  const candidates = raw
    .filter(isOwnDropshotResultCandidate)
    .sort((a, b) => (b.renderedWidth * b.renderedHeight) - (a.renderedWidth * a.renderedHeight));
  if (!candidates.length) return null;
  const firstCandidate = candidates[0];
  if (firstCandidate) {
    onLog?.(`🔎 [Dropshot] 결과 후보 ${candidates.length}개 감지(새 이미지 ${raw.length}개 중): ${firstCandidate.kind} ${Math.round(firstCandidate.renderedWidth)}x${Math.round(firstCandidate.renderedHeight)}`);
  }
  for (const candidate of candidates.slice(0, 4)) {
    const dataUrl = await urlToDataUrlInPage(page, candidate.src);
    if (dataUrl && dataUrl.startsWith('data:image/') && dataUrl.length > 20_000) {
      return dataUrl;
    }
  }
  return null;
}

export async function ensurePage(onLog?: (m: string) => void): Promise<any> {
  if (_ensurePagePromise) {
    await _ensurePagePromise;
    if (cachedPage && cachedContext) {
      try {
        await cachedPage.evaluate(() => document.readyState);
        if (!cachedPage.url().includes('dropshot.io') || !cachedPage.url().includes('panel=image')) {
          await cachedPage.goto(BOARD_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
          await wait(3000);
        }
        const session = await verifyDropshotGenerationSession(cachedPage);
        if (session.authenticated) return cachedPage;
        await closeDropshotContext(cachedContext);
        cachedPage = null; cachedContext = null;
      } catch { /* 죽음 → 재초기화 */ }
    }
  }
  let lockResolve!: (value: any) => void;
  _ensurePagePromise = new Promise<any>(r => { lockResolve = r; });
  try { return await _ensurePageInternal(onLog); }
  finally { _ensurePagePromise = null; lockResolve(undefined); }
}

async function _ensurePageInternal(onLog?: (m: string) => void): Promise<any> {
  if (cachedPage && cachedContext) {
    try {
      await cachedPage.evaluate(() => document.readyState);
      if (!cachedPage.url().includes('dropshot.io') || !cachedPage.url().includes('panel=image')) {
        await cachedPage.goto(BOARD_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await new Promise(r => setTimeout(r, 3000));
      }
      const session = await verifyDropshotGenerationSession(cachedPage);
      if (session.authenticated) return cachedPage;
      onLog?.('🔐 [Dropshot] 캐시 세션 만료 감지 — 로그인 흐름으로 전환');
      await closeDropshotContext(cachedContext);
      cachedPage = null; cachedContext = null;
    } catch {
      cachedPage = null; cachedContext = null;
    }
  }

  const profileDir = getProfileDir();
  onLog?.('🌐 [Dropshot] 브라우저 준비 중...');

  // headless 먼저
  let context = await launchBrowser(profileDir, true, onLog);
  let page = context.pages()[0] || await context.newPage();
  const session = await verifyDropshotGenerationSession(page);
  if (session.authenticated) {
    onLog?.('✅ [Dropshot] 로그인 세션 확인');
    cachedContext = context; cachedPage = page;
    return page;
  }

  // 자동 이미지 생성 중에는 로그인 창을 띄우지 않는다. 빈 자동화 창이 남지 않도록
  // 환경설정의 명시적인 로그인 버튼에서만 visible 브라우저를 열게 한다.
  await closeDropshotContext(context);
  throw new Error(session.message);
}

// ═══════════════════════════════════════════════════
// 🎯 PUBLIC API
// ═══════════════════════════════════════════════════

export interface DropshotResult {
  ok: boolean;
  dataUrl: string;
  model?: string;
  error?: string;
}

/**
 * v3.6.4: Dropshot 로그인 상태 확인 (UI 자동화 부수 정보)
 *   - 캐시된 세션이 살아있는지 또는 새로 headless 진입해서 확인
 *   - 구독 정보까지 추출 (Pro 여부)
 */
export async function checkDropshotLogin(options: { force?: boolean } = {}): Promise<DropshotLoginStatus> {
  try {
    if (!options.force && _loginCheckCache) {
      const ttl = _loginCheckCache.result.loggedIn ? LOGIN_CHECK_OK_TTL_MS : LOGIN_CHECK_FAIL_TTL_MS;
      if (Date.now() - _loginCheckCache.ts < ttl) {
        return { ..._loginCheckCache.result, cached: true };
      }
    }

    const profileDir = getProfileDir();
    // headless로 빠르게 확인 (cached page 우선)
    let context = cachedContext;
    let page = cachedPage;
    let openedFresh = false;
    if (!context || !page) {
      context = await launchBrowser(profileDir, true);
      page = context.pages()[0] || await context.newPage();
      openedFresh = true;
    }

    const generationSession = await verifyDropshotGenerationSession(page);
    if (!generationSession.authenticated) {
      if (openedFresh) await closeDropshotContext(context);
      const result = { loggedIn: false, message: generationSession.message };
      _loginCheckCache = { ts: Date.now(), result };
      return result;
    }

    const rawInfo = await getDropshotSessionInfo(page);
    const info = {
      ...rawInfo,
      loggedIn: true,
      message: generationSession.message,
    };

    // 표시만으로 이용 권한을 추정하지 않는다.
    const subscription: 'pro' | 'free' | 'unknown' = 'unknown';
    let subscriptionLabel = '';
    try {
      const editor = await inspectDropshotEditorControls(page);
      if (editor.unlimitedEnabled && (editor.selectedNanoBananaPro || editor.selectedLite)) subscriptionLabel = '무제한 모드 사용 가능';
    } catch { /* 토글 확인 실패해도 loggedIn 정보는 유효 */ }

    if (openedFresh) {
      // v3.8.376: 인증 확인에 성공한 컨텍스트는 닫지 않고 캐시로 인계한다 (warm 인계).
      //   기존에는 여기서 닫고 곧이어 ensurePage가 다시 냉시작(cold board) → 무제한 토글이
      //   OFF/미하이드레이션 상태로 잡혀 연속발행에서 "인증오류"가 났다.
      if (!cachedContext && !cachedPage) {
        cachedContext = context;
        cachedPage = page;
      } else {
        await closeDropshotContext(context);
      }
    }

    const result = withDropshotSubscriptionMeta({
      ...info,
      subscription,
      ...(subscriptionLabel ? { subscriptionLabel } : {}),
    });
    _loginCheckCache = { ts: Date.now(), result };
    return result;
  } catch (e: any) {
    const result = { loggedIn: false, message: dropshotFailureMessage(e) };
    _loginCheckCache = { ts: Date.now(), result };
    return result;
  }
}

/**
 * 로그인 쿠키만이 아니라, 현재 board에서 실제 이미지 생성 컨트롤까지 확인한다.
 * 이 검사는 생성 요청을 보내지 않는다. 환경설정/연속발행의 사전 점검용이다.
 */
export async function verifyDropshotGenerationReady(
  options: { force?: boolean } = {},
): Promise<DropshotGenerationReadiness> {
  // A readiness check now sets the model, switch and count. Never change
  // them on the shared page in the middle of another generation.
  const next = _generationChain.then(() => checkGenerationControls(options));
  _generationChain = next.catch(() => undefined);
  return next;
}

async function checkGenerationControls(options: { force?: boolean }): Promise<DropshotGenerationReadiness> {
  const login = await checkDropshotLogin({ force: options.force === true });
  if (!login.loggedIn) {
    return {
      ...login,
      ready: false,
      message: login.message || 'Dropshot 로그인이 필요합니다.',
    };
  }

  let context: any = cachedContext;
  let page: any = cachedPage;
  let openedFresh = false;
  try {
    if (!context || !page) {
      context = await launchBrowser(getProfileDir(), true);
      page = context.pages()[0] || await context.newPage();
      openedFresh = true;
    }
    const generationSession = await verifyDropshotGenerationSession(page);
    if (!generationSession.authenticated) {
      return {
        ...withDropshotSubscriptionMeta(login),
        ready: false,
        message: generationSession.message,
      };
    }

    await ensureDropshotControls(page);
    const controls = await inspectDropshotEditorControls(page);
    if (!controls.unlimitedEnabled || controls.imageCount !== 1 || !(controls.selectedLite || controls.selectedNanoBananaPro)) {
      throw new Error('Dropshot 무제한 모드와 이미지 1장 설정을 확인하지 못했습니다.');
    }
    const control = await resolveDropshotGenerateControl(page, true);
    const status = withDropshotSubscriptionMeta({
      ...login,
      loggedIn: true,
      subscriptionLabel: controls.selectedLite ? 'Nano Banana 2 Lite 무제한 모드' : 'Nano Banana Pro 무제한 모드',
      message: generationSession.message,
    });
    const readiness: DropshotGenerationReadiness = {
      ...status,
      ready: control.ready,
      generateControl: control.candidate || control.detail,
      message: control.ready
        ? 'Dropshot 로그인과 실제 이미지 생성 버튼을 확인했습니다.'
        : `${control.detail}. 자동완성/추천 버튼은 생성 버튼으로 사용하지 않습니다.`,
    };
    if (control.diagnostics) readiness.diagnostics = control.diagnostics;
    return readiness;
  } catch (error: any) {
    return {
      ...withDropshotSubscriptionMeta(login),
      ready: false,
      message: `Dropshot 생성 준비 확인 실패: ${error?.message || error}`,
    };
  } finally {
    // v3.8.376: 준비 확인에 쓴 컨텍스트를 닫지 않고 캐시로 인계 (warm 인계).
    //   프리플라이트 직후 이어지는 실제 생성이 cold board에서 시작하지 않게 한다.
    if (openedFresh && context) {
      if (!cachedContext && !cachedPage && page) {
        cachedContext = context;
        cachedPage = page;
      } else {
        await closeDropshotContext(context);
      }
    }
  }
}

/**
 * v3.6.4: Dropshot visible 로그인 (사용자가 직접 로그인하는 흐름 명시적으로 trigger)
 *   - 환경설정의 "Dropshot 로그인" 버튼에서 호출
 *   - visible 브라우저 열고 5분 대기 → 사용자 로그인 완료 시 자동 close
 */
export type DropshotLoginResult = {
  loggedIn: boolean;
  userName?: string;
  subscription?: 'pro' | 'free' | 'unknown';
  subscriptionKnown?: boolean;
  subscriptionLabel?: string;
  message?: string;
};

/** v3.8.773: one login run at a time - a second press only brings the open login window forward and answers at once. */
export function loginDropshot(): Promise<DropshotLoginResult> {
  return loginFlight.run(_loginDropshotInternal, () => {
    void focusDropshotLoginWindow();
    return { loggedIn: false, message: DROPSHOT_LOGIN_BUSY_MESSAGE };
  });
}

async function _loginDropshotInternal(): Promise<DropshotLoginResult> {
  let context: any = null;
  try {
    const profileDir = getProfileDir();

    const preCheck = await checkDropshotLogin({ force: true });
    if (preCheck.loggedIn) {
      const result = withDropshotSubscriptionMeta({
        ...preCheck,
        cached: false,
        message: preCheck.subscriptionKnown
          ? '이미 로그인되어 있습니다.'
          // v3.8.371: 등급 API 부재는 정상 상태이므로 불안한 문구를 쓰지 않는다
          : '이미 로그인되어 있습니다. 연동 완료 상태입니다.',
      });
      _loginCheckCache = { ts: Date.now(), result };
      return result;
    }
    // v3.8.773: the profile is owned by another browser - a visible launch would only add blank tabs to it.
    if (preCheck.message === DROPSHOT_PROFILE_IN_USE_MESSAGE || preCheck.message === DROPSHOT_LOGIN_BUSY_MESSAGE) {
      return { loggedIn: false, message: preCheck.message };
    }

    // 기존 cached 닫기 (visible 새로 띄움)
    if (cachedContext) { await closeDropshotContext(cachedContext); cachedContext = null; cachedPage = null; }

    context = await launchBrowser(profileDir, false);
    loginWindowContext = context;
    let windowClosed = false;
    try { context.on?.('close', () => { windowClosed = true; }); } catch { /* best effort */ }
    const page = context.pages()[0] || await context.newPage();
    await openDropshotLoginSurface(page);

    // v3.8.363: 폴링 간격 5s → 1.2s 로 단축 (사용자 로그인 즉시 감지)
    //   기존: 최대 5초 지연으로 "로그인했는데 창이 안 닫힘" 체감
    //   신규: 최대 1.2초 내 감지, 총 대기 시간은 6분(300 * 1.2s)으로 유지
    let loggedIn = false;
    let userName: string | undefined;
    // v3.8.773: the site does not leave the login address by itself after a sign-in (measured 2026-11-12), so the wait loop
    //   judges from the session (cookie / session API through the context) and opens the board on its own. See dropshotLoginWatch.ts.
    //   v3.8.755 still holds inside the watcher: a board address alone is not a login - the session API must name a user
    //   (a signed-out board answers 200 with no user, measured 2026-10-08).
    const watcher = createDropshotLoginWatcher(context, {
      boardUrl: BOARD_URL,
      isBoardUrl: isDropshotBoardUrl,
      isLoginUrl: isDropshotLoginUrl,
      probeBoardPage: probeDropshotAuthApi,
      probeContextSession: (ctx: any) => probeDropshotContextSession(ctx, DROPSHOT_SESSION_API, classifyDropshotSessionResponse),
      onLog: (message: string) => console.log(message),
    });
    for (let i = 0; i < 300; i++) {
      await new Promise(r => setTimeout(r, 1200));
      if (windowClosed) break;
      try {
        const tick = await watcher.tick();
        if (!tick.done) continue;
        loggedIn = true;
        userName = tick.name || undefined;
        break;
      } catch { continue; }
    }
    if (loggedIn) {
      // v3.8.755: 예전엔 여기서 checkDropshotLogin 을 불렀다. 로그인 창이 같은 프로필을 쥐고 있어
      //   배경 브라우저가 못 떠서 늘 실패했고, 실패하면 무조건 "로그인 완료" 로 떨어졌다.
      //   배경 확인은 창을 닫은 뒤 아래에서 한다.
      const result: any = withDropshotSubscriptionMeta({
        loggedIn: true,
        ...(userName ? { userName } : {}),
        message: '로그인 완료',
        subscription: 'unknown',
      });
      // v3.8.755: 이미지는 배경 브라우저가 만든다. 창을 닫고, 배경이 같은 로그인을 이어받는지 확인한다.
      await closeDropshotContext(context);
      context = null;
      loginWindowContext = null;
      const background = await checkDropshotLogin({ force: true }).catch(() => null);
      if (!background?.loggedIn) {
        const failed = {
          ...result,
          loggedIn: false,
          ready: false,
          message: '로그인 창에서는 로그인됐지만, 이미지 생성용 배경 브라우저가 로그인을 이어받지 못했습니다. '
            + `잠시 뒤 [Dropshot 로그인]을 한 번 더 눌러주세요.${background?.message ? ` (${background.message})` : ''}`,
        };
        _loginCheckCache = { ts: Date.now(), result: failed };
        return failed;
      }
      const ready = await verifyDropshotGenerationReady();
      const merged = withDropshotSubscriptionMeta({
        ...result, ...background, ...ready, generationMessage: ready.message,
        message: ready.loggedIn ? '로그인 완료' : ready.message || '로그인을 다시 확인해 주세요.',
      });
      _loginCheckCache = { ts: Date.now(), result: merged };
      return merged;
    }
    const result = { loggedIn: false, message: windowClosed ? DROPSHOT_LOGIN_CLOSED_MESSAGE : '6분 내 로그인 미완료' };
    _loginCheckCache = { ts: Date.now(), result };
    return result;
  } catch (e: any) {
    const result = { loggedIn: false, message: dropshotFailureMessage(e) };
    _loginCheckCache = { ts: Date.now(), result };
    return result;
  } finally {
    if (context) await closeDropshotContext(context);
    loginWindowContext = null;
  }
}

/**
 * URL 이미지를 buffer로 다운로드 → setInputFiles용 file 객체로 변환.
 * dropshot UI의 reference 업로드 input은 일반 file input이므로 setInputFiles가 동작한다.
 */
async function downloadAsFileBuffer(url: string): Promise<{ name: string; mimeType: string; buffer: Buffer } | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    const ct = (res.headers.get('content-type') || 'image/jpeg').split(';')[0]?.trim() ?? 'image/jpeg';
    const ext = ct.includes('png') ? 'png' : ct.includes('webp') ? 'webp' : 'jpg';
    return { name: `ref-${Date.now()}.${ext}`, mimeType: ct, buffer: buf };
  } catch (e) {
    console.warn('[Dropshot] reference 다운로드 실패:', (e as any)?.message);
    return null;
  }
}

export async function makeDropshotImage(
  prompt: string,
  options: {
    aspectRatio?: '1:1' | '16:9' | '9:16' | '4:3' | '3:4';
    /**
     * v3.6.0: 이미지-투-이미지(reference) 지원.
     * 빈 배열/미설정 = 텍스트→이미지, URL 배열 = i2i (최대 4장 권장).
     * 각 URL을 다운로드해서 dropshot UI의 reference 업로드 input에 setInputFiles로 주입.
     */
    referenceImageList?: string[];
  } = {},
  onLog?: (m: string) => void,
): Promise<DropshotResult> {
  // v3.7.3: 모든 호출을 generation mutex로 직렬화.
  //   dropshot은 단일 브라우저 페이지 공유 → 병렬 호출 시 textarea 덮어쓰기로 마지막 prompt만 처리됨.
  //   chain에 .catch()로 ignore-error 부착해서 한 호출 실패가 다음 호출 차단하지 않도록.
  onLog?.('🍌 [Dropshot] 순차 대기열 등록 — 1개씩 처리합니다.');
  const next = _generationChain.then(() => _makeDropshotImageInternal(prompt, options, onLog));
  _generationChain = next.catch(() => undefined as any);
  return next;
}

async function _makeDropshotImageInternal(
  prompt: string,
  options: {
    aspectRatio?: '1:1' | '16:9' | '9:16' | '4:3' | '3:4';
    referenceImageList?: string[];
  } = {},
  onLog?: (m: string) => void,
): Promise<DropshotResult> {
  const MAX_RETRIES = 2;
  let currentPrompt = prompt;
  let lastError: string | null = null;

  try {
    let page = await ensurePage(onLog);
    onLog?.('🍌 [Dropshot] 단일 실행 잠금 획득 — 현재 이미지만 생성합니다.');

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      onLog?.(`🍌 [Dropshot] 이미지 생성 중... (시도 ${attempt}/${MAX_RETRIES})`);

      // v3.6.9: 한국어 짧은 prompt 자동 enhance (한국어 그대로 + 한국어 enhancer)
      //   nano-banana-pro는 multilingual이라 한국어를 잘 처리.
      //   짧으면 컨텍스트 부족 → 한국어로 시각적 디테일 자동 추가.
      const hasKorean = /[가-힯]/.test(currentPrompt);
      const isShort = currentPrompt.length < 50;
      const enhancedPrompt = (hasKorean && isShort)
        ? `${currentPrompt} — 본 주제를 직관적으로 표현하는 사실적 사진, 한국적 배경, 자연광, 시네마틱 4K, 텍스트 없음`
        : currentPrompt;

      // 매 호출마다 unique variation hint (한국어 + 영어 mixed, 강한 다양성 강제)
      const nonce = Math.random().toString(36).slice(2, 8);
      const variationSeed = Date.now().toString(36);
      const promptWithVariation = enhancedPrompt
        + ` (버전-${variationSeed}-${nonce}: 매번 완전히 다른 구도, 다른 시점, 다른 인물/배경/소품 — 이전 결과와 절대 같으면 안 됨)`;

      try {
        // 1. board URL 재진입. 이전 reference 업로드, 에러 화면, prompt 잔여 상태를 매번 비운다.
        await resetDropshotBoard(page, onLog);

        // v3.7.1: 무제한 모드 토글 ON + 카운터 1로 자동 설정 (매 호출마다 idempotent)
        await ensureDropshotControls(page, onLog);
        const model = (await inspectDropshotEditorControls(page)).selectedLite ? 'nano-banana-2-lite' : 'nano-banana-pro';

        // 2. 호출 전 DOM의 result 이미지 snapshot (이전 이미지 반복 캡처 방지)
        const beforeSrcs = await getDropshotImageSnapshot(page);

        // v3.6.0: reference 이미지가 있으면 i2i 모드 — 업로드 input에 setInputFiles로 주입
        const refList = (options.referenceImageList || []).slice(0, 4);
        if (refList.length > 0) {
          onLog?.(`📎 [Dropshot] reference ${refList.length}장 업로드 중...`);
          const buffers: Array<{ name: string; mimeType: string; buffer: Buffer }> = [];
          for (const url of refList) {
            const f = await downloadAsFileBuffer(url);
            if (f) buffers.push(f);
          }
          if (buffers.length > 0) {
            // Hidden audio/video panels also accept images. Only use the active
            // editor's file input, which can itself be visually hidden.
            const editor = page.locator('form:visible').filter({ has: page.locator(DROPSHOT_DECREASE_SELECTOR) });
            const root = await editor.count() === 1 ? editor : page.locator('body:not(:has(form))');
            const inputs = root.locator('input[type="file"][data-dropzone-accept="image"], ' +
              '[data-sentry-component="UploadedImage"] input[type="file"], input[type="file"][accept^="image"]');
            const fileInput = await inputs.first().elementHandle({ timeout: 2500 }).catch(() => null);
            if (fileInput) {
              try {
                await fileInput.setInputFiles(buffers);
                onLog?.(`✅ [Dropshot] reference ${buffers.length}장 업로드 완료`);
                await new Promise(r => setTimeout(r, 2500)); // upload 완료 대기
              } catch (e: any) {
                onLog?.(`⚠️ [Dropshot] reference 업로드 실패: ${e.message?.slice(0, 100)}`);
              }
            } else {
              onLog?.(`⚠️ [Dropshot] reference 업로드 input 못 찾음 (UI 변경?) — 텍스트→이미지로 폴백`);
            }
          }
        }

        // 3. 프롬프트 입력 (variation hint 포함)
        await fillDropshotPrompt(page, promptWithVariation);
        await wait(1000);

        // 4. 실제 생성 버튼만 클릭하고, 요청 시작 신호를 바로 확인한다.
        // 자동완성처럼 prompt 가까이에 있는 보조 버튼을 클릭한 뒤 210초를
        // 기다리는 상황을 차단한다.
        const startObserver = createDropshotGenerationStartObserver(page);
        try {
          const clickResult = await clickDropshotGenerate(page);
          onLog?.(`🖱️ [Dropshot] 생성 실행: ${clickResult.detail}`);
          if (!clickResult.clicked) {
            if (clickResult.diagnostics) {
              onLog?.(`⚠️ [Dropshot] 생성 버튼 진단: ${clickResult.diagnostics.slice(0, 240)}`);
            }
            throw new Error(`${clickResult.detail}. 자동완성/추천 버튼은 실행하지 않았습니다.`);
          }

          const started = await startObserver.waitForStart();
          if (!started.started) {
            throw new Error(`Dropshot 생성 요청이 시작되지 않았습니다: ${started.detail}`);
          }
          onLog?.(`✅ [Dropshot] 생성 요청 확인: ${started.detail}`);
        } finally {
          startObserver.dispose();
        }

        // 5. 결과 이미지 대기 — snapshot에 없던 NEW 이미지만 잡음
        // v3.8.130: nano-banana-pro는 90초를 넘기는 케이스가 있어 210초까지 기다린다.
        //   기존 90초 retry는 결과가 나올 타이밍에 board를 새로고침해 작업을 끊는 문제가 있었다.
        //   data:, blob:, currentSrc/srcset, background-image, CDN URL을 모두 후보로 본다.
        await new Promise(r => setTimeout(r, 5000)); // grace period: dropshot이 sample/placeholder를 일찍 보여주는 시간 회피
        const startTs = Date.now();
        let foundDataUrl: string | null = null;
        let lastProgressLogAt = 0;
        while ((Date.now() - startTs) < DROPSHOT_RESULT_WAIT_MS) {
          await new Promise(r => setTimeout(r, DROPSHOT_RESULT_POLL_MS));

          // v3.8.60: dropshot 에러 페이지 감지 — 즉시 폴백
          const dropshotError = await page.evaluate(() => {
            const bodyText = document.body?.innerText || '';
            return /이런[,\s]*문제가\s*발생|환불되었으니|크레딧은\s*환불|다시\s*시도해주세요|something went wrong|please try again/i.test(bodyText);
          });
          if (dropshotError) {
            console.warn('[DROPSHOT] ⚠️ dropshot 서버 에러 페이지 감지 — 즉시 폴백');
            throw new Error('dropshot 서버 에러: 잠시 후 재시도 필요');
          }

          foundDataUrl = await findDropshotResultDataUrl(page, beforeSrcs, onLog);
          if (foundDataUrl) break;

          const elapsed = Date.now() - startTs;
          if (elapsed - lastProgressLogAt >= 30_000) {
            lastProgressLogAt = elapsed;
            onLog?.(`⏳ [Dropshot] 결과 대기 중... ${Math.round(elapsed / 1000)}초/${Math.round(DROPSHOT_RESULT_WAIT_MS / 1000)}초`);
          }
        }

        if (foundDataUrl) {
          onLog?.('✅ [Dropshot] 이미지 생성 완료');
          return { ok: true, dataUrl: foundDataUrl, model };
        }

        const diagnostics = await getDropshotGenerationDiagnostics(page);
        lastError = `${Math.round(DROPSHOT_RESULT_WAIT_MS / 1000)}초 내 결과 이미지 미발견`;
        onLog?.(`🧪 [Dropshot] 결과 감지 진단: ${diagnostics.slice(0, 500)}`);
        onLog?.(`⚠️ [Dropshot] ${lastError} (시도 ${attempt})`);
      } catch (e: any) {
        lastError = e.message || String(e);
        onLog?.(`❌ [Dropshot] 시도 ${attempt} 실패: ${lastError}`);
        if (/유료 크레딧 모드|로그인이 만료|크레딧 비용/.test(lastError || '')) break;
        if (lastError && /Target closed|WebSocket|frame was detached|로그인 세션|board 진입|프롬프트 입력창|서버 에러|Timeout/i.test(lastError)) {
          await closeDropshotContext(cachedContext);
          cachedPage = null; cachedContext = null;
          if (attempt < MAX_RETRIES) {
            try { page = await ensurePage(onLog); } catch { /* next loop will return final error */ }
          }
        }
      }
    }
    return { ok: false, dataUrl: '', error: lastError || 'unknown' };
  } catch (e: any) {
    return { ok: false, dataUrl: '', error: e.message || String(e) };
  }
}
