/**
 * 🎯 이미지 디스패치 모듈
 * 
 * 사용자가 선택한 이미지 소스(imageSource)에 따라
 * 정확히 해당 엔진을 실행하고, 실패 시에만 폴백.
 * 
 * 기존 문제: ultimate-final-functions.ts에서 imageSource 값을 무시하고
 * 항상 NanoBanana → DALL-E → Leonardo → DeepInfra 체인을 실행함.
 * 
 * 이 모듈의 역할:
 * 1. 사용자 선택 엔진을 1순위로 실행
 * 2. 실패 시 다른 엔진으로 폴백 (선택 엔진 제외)
 * 3. 모든 엔진이 `{ok, dataUrl, error}` 통일 형식 반환
 * 4. AI 추론 기반 이미지 프롬프트 생성 (OpenAI→Gemini→Claude 폴백)
 */

import { makeNanoBananaProThumbnail } from '../thumbnail';
import { inferImagePrompt } from './imagePromptInference';
import { loadEnvFromFile } from '../env';
import { runImageGenerationQueued } from './image-generation-queue';

// ── 타입 ──
export interface ImageResult {
  ok: boolean;
  dataUrl: string;
  source: string;
  error?: string;
}

// ── 지원 엔진 목록 (단일 진실 소스) ──
//   2026-05-05 정리: dalle/leonardo/pollinations 제거 (verification 장벽 또는 좀비 코드).
//   v3.5.74: 'crawled' 추가 — URL 수집 이미지를 그대로 사용 (orchestration이 분기 처리)
//   v3.5.88: 나노바나나 3종 + GPT 이미지 2종을 독립 엔진으로 분리
//   🎯 v3.6.0: ImageFX/Flow 완전 제거.
//     이유: labs.google 브라우저 자동화는 reCAPTCHA/봇 차단과 끝없는 군비경쟁이라
//     "무료지만 자주 실패" → 신뢰성 backbone이 될 수 없다. 전부 공식 API 엔진으로 전환.
//     레거시 'imagefx'/'flow' 값은 normalizeImageEngine 에서 'nanobanana2'로 graceful redirect.
//     - nanobanana       = gemini-2.5-flash-image       (저비용 원조)
//     - nanobanana2      = gemini-nano-banana-2.1 (Pro 품질·Flash 가격, 현재 메인)
//     - nanobananapro    = gemini-3-pro-image    (Pro 모델, 비용 高)
//     - gptimage1        = OpenAI gpt-image-1
//     - gptimage2        = OpenAI gpt-image-2 (덕테이프) — 신분증 인증 필수
//     - gptimage25flare  = OpenAI gpt-image-2.5-flare (2026-09-08 출시, 기본 추천 — gpt-image-2 대비 품질↑·지연 50%↓)
//     - gptimage25sunburst = OpenAI gpt-image-2.5-sunburst (프리미엄 — 편집 제어 정밀, 생성 느림)
export const SUPPORTED_IMAGE_ENGINES = [
  'nanobanana',
  'nanobanana2',
  'nanobanana3',
  'nanobananapro',
  'gptimage1',
  'gptimage2',
  'gptimage25flare',
  'gptimage25sunburst',
  'prodia',       // v3.5.90: Prodia FLUX schnell (가성비 챔피언, ≈$0.001/장)
  'deepinfra',
  'leonardo',
  'dropshot-nanobanana-pro', // v3.6.0: Dropshot UI 자동화 (Pro 구독자 무제한)
  'muse-code-image',
  'muse-image',
  'genspark-image', // v3.8.761: 젠스파크 AI 이미지 (본인 계정 · Nano Banana 2 Flash Lite 무료 모델) — 작업 번호로 결과 수신
  'codex-image', // v3.8.768: Codex 구독 이미지 (본인 ChatGPT 구독 · codex exec 의 image_gen · 추가 비용 0원)
  'flow',
  'crawled',
  'text',
  'svg',
  'none',
  'skip',
] as const;

export type ImageEngine = typeof SUPPORTED_IMAGE_ENGINES[number];

/**
 * 사용자 입력(또는 UI 기본값)을 dispatcher가 인식하는 엔진명으로 정규화.
 * 미지원 값 ('auto', 'default', 'pollinations' 이외 레거시 등)이 들어오면 경고 후 'imagefx'로 치환.
 */
export function normalizeImageEngine(raw: string | undefined | null): ImageEngine {
  const value = (raw || '').trim().toLowerCase();
  if (!value) return 'nanobanana2';
  // 레거시 별칭 매핑
  //   v3.5.88: nanobanana 3종·gpt-image 2종이 정식 분리됨 → alias를 정식 엔진으로 매핑
  //   🎯 v3.6.0: imagefx/flow 제거 → 레거시 값은 신뢰성 메인 'nanobanana2'로 graceful redirect
  const aliasMap: Record<string, ImageEngine> = {
    'auto': 'nanobanana2',
    'default': 'nanobanana2',
    'nb': 'nanobanana',
    'nano': 'nanobanana',
    // 나노바나나 별칭 — 정식 엔진으로 매핑
    'nanobanana-2': 'nanobanana2',
    'nano-banana-2': 'nanobanana2',
    'nanobanana-3': 'nanobanana3',
    'nano-banana-3': 'nanobanana3',
    'gemini-nano-banana-3': 'nanobanana3',
    'nanobanana-pro': 'nanobananapro',
    'nano-banana-pro': 'nanobananapro',
    // GPT 이미지 별칭
    'gpt-image-1': 'gptimage1',
    'gptimage-1': 'gptimage1',
    'gpt-image-2': 'gptimage2',
    'gptimage-2': 'gptimage2',
    'ducktape': 'gptimage2',
    'duct-tape': 'gptimage2',
    '덕트테이프': 'gptimage2',
    '덕테이프': 'gptimage2',
    // GPT 이미지 2.5 별칭 (v3.8.709) — 무접미사는 OpenAI 기본 추천인 flare 로
    'gpt-image-2.5': 'gptimage25flare',
    'gptimage25': 'gptimage25flare',
    'gpt-image-2.5-flare': 'gptimage25flare',
    'flare': 'gptimage25flare',
    '플레어': 'gptimage25flare',
    'gpt-image-2.5-sunburst': 'gptimage25sunburst',
    'sunburst': 'gptimage25sunburst',
    '선버스트': 'gptimage25sunburst',
    // 기타 alias
    'flux': 'deepinfra',
    'flux-schnell': 'prodia',     // FLUX schnell 기본 라우트 → Prodia
    'flux_schnell': 'prodia',
    'fluxschnell': 'prodia',
    'openai': 'gptimage1',
    'dalle': 'gptimage1',
    // 🎯 v3.6.0 제거 엔진 — 레거시 값 graceful redirect → 신뢰성 메인
    'imagefx': 'flow',
    'flow': 'flow',
    'leonardo': 'leonardo',
    'leonardoai': 'leonardo',
    'leonardo-ai': 'leonardo',
    'pollinations': 'nanobanana2',
    'labs-flow': 'flow',
    'labsflow': 'flow',
    'googleflow': 'flow',
    // v3.6.0: Dropshot 별칭
    'dropshot': 'dropshot-nanobanana-pro',
    'dropshot-nano-banana-pro': 'dropshot-nanobanana-pro',
    'dropshotnanobananapro': 'dropshot-nanobanana-pro',
    // v3.8.761: 젠스파크 별칭
    'genspark': 'genspark-image',
    'genspark-ai-image': 'genspark-image',
    'gensparkimage': 'genspark-image',
    // v3.8.768: Codex 구독 이미지 별칭 (텍스트용 'codex' 에이전트 이름으로 들어와도 같은 엔진)
    'codex': 'codex-image',
    'codeximage': 'codex-image',
    'codex-subscription-image': 'codex-image',
  };
  if (aliasMap[value]) return aliasMap[value];
  if ((SUPPORTED_IMAGE_ENGINES as readonly string[]).includes(value)) {
    return value as ImageEngine;
  }
  console.warn(`[DISPATCH] ⚠️ 미지원 이미지 엔진 '${raw}' → 'nanobanana2'로 폴백 (지원: ${SUPPORTED_IMAGE_ENGINES.join(', ')})`);
  return 'nanobanana2';
}

// ── 환경 변수 캐시 (loadEnvFromFile 중복 호출 방지) ──
let _envCache: Record<string, string> | null = null;
let _envCacheTime = 0;
const ENV_CACHE_TTL = 30000; // 30초

function getCachedEnv(): Record<string, string> {
  const now = Date.now();
  if (!_envCache || now - _envCacheTime > ENV_CACHE_TTL) {
    _envCache = loadEnvFromFile();
    _envCacheTime = now;
  }
  return _envCache;
}

/** 🛡️ T-2 (v3.5.84): 글 단위 env 캐시 강제 reset
 *  큐 모드에서 첫 글 실행 중 env 변경(API 키 추가 등)이 30초 캐시에 막혀
 *  두 번째 글에서도 옛 캐시를 사용하던 문제 차단.
 *  orchestration 시작부에서 호출.
 */
export function resetImageDispatcherEnvCache(): void {
  if (_envCache !== null) {
    console.log('[DISPATCH] 🔄 _envCache 글 단위 reset');
    _envCache = null;
    _envCacheTime = 0;
  }
}

function getGeminiApiKey(env: Record<string, string> = getCachedEnv()): string {
  return (env['geminiKey'] || env['GEMINI_API_KEY'] || env['geminiApiKey'] || '').trim();
}

function firstEnvValue(env: Record<string, string>, keys: string[]): string {
  for (const key of keys) {
    const value = env[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function getProdiaApiKey(env: Record<string, string>): string {
  return firstEnvValue(env, [
    'prodiaApiKey',
    'prodiaKey',
    'prodia_api_key',
    'PRODIA_API_KEY',
  ]);
}

function getDeepInfraApiKey(env: Record<string, string>): string {
  return firstEnvValue(env, [
    'deepInfraApiKey',
    'deepinfraApiKey',
    'deepinfra_api_key',
    'DEEPINFRA_API_KEY',
    'DEEP_INFRA_API_KEY',
  ]);
}

function getLeonardoApiKey(env: Record<string, string>): string {
  return firstEnvValue(env, [
    'leonardoKey',
    'leonardoApiKey',
    'leonardo_api_key',
    'LEONARDO_API_KEY',
  ]);
}

// ── 한국어 → 영어 프롬프트 번역 (Gemini 기반) ──
let _translationCache = new Map<string, string>();

function isKorean(text: string): boolean {
  return /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7AF]/.test(text);
}

/**
 * 한국어 프롬프트를 영어 이미지 프롬프트로 변환
 * - ImageFX/DALL-E/DeepInfra: 영어 프롬프트가 품질 더 높음
 * - NanoBanana Pro: 내부에서 자체 번역하므로 패스
 */
async function toEnglishImagePrompt(koreanPrompt: string, isThumbnail: boolean = false): Promise<string> {
  if (!isKorean(koreanPrompt)) return koreanPrompt;

  const cacheKey = `${koreanPrompt.slice(0, 200)}_${isThumbnail}`;
  if (_translationCache.has(cacheKey)) return _translationCache.get(cacheKey)!;

  try {
    // 🔥 통합 디스패처 사용 — 사용자가 선택한 엔진으로 번역
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { callGeminiWithRetry } = require('./final/gemini-engine');

    const instruction = isThumbnail
      ? `Convert this Korean blog title into a concise English image generation prompt for a thumbnail. Focus on atmosphere and visual composition. Return ONLY the English prompt, nothing else.`
      : `Convert this Korean blog heading into a concise English image generation prompt. Focus on the scene, objects, and atmosphere. The image must have ZERO text. Return ONLY the English prompt, nothing else.`;

    const result = await callGeminiWithRetry(`${instruction}\n\nKorean: ${koreanPrompt}`);
    const translated = (typeof result === 'string' ? result : result?.text || '').trim();

    if (translated && translated.length > 5) {
      const enhanced = enhancePrompt(translated, isThumbnail);
      _translationCache.set(cacheKey, enhanced);
      console.log(`[DISPATCH] 🌐 프롬프트 번역: "${koreanPrompt.slice(0, 30)}..." → "${enhanced.slice(0, 50)}..."`);
      return enhanced;
    }
  } catch (e: any) {
    console.log(`[DISPATCH] ⚠️ 프롬프트 번역 실패: ${e.message}`);
  }

  return buildFallbackPrompt(koreanPrompt, isThumbnail);
}

function enhancePrompt(basePrompt: string, isThumbnail: boolean): string {
  const noTextRule = isThumbnail ? '' :
    ' CRITICAL: Absolutely NO text, letters, words, numbers, logos, or watermarks in the image. Pure visual imagery only.';
  return `Professional photograph, ${basePrompt}, Korean setting, photorealistic, high quality, 4K.${noTextRule}`;
}

function buildFallbackPrompt(koreanPrompt: string, isThumbnail: boolean): string {
  // 한국어→영어 키워드 매핑 (100+ 주요 블로그 키워드)
  const mappings: Record<string, string> = {
    // 가전/IT
    '세탁기': 'washing machine', '냉장고': 'refrigerator', '노트북': 'laptop',
    '스마트폰': 'smartphone', '에어컨': 'air conditioner', '청소기': 'vacuum cleaner',
    '모니터': 'monitor', '키보드': 'keyboard', '마우스': 'mouse', '태블릿': 'tablet',
    '이어폰': 'earbuds', '헤드폰': 'headphones', '카메라': 'camera', '프린터': 'printer',
    '공기청정기': 'air purifier', '건조기': 'dryer', '식기세척기': 'dishwasher',
    '전자레인지': 'microwave', '로봇청소기': 'robot vacuum', '정수기': 'water purifier',
    // 생활
    '여행': 'travel', '음식': 'food', '건강': 'health', '운동': 'exercise',
    '다이어트': 'diet', '요리': 'cooking', '레시피': 'recipe', '인테리어': 'interior design',
    '청소': 'cleaning', '수납': 'storage organization', '이사': 'moving',
    '반려동물': 'pet', '강아지': 'dog', '고양이': 'cat', '식물': 'plant',
    '캠핑': 'camping', '등산': 'hiking', '낚시': 'fishing', '자전거': 'bicycle',
    // 뷰티/패션
    '뷰티': 'beauty', '패션': 'fashion', '화장품': 'cosmetics', '스킨케어': 'skincare',
    '헤어': 'hair', '네일': 'nail art', '향수': 'perfume', '선크림': 'sunscreen',
    '메이크업': 'makeup', '의류': 'clothing', '신발': 'shoes', '가방': 'bag',
    // 금융/비즈니스
    '금융': 'finance', '투자': 'investment', '주식': 'stocks', '부동산': 'real estate',
    '보험': 'insurance', '대출': 'loan', '저축': 'savings', '연금': 'pension',
    '세금': 'tax', '카드': 'credit card', '은행': 'bank', '창업': 'startup',
    // 교육/자기개발
    '공부': 'study', '영어': 'English', '자격증': 'certification', '시험': 'exam',
    '독서': 'reading', '코딩': 'coding', '프로그래밍': 'programming',
    // 자동차
    '자동차': 'car', '전기차': 'electric vehicle', '중고차': 'used car',
    '타이어': 'tire', '세차': 'car wash', '주차': 'parking',
    // 음식/맛집
    '맛집': 'restaurant', '카페': 'cafe', '배달': 'delivery', '디저트': 'dessert',
    '커피': 'coffee', '빵': 'bakery', '라멘': 'ramen', '치킨': 'fried chicken',
    '피자': 'pizza', '삼겹살': 'grilled pork belly', '회': 'sashimi',
    // 기술/트렌드
    '기술': 'technology', '인공지능': 'artificial intelligence', 'AI': 'AI',
    '앱': 'app', '소프트웨어': 'software', '클라우드': 'cloud computing',
    // 일반 수식어
    '추천': 'recommendation', '비교': 'comparison', '후기': 'review',
    '방법': 'method', '효과': 'effect', '가격': 'price', '순위': 'ranking',
    '장단점': 'pros and cons', '선택': 'choosing', '구매': 'buying guide',
    '사용법': 'how to use', '설치': 'installation', '관리': 'maintenance',
    '핵심': 'key points', '정리': 'summary', '완벽': 'complete',
    '최신': 'latest', '트렌드': 'trend', '인기': 'popular', '필수': 'essential',
  };
  let result = koreanPrompt;
  for (const [ko, en] of Object.entries(mappings)) {
    result = result.replace(new RegExp(ko, 'gi'), en);
  }
  // 한국어가 여전히 남아있으면 generic prompt로 전환
  if (/[\uAC00-\uD7AF]/.test(result)) {
    // 매핑되지 않은 한국어가 있으면 주제를 추상적으로 해석
    const cleanedKorean = koreanPrompt.replace(/[^\uAC00-\uD7AF\s]/g, '').trim();
    result = `A professional, clean, modern blog illustration about "${cleanedKorean}", minimalist style, Korean aesthetic`;
  }
  return enhancePrompt(result, isThumbnail);
}

// ═══════════════════════════════════════════════════
// 🎯 H2 소제목 이미지 생성 디스패치
// ═══════════════════════════════════════════════════

/**
 * 사용자 선택 소스로 이미지 생성 (H2 소제목용)
 * 
 * @param imageSource - 사용자가 드롭다운에서 선택한 값 (imagefx, nanobananapro, deepinfra, leonardo, dalle)
 * @param prompt - 이미지 프롬프트 (보통 H2 제목)
 * @param keyword - 블로그 키워드
 * @param onLog - 진행 로그 콜백
 * @returns `{ok, dataUrl, source, error}`
 */
/**
 * 🛡️ v3.5.86: 한국어 위험 키워드 처리 — 의미 보존 변환 + 의미 파괴 키워드는 문장 통째 제거
 *
 *   기존 R-5의 문제: '시신' → '안전', '폭탄' → '안전' 같은 매핑이 의미 파괴 → 이미지 품질 저하
 *
 *   개선:
 *   - SAFE_REPHRASE: 의미 보존 매핑만 — 안전 필터 회피하면서 원 의미 유지
 *   - DROP_KEYWORDS: 의미 보존 변환 불가능한 강한 위험 키워드 — 해당 문장 통째 제거
 */
const SAFE_REPHRASE: Record<string, string> = {
  '탄핵': '정치 변화', '시위': '집회', '폭동': '소요',
  '사기': '소비자 피해', '도박': '레저', '파산': '재무 위기',
  '폭락': '하락', '음주': '음료',
};

const DROP_KEYWORDS = [
  '폭력', '범죄', '사망', '자살', '부상', '혈액', '마약',
  '공격', '살인', '테러', '폭탄', '전쟁', '시신', '총기', '흉기',
  '성인', '누드', '수술',
];

function preSanitizePrompt(prompt: string, onLog?: (msg: string) => void): string {
  let sanitized = prompt;
  let rephrased = 0;
  let dropped = 0;

  // 1단계: 의미 보존 변환
  for (const [risky, safe] of Object.entries(SAFE_REPHRASE)) {
    if (sanitized.includes(risky)) {
      sanitized = sanitized.split(risky).join(safe);
      rephrased++;
    }
  }

  // 2단계: 의미 파괴 키워드 → 해당 문장 제거 (마침표/물음표/느낌표/줄바꿈 단위)
  const dangerousFound = DROP_KEYWORDS.filter(kw => sanitized.includes(kw));
  if (dangerousFound.length > 0) {
    // 문장 단위로 split 후 위험 키워드 포함된 것만 제거
    const sentences = sanitized.split(/(?<=[.!?。\n])/);
    const safeSentences = sentences.filter(s => !DROP_KEYWORDS.some(kw => s.includes(kw)));
    if (safeSentences.length < sentences.length) {
      dropped = sentences.length - safeSentences.length;
      sanitized = safeSentences.join('').trim();
    }
    // 문장 분리 후에도 남은 위험 키워드는 단순 제거 (안전망)
    for (const kw of DROP_KEYWORDS) {
      sanitized = sanitized.split(kw).join('');
    }
  }

  if (rephrased > 0 || dropped > 0) {
    console.log(`[DISPATCH] 🛡️ 프롬프트 사전 안전화 — ${rephrased}개 변환, ${dropped}개 문장 제거`);
    onLog?.(`🛡️ 프롬프트 안전화 (변환 ${rephrased} / 문장 제거 ${dropped})`);
  }

  // 빈 문자열 방지
  return sanitized.trim() || prompt; // 모든 문장이 제거되면 원본 반환 (이미지 엔진이 안전필터로 막아냄)
}

// v3.5.89: GPT 이미지(gpt-image-1/2) 사용자 선택 quality 전달용
//   - low/medium/high — OpenAI 공식 가격은 quality 별로 다름
//   - dispatcher signature 호환성 유지를 위해 새 옵션 객체로 받음
export interface DispatchExtraOptions {
  /** Explicit editor requests must not spend on another engine or a placeholder after failure. */
  allowFallback?: boolean;
  gptImageQuality?: 'low' | 'medium' | 'high';
  leonardoModel?: string;
  allowFreeTrialPublishing?: boolean;
  /**
   * v3.6.0: dropshot 엔진의 i2i 모드 — reference 이미지 URL 배열.
   * 다른 엔진(nanobanana 등)은 무시한다. 쇼핑 모드의 productImages 자동 연결 등에 사용.
   */
  referenceImageList?: string[];
  /**
   * v3.8.336: 사용자가 "썸네일에 텍스트 미포함"을 선택한 경우.
   * 썸네일 구도(hero 16:9)는 유지하되 제목 오버레이 지시를 텍스트 금지로 바꾼다.
   * 소제목(H2) 이미지는 원래부터 텍스트 금지라 이 값과 무관하다.
   */
  thumbnailNoText?: boolean;
  /**
   * v3.8.498: 카드뉴스 "카드 전체 AI" 모드.
   * 원래 이미지 안 글자는 썸네일에서만 허용한다(promptModeAllowsImageText).
   * 카드뉴스는 썸네일이 아니지만 글자를 그려야 하므로 예외를 명시적으로 연다.
   * 글자 렌더링이 되는 엔진에서만 효과가 있다.
   */
  allowImageText?: boolean;
  /**
   * v3.8.503: 결과물 방향. 기본은 landscape(썸네일 경로의 기존 동작 그대로).
   * 카드뉴스가 생겼는데 호출이 1536x1024(가로) 고정이라, 세로 4:5 카드 틀에
   * cover 로 들어가며 좌우가 3분의 2 잘려나갔다 — 글자 카드에서 치명상이다.
   */
  imageAspect?: 'portrait' | 'square' | 'landscape';
  /**
   * v3.8.770: opt-in heading (non-thumbnail) image text. Off by default, so heading images stay text-free.
   * Only engines that can render Korean text (engineAllowsImageText) honor it; every other engine ignores it.
   */
  sectionImageText?: boolean;
  /** v3.8.770: clean heading to draw when sectionImageText is on (the dispatch prompt may carry a variation hint). */
  sectionImageTitle?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

// 🎯 v3.6.0: 신뢰성 우선 폴백 순서 (단일 진실 소스)
//   목표 "거의 실패 없는 이미지 생성" — API 기반 안정 엔진을 앞에, 브라우저 기반(reCAPTCHA 취약) 엔진을 뒤에.
//   nanobananapro(고비용) / gptimage2(신분증 인증 필수) / crawled / text / svg 는 자동 폴백에서 제외
//   (비용 폭증·확정 실패 방지). 사용자가 직접 1순위로 고른 경우에만 시도된다.
const RELIABILITY_FALLBACK_ORDER: ImageEngine[] = [
  'nanobanana2',  // Pro 품질·Flash 가격 — 현재 메인
  'nanobanana',   // 저비용 원조
  'prodia',       // 초저가·2~4초
  'deepinfra',    // FLUX-2
  'gptimage1',    // OpenAI (대개 인증 완료된 키)
];

const TEXT_CAPABLE_IMAGE_ENGINES = new Set<string>([
  'nanobanana',
  'nanobanana2',
  'nanobanana3',
  'nanobananapro',
  'dropshot',
  'dropshot-nanobanana-pro',
  'muse-code-image',
  'muse-image',
  'genspark-image',
  // Codex 의 image_gen 은 한글 문구를 엔진이 직접 그린다(네이버 앱 실측 2026-11)
  'codex-image',
  'gptimage2',
  'gptimage25flare',
  'gptimage25sunburst',
]);

export function engineAllowsImageText(engine: string): boolean {
  return TEXT_CAPABLE_IMAGE_ENGINES.has(engine);
}

function promptModeAllowsImageText(engine: string, isThumbnail: boolean): boolean {
  return isThumbnail && engineAllowsImageText(engine);
}

function enforceNoTextPrompt(prompt: string): string {
  const noTextRule = 'CRITICAL: Generate pure visual imagery only. Absolutely NO Korean text, NO English text, NO letters, NO words, NO numbers, NO signs, NO labels, NO typography, NO logos, and NO watermarks.';
  const lower = String(prompt || '').toLowerCase();
  if (lower.includes('no korean text') || lower.includes('absolutely no text')) {
    return prompt;
  }
  return `${prompt}\n\n${noTextRule}`;
}

/** 엔진이 호출 가능한 API 키를 갖췄는지. (v3.6.0: 전 엔진 API 기반 — 키 필수) */
function engineKeyAvailable(engine: string, env: Record<string, string>): boolean {
  switch (engine) {
    case 'nanobanana':
    case 'nanobanana2':
    case 'nanobanana3':
    case 'nanobananapro':
      return getGeminiApiKey(env).length >= 10;
    case 'prodia':
      return getProdiaApiKey(env).length >= 10;
    case 'deepinfra':
      return getDeepInfraApiKey(env).length >= 10;
    case 'leonardo':
      return getLeonardoApiKey(env).length >= 10;
    case 'gptimage1':
    case 'gptimage2':
    case 'gptimage25flare':
    case 'gptimage25sunburst':
      return (env['openaiKey'] || env['OPENAI_API_KEY'] || '').trim().length >= 10;
    // v3.6.0: Dropshot (UI 자동화 — API 키 불필요, 계정 로그인 기반)
    case 'dropshot-nanobanana-pro':
    case 'dropshot':
    case 'genspark-image':
    case 'codex-image':
    case 'flow':
      return true;
    case 'muse-code-image':
      return true;
    case 'muse-image':
      return !!(env['MODEL_API_KEY'] || env['museApiKey'] || env['META_API_KEY'] || process.env['MODEL_API_KEY'] || process.env['META_API_KEY']);
    default:
      return false;
  }
}

/** 선택 엔진을 제외하고, 키가 준비된 엔진만 신뢰성 순으로 폴백 체인 구성. */
function isMuseImage(engine: string) {
  return engine === 'muse-image' || engine === 'muse-code-image';
}

function buildFallbackChain(chosen: string, env: Record<string, string>): string[] {
  // v3.7.10 — dropshot 계열(리더스 나노바나나 프로 무제한)은 "비용 0" 의도로 선택된 엔진.
  //   사용자의 Gemini/OpenAI/Prodia/DeepInfra quota를 자동 소진하면 의도 위반이라
  //   유료 API 엔진으로 자동 폴백을 전부 차단한다. 실패 시엔 placeholder PNG로 직행.
  if (chosen === 'dropshot' || chosen === 'dropshot-nanobanana-pro') return [];
  // v3.8.761 — 젠스파크도 본인 계정 엔진(무료 모델)이다. 같은 이유로 유료 API 자동 폴백을 막는다
  if (chosen === 'genspark-image' || isMuseImage(chosen)) return [];
  // v3.8.768 — Codex 구독 이미지도 본인 구독 엔진이다. 실패해도 유료 API 로 자동으로 넘어가지 않는다(자동 폴백 금지).
  if (chosen === 'codex-image') return [];
  return RELIABILITY_FALLBACK_ORDER
    .filter(e => e !== chosen)
    .filter(e => engineKeyAvailable(e, env));
}

/**
 * 'auto'/'default'/빈값(암묵적 선택) 시 1순위 엔진을 **키 인식**으로 결정한다.
 *   - API 키가 설정된 신뢰성 엔진(nanobanana2→…→gptimage1)을 우선 → 성공률 ↑ (목표: 거의 실패 없음)
 *   - 키가 하나도 없으면 'nanobanana2' 반환 → 호출 시 "Gemini 키 없음" 에러로 안내 후 로컬 placeholder 보장.
 */
function resolveAutoEngine(env: Record<string, string>): ImageEngine {
  const API_PREFERENCE: ImageEngine[] = ['nanobanana2', 'nanobanana', 'prodia', 'deepinfra', 'gptimage1'];
  for (const e of API_PREFERENCE) {
    if (engineKeyAvailable(e, env)) return e;
  }
  return 'nanobanana2'; // 키 없음 → 가장 보편적인 Gemini 키 안내 후 placeholder 폴백
}

/**
 * 참고 이미지(i2i)를 실제로 쓸 수 있는 엔진인가. (v3.8.409)
 *
 * 실측·문서 확인(2026-08-02):
 *   나노바나나 1·2·Pro  Gemini generateContent — parts 에 inlineData 동봉 → 가능
 *   GPT 이미지 1·2      images/edits 로 가능 (generations 는 불가)
 *   Prodia              ...img2img.v1 작업 타입 + multipart → 가능
 *   DeepInfra           FLUX.1-Kontext-dev + multipart → 가능
 *   Dropshot            가능 (UI 자동화)
 *   ImageFX / Flow      **불가** — 브라우저 조작이라 이미지를 넣을 수 없다
 *   Leonardo            2단계 업로드가 필요해 아직 미구현
 */
export function engineSupportsI2i(engine: string): boolean {
  if (isMuseImage(engine)) return true;
  return /^(nanobanana|nanobanana2|nanobananapro|gptimage1|gptimage2|prodia|deepinfra|dropshot)/i
    .test(String(engine || '').trim());
}

/**
 * 쇼핑모드 상품 기반 생성에서 쓸 엔진을 고른다. (v3.8.409)
 *
 * 사용자 요구: "쇼핑모드는 가능한 모델로 생성되게끔 조치를 취해놓으면 되지 않니?"
 *
 * 고른 엔진이 i2i 를 못 하면(ImageFX·Flow 등) 상품 사진이 통째로 무시되고,
 * 생성이 실패하면 1장뿐인 상품 사진이 소제목마다 반복돼 글이 고장 난 것처럼 보인다.
 * 그래서 **i2i 가 되면서 키도 있는 엔진**으로 바꿔준다.
 *
 * 사용자가 고른 엔진이 이미 가능하면 그대로 둔다 — 멋대로 바꾸지 않는다.
 */
export function pickI2iEngine(preferred: string, env: Record<string, string>): { engine: string; switched: boolean; reason: string } {
  const want = String(preferred || '').trim();
  // v3.8.768: Codex 구독 이미지는 상품 사진을 참고하지 못하지만, 그렇다고 유료 API 엔진으로 몰래 바꾸지 않는다.
  //   사용자가 고른 엔진 그대로 두고 글 내용만으로 그린다(호출부가 로그로 알린다).
  if (want === 'codex-image' || isMuseImage(want)) return { engine: want, switched: false, reason: '' };
  if (engineSupportsI2i(want) && engineKeyAvailable(want, env)) {
    return { engine: want, switched: false, reason: '' };
  }

  /**
   * v3.8.411 — 바꿔야 할 때 **오늘 실제로 성공한 엔진**을 먼저 고른다.
   *
   * 사용자 지적(2026-08-02): "무조건 나노바나나2로 돌리지 말고"
   *   실측 로그 그대로 — nanobanana2 2/19(11%) · gptimage2 16/16(100%).
   *   nanobanana2 는 키가 있어도 BILLING_REQUIRED 로 8장 연속 실패했다.
   *   즉 "키가 있다"와 "쓸 수 있다"는 다르다. 키만 보고 고르면 같은 실패를 반복한다.
   *
   * 기록이 없는 엔진은 중립(50)으로 둔다 — 안 써봤다고 불리하게 볼 이유가 없다.
   */
  const CANDIDATES = ['nanobanana2', 'nanobanana', 'gptimage2', 'gptimage1', 'prodia', 'deepinfra'];
  const usable = CANDIDATES.filter((c) => engineKeyAvailable(c, env));
  if (usable.length) {
    let ordered = usable;
    try {
      const { getSuccessRate } = require('./engine-stats');
      const score = (e: string): number => {
        const r = getSuccessRate(e);
        return typeof r === 'number' ? r : 50;   // 기록 없음 = 중립
      };
      // 성공률 내림차순. 같으면 원래 순서를 지킨다(안정 정렬).
      ordered = usable
        .map((e, i) => ({ e, i, s: score(e) }))
        .sort((a, b) => (b.s - a.s) || (a.i - b.i))
        .map((x) => x.e);
    } catch { /* 통계를 못 읽으면 기존 순서 그대로 — 선택은 계속된다 */ }

    const reason = !engineSupportsI2i(want)
      ? `${want || '선택 없음'} 는 상품 사진을 참고할 수 없습니다`
      : `${want} 의 API 키가 없습니다`;
    return { engine: ordered[0]!, switched: true, reason };
  }
  return { engine: want || 'nanobanana2', switched: false, reason: '' };   // 쓸 키가 하나도 없다
}

/**
 * 한 엔진을 에러 분류 기반으로 (최대 maxAttempts회) 시도한다. 절대 throw 하지 않음.
 *   - 우회 불가(billing/region/verification/permission_denied) → 재시도 무의미 → 즉시 반환
 *   - 우회 가능(transient) → cooldown(상한 maxCooldownMs) 후 재시도
 * 폴백을 빠르게 시작하기 위해 cooldown을 상한으로 캡한다 (strict 모드는 별도 경로에서 풀 cooldown 사용).
 */
async function attemptEngineWithRetry(
  engine: string,
  prompt: string,
  keyword: string,
  env: Record<string, string>,
  onLog: ((msg: string) => void) | undefined,
  isThumbnail: boolean,
  contentMode: string | undefined,
  extra: DispatchExtraOptions | undefined,
  opts: { maxAttempts: number; maxCooldownMs: number },
): Promise<ImageResult> {
  let classifyImageError: (msg: string) => any = () => ({ bypassable: true, cooldownMs: 0 });
  try {
    ({ classifyImageError } = require('./image-error-classifier'));
  } catch { /* 분류기 없으면 모두 우회 가능으로 간주 */ }

  let last: ImageResult = { ok: false, dataUrl: '', source: '', error: '사유 미상' };
  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    const result = await tryEngine(engine, prompt, keyword, env, onLog, isThumbnail, contentMode, extra);
    if (result.ok) return result;
    last = result;
    if (engine === 'dropshot-nanobanana-pro' && /유료 크레딧 모드|로그인이 만료|크레딧 비용/.test(result.error || '')) break;

    const c = classifyImageError(result.error || '');
    if (!c.bypassable) break; // 우회 불가 → 재시도 무의미, 폴백으로
    if (attempt < opts.maxAttempts) {
      const wait = Math.min(c.cooldownMs || 0, opts.maxCooldownMs);
      if (wait > 0) {
        onLog?.(`⏳ ${Math.ceil(wait / 1000)}초 후 '${engine}' 재시도 (${attempt + 1}/${opts.maxAttempts})`);
        await sleep(wait);
      }
    }
  }
  return last;
}

export async function dispatchH2ImageGeneration(
  imageSource: string,
  prompt: string,
  keyword: string,
  onLog?: (msg: string) => void,
  contentMode?: string,
  extra?: DispatchExtraOptions,
): Promise<ImageResult> {
  // 🔍 raw 값에서 사용자 명시 선택 여부 판단 (정규화 전에 검사 — 'auto'/'default'/빈값은 imagefx로 normalize되기 때문)
  const rawLower = (imageSource || '').trim().toLowerCase();
  const userPickedExplicitly = !!rawLower
    && rawLower !== 'auto'
    && rawLower !== 'default';

  // 🧹 입력 정규화 — 'auto'/'default'/미지원 값은 즉시 감지
  const normalizedSource = normalizeImageEngine(imageSource);
  if (normalizedSource !== imageSource) {
    console.log(`[DISPATCH] 🔧 엔진명 정규화: '${imageSource}' → '${normalizedSource}'`);
    onLog?.(`🔧 엔진명 정규화: '${imageSource}' → '${normalizedSource}'`);
  }
  imageSource = normalizedSource;

  // 🚫 '없음' 선택 → 즉시 빈 결과 (폴백 체인 실행 방지)
  if (imageSource === 'none' || imageSource === 'skip') {
    return { ok: false, dataUrl: '', source: '', error: '이미지 생성 스킵 (사용자 선택)' };
  }

  // 라이선스 게이트: 무료체험은 글 발행 컨텍스트에서만 허용하고 독립 생성은 차단한다.
  //   error 코드 'PAYMENT_REQUIRED:<reason>'으로 표준화 → orchestration·UI가 동일 처리.
  {
    const { checkImageGenAccess } = await import('../utils/license-tier-manager');
    const access = checkImageGenAccess({
      allowFreeTrialPublishing: extra?.allowFreeTrialPublishing === true,
    });
    if (!access.allowed) {
      const code = `PAYMENT_REQUIRED:${access.reason || 'none'}`;
      console.log(`[DISPATCH] 🛡️ 라이선스 게이트 차단 (${access.reason}) — ${access.message.split('\n')[0]}`);
      onLog?.(`🛡️ ${access.message.split('\n')[0]}`);
      return { ok: false, dataUrl: '', source: '', error: code };
    }
  }

  // 🛡️ R-5 (v3.5.85): 모든 엔진 호출 전 프롬프트 사전 안전화
  prompt = preSanitizePrompt(prompt, onLog);

  const env = getCachedEnv();

  // 🎯 v3.6.0: 암묵적 선택(auto/default/빈값)은 키 인식으로 신뢰성 API를 1순위로 (성공률 ↑)
  if (!userPickedExplicitly) {
    const auto = resolveAutoEngine(env);
    if (auto !== imageSource) {
      console.log(`[DISPATCH] 🎯 auto → 신뢰성 우선 1순위 '${auto}' 선택 (키 인식)`);
      onLog?.(`🎯 자동 모드: 신뢰성 우선 '${auto}' 엔진으로 생성`);
      imageSource = auto;
    }
  }

  if (isMuseImage(imageSource) || extra?.allowFallback === false) {
    return tryEngine(imageSource, prompt, keyword, env, onLog, false, contentMode, extra);
  }

  // 🎯 v3.6.0: 기본값 = 보장형 폴백 (near-100% 이미지 성공 목표)
  //   v3.5.87에서 "사용자 명시 선택 = 자동 strict(폴백 차단)"로 바꿨으나, 이는 가장 취약한
  //   엔진(flow/imagefx)을 고른 사용자가 가장 크게(글 발행 전체) 실패하는 역설을 낳았다.
  //   → 명시 선택도 기본은 폴백 허용. 진짜 "엔진 고정·실패 시 차단"을 원하면 env var로 opt-in.
  const envStrict = String(process.env['STRICT_H2_IMAGE_ENGINE'] || '').toLowerCase() === 'true';
  const strictMode = envStrict;
  void userPickedExplicitly; // (로깅/향후 확장용으로 보존)

  // 🛡️ S-2 + S-4 (v3.5.84): Strict 모드 + 에러 분류기 통합
  //   사용자 요구: "선택한 엔진이 반드시 성공" / "폴백 차단" / "에러 분류 후 우회 가능한 것만 우회"
  //   동작:
  //     1. tryEngine 실패 → classifyImageError로 분류
  //     2. unrecoverable (Pro 미가입/billing/region) → 즉시 throw (사용자 알림)
  //     3. bypassable (401/503/safety/network) → cooldown 후 재시도 (최대 3회)
  //     4. 3회 모두 실패 → throw (발행 차단)
  if (strictMode) {
    const { classifyImageError, categoryLabel } = require('./image-error-classifier');
    console.log(`[DISPATCH] 🛡️ Strict 모드 ON — '${imageSource}' 엔진 고정 (폴백 차단)`);
    onLog?.(`🛡️ 엔진 고정 모드 ON — '${imageSource}'만 시도합니다 (폴백 차단)`);

    /**
     * 🌩️ v3.8.466 — **일시적 서버 오류는 더 끈질기게 같은 엔진으로 다시 한다.**
     *
     * 사용자 지적: "다른 엔진이 아니라 … 이 오류가 안 생기게 하라는거야",
     *   "안 나다가 10번 중 1번 꼴로 난다".
     *
     * OpenAI 의 520 은 그쪽 엣지가 내는 값이라 우리가 없앨 수 없다. 대신
     * **사용자가 그걸 볼 일이 없게** 만든다. 실패가 10회 중 1회라면
     *   3회 재시도 → 0.1% · 5회 재시도 → 0.001%
     * 로 떨어진다. 실패한 요청은 과금되지 않으므로 비용도 늘지 않는다.
     * 엔진을 바꾸지 않고 고른 엔진으로 끝까지 간다 — 사용자가 원한 게 그것이다.
     */
    const TRANSIENT_CATEGORIES = new Set(['server_overload', 'server_internal', 'server_timeout', 'network_error']);
    let maxRetries = 3;
    let lastClassification: any = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      const result = await tryEngine(imageSource, prompt, keyword, env, onLog, false, contentMode, extra);
      if (result.ok) {
        if (attempt > 1) onLog?.(`✅ '${imageSource}' ${attempt}회차 시도 성공`);
        return result;
      }

      const classification = classifyImageError(result.error || '');
      lastClassification = classification;
      const label = categoryLabel(classification.category);

      console.log(`[DISPATCH] ❌ ${imageSource} 시도 ${attempt}/${maxRetries} — ${label}: ${(result.error || '').substring(0, 200)}`);
      onLog?.(`❌ '${imageSource}' 시도 ${attempt}/${maxRetries}: ${label} — ${classification.userMessage}`);

      // 우회 불가 에러 — 즉시 throw
      if (!classification.bypassable) {
        console.error(`[DISPATCH] 🛑 우회 불가 에러 — 즉시 발행 차단`);
        onLog?.(`🛑 ${label} — 자동 우회 불가, 발행 차단합니다`);
        throw new Error(`STRICT_ENGINE_FAILED:${classification.category}:${classification.userMessage}`);
      }

      // 일시 장애면 시도 횟수를 늘린다 (엔진을 바꾸지 않고 버틴다)
      if (TRANSIENT_CATEGORIES.has(classification.category)) maxRetries = 5;

      // 우회 가능 에러 — recommendedAction 따라 처리
      if (attempt < maxRetries) {
        if (classification.cooldownMs > 0) {
          const waitSec = Math.ceil(classification.cooldownMs / 1000);
          onLog?.(`⏳ ${waitSec}초 대기 후 재시도 (${attempt + 1}/${maxRetries})`);
          await new Promise(r => setTimeout(r, classification.cooldownMs));
        }
      }
    }

    // v3.8.358: STRICT 3회 실패 후에도 폴백 체인 시도 (사용자 시간·비용 낭비 방지)
    //   과거: OpenAI 520 등 일시 장애 시 30분 넘게 낭비하고 발행 전면 실패
    //   현재: 최후 수단으로 다른 엔진 시도 → 발행은 진행하되 로그로 사용자에게 명확히 알림
    const finalCategory = lastClassification?.category || 'unknown';
    const finalMsg = lastClassification?.userMessage || '알 수 없는 에러';
    console.error(`[DISPATCH] ❌ Strict ${maxRetries}회 실패 (${finalCategory}) → 최후 폴백 체인 시도`);
    onLog?.(`⚠️ '${imageSource}' ${maxRetries}회 실패 → 다른 엔진으로 자동 폴백 시도 (사용자 시간 낭비 방지)`);
    const strictFallbackOrder = buildFallbackChain(imageSource, env);
    for (const engine of strictFallbackOrder) {
      const result = await tryEngine(engine, prompt, keyword, env, onLog, false, contentMode, extra);
      if (result.ok) {
        console.log(`[DISPATCH] ✅ Strict 최후 폴백 성공: ${imageSource} → ${engine}`);
        onLog?.(`🔄 Strict 모드 최후 폴백 성공: ${imageSource} → ${engine} 엔진으로 이미지 생성됨`);
        return { ...result, source: `${result.source} (${imageSource} strict 실패 → 최후 폴백)` };
      }
    }
    console.error(`[DISPATCH] ❌ Strict + 최후 폴백 모두 실패: ${imageSource} (${finalCategory})`);
    onLog?.(`❌ '${imageSource}' + 폴백 모두 실패 — 발행 차단`);
    throw new Error(`STRICT_ENGINE_FAILED:${finalCategory}:${finalMsg}`);
  }

  // ── 기본: 보장형 폴백 모드 ──
  // 1순위: 사용자 선택 엔진 — 우회 가능 에러는 짧게 재시도 후 폴백 (폴백을 빠르게 시작)
  // v3.7.10: dropshot 계열은 "비용 0" 엔진 — 다른 API 폴백 차단 대신 본인 엔진을 더 끈질기게 재시도.
  //   2회 → 3회 + cooldown 15s → 30s (reCAPTCHA·잠깐의 사이트 흔들림에 회복 시간 확보).
  const isDropshotPrimary = imageSource === 'dropshot-nanobanana-pro';
  const primaryResult = await attemptEngineWithRetry(
    imageSource, prompt, keyword, env, onLog, false, contentMode, extra,
    isDropshotPrimary
      ? { maxAttempts: 3, maxCooldownMs: 30000 }
      : (imageSource === 'codex-image' || isMuseImage(imageSource))
        ? { maxAttempts: 1, maxCooldownMs: 0 } // 구독 한도를 쓰는 엔진 — 같은 요청을 몰래 다시 보내지 않는다
        : { maxAttempts: 2, maxCooldownMs: 15000 },
  );
  if (primaryResult.ok) return primaryResult;
  if (isMuseImage(imageSource)) return primaryResult;
  if (imageSource === 'codex-image') return subscriptionEngineFailure(primaryResult, false, onLog);

  /**
   * 💸 v3.8.458 — 수집형 소스(crawled 등)는 **유료 폴백으로 넘어가지 않는다.**
   * "수집 사진 그대로"를 고른 것은 비용 0 의도다. 사진이 없다고 유료 엔진을
   * 돌리면 사용자 선택을 뒤집고 과금한다(실측: crawled 실패 → nanobanana→prodia→
   * gptimage1 체인 진입). 그 자리는 비우는 게 맞다.
   */
  if (String(primaryResult.error || '').startsWith('NON_GENERATIVE_SOURCE')) {
    onLog?.('⬜ 수집 사진이 없어 이 이미지는 비워 둡니다 (수집 모드 — 유료 폴백 안 함)');
    return primaryResult;
  }

  console.log(`[DISPATCH] ⚠️ 1순위 ${imageSource} 실패 (${primaryResult.error || '사유 미상'}) → 신뢰성 우선 폴백 체인 시작`);
  onLog?.(`⚠️ 선택 엔진(${imageSource}) 실패: ${primaryResult.error || '사유 미상'} → 신뢰성 우선 폴백 시도`);

  // 2순위: 신뢰성 우선 폴백 체인 (키 준비된 API 엔진 먼저, 브라우저 엔진 마지막)
  const fallbackOrder = buildFallbackChain(imageSource, env);
  if (fallbackOrder.length === 0) {
    onLog?.(`❌ 폴백 가능한 엔진이 없습니다 (API 키 미설정)`);
  }

  for (const engine of fallbackOrder) {
    /**
     * 🛑 v3.8.458 — 중지 요청이 폴백 체인에서 무시되던 문제.
     * 실측: 6:22:30 "중지 요청" 로그 후에도 nanobanana→prodia→gptimage1 이
     * 8초 대기까지 끼워가며 계속 돌았다. 엔진 하나 넘어갈 때마다 확인한다.
     */
    try {
      if (require('./cancel-token').isCanceled()) {
        onLog?.('🛑 중지 요청 — 폴백 체인을 멈춥니다');
        return { ok: false, dataUrl: '', source: '', error: 'CANCELED_BY_USER' };
      }
    } catch { /* cancel 모듈이 없어도 폴백은 계속 */ }
    const result = await tryEngine(engine, prompt, keyword, env, onLog, false, contentMode, extra);
    if (result.ok) {
      console.log(`[DISPATCH] ✅ 폴백 성공: ${imageSource} → ${engine}`);
      onLog?.(`🔄 폴백 성공: ${imageSource} → ${engine} 엔진으로 이미지 생성됨`);
      return { ...result, source: `${result.source} (${imageSource} 실패 → 폴백)` };
    }
  }

  // v3.8.761: 모든 원격 엔진 실패 → 이미지 없이 진행(대체 그림·Pollinations 없음). 호출자가 그 칸을 비운다
  return noImageResult(imageSource, false, onLog);
}

// ═══════════════════════════════════════════════════
// 🎯 썸네일 이미지 생성 디스패치
// ═══════════════════════════════════════════════════

/**
 * 사용자 선택 소스로 썸네일 생성
 * 
 * @param thumbnailSource - 사용자가 선택한 값 (imagefx, nanobananapro, text 등)
 * @param title - 블로그 제목 (H1)
 * @param keyword - 블로그 키워드
 * @param onLog - 진행 로그 콜백
 * @returns `{ok, dataUrl, source, error}`
 */
export async function dispatchThumbnailGeneration(
  thumbnailSourceRaw: string,
  title: string,
  keyword: string,
  onLog?: (msg: string) => void,
  extra?: DispatchExtraOptions,
): Promise<ImageResult> {
  // 🔍 사용자가 특정 엔진을 명시 선택했는지(=폴백으로 다른 AI 엔진에 자동으로 넘어가면 안 됨)
  //    'auto'/'default'/빈값 → 암묵적 선택, 폴백 체인 허용
  //    그 외 값 → 명시 선택, 실패 시 SVG로만 대체(다른 AI 엔진 금지)
  const rawLower = (thumbnailSourceRaw || '').trim().toLowerCase();
  const userPickedExplicitly = !!rawLower && rawLower !== 'auto' && rawLower !== 'default';

  // 🧹 입력 정규화 — 'auto'/'default'/미지원 값은 즉시 감지
  const normalizedSource = normalizeImageEngine(thumbnailSourceRaw);
  if (normalizedSource !== rawLower) {
    console.log(`[DISPATCH-THUMB] 🔧 엔진명 정규화: '${thumbnailSourceRaw}' → '${normalizedSource}'`);
    onLog?.(`🔧 썸네일 엔진명 정규화: '${thumbnailSourceRaw}' → '${normalizedSource}'`);
  }
  let thumbnailSource: ImageEngine = normalizedSource;

  // 🚫 '없음' 선택 → 즉시 빈 결과
  if (thumbnailSource === 'none' || thumbnailSource === 'skip') {
    return { ok: false, dataUrl: '', source: '', error: '썸네일 생성 스킵 (사용자 선택)' };
  }

  // 🛡️ v3.7.11 — 라이선스 게이트 (썸네일도 동일하게 무료체험/none/expired 차단)
  {
    const { checkImageGenAccess } = await import('../utils/license-tier-manager');
    const access = checkImageGenAccess({
      allowFreeTrialPublishing: extra?.allowFreeTrialPublishing === true,
    });
    if (!access.allowed) {
      const code = `PAYMENT_REQUIRED:${access.reason || 'none'}`;
      console.log(`[DISPATCH-THUMB] 🛡️ 라이선스 게이트 차단 (${access.reason}) — ${access.message.split('\n')[0]}`);
      onLog?.(`🛡️ ${access.message.split('\n')[0]}`);
      return { ok: false, dataUrl: '', source: '', error: code };
    }
  }

  // 🛡️ R-5 (v3.5.85): 썸네일 prompt(=title)도 사전 안전화
  title = preSanitizePrompt(title, onLog);

  const env = getCachedEnv();

  // 🎯 v3.6.0: 암묵적 선택(auto)은 키 인식으로 신뢰성 API를 1순위로
  if (!userPickedExplicitly) {
    const auto = resolveAutoEngine(env);
    if (auto !== thumbnailSource) {
      console.log(`[DISPATCH-THUMB] 🎯 auto → 신뢰성 우선 1순위 '${auto}' 선택 (키 인식)`);
      onLog?.(`🎯 자동 모드: 신뢰성 우선 '${auto}' 썸네일 엔진으로 생성`);
      thumbnailSource = auto;
    }
  }

  if (extra?.allowFallback === false) {
    if (thumbnailSource === 'text' || thumbnailSource === 'svg') {
      return { ok: false, dataUrl: '', source: '', error: 'text/svg 생성은 지원하지 않습니다. 사용할 이미지 엔진을 선택해 주세요.' };
    }
    return tryEngine(thumbnailSource, title, keyword, env, onLog, true, undefined, extra);
  }

  // text/svg 모드 → 더 이상 지원하지 않음 (SVG 텍스트 썸네일 폐지)
  if (thumbnailSource === 'text' || thumbnailSource === 'svg') {
    onLog?.(`ℹ️ 'text/svg' 모드는 폐지되었습니다 — Flow로 자동 전환합니다.`);
    const fallback = await tryEngine('flow', title, keyword, env, onLog, true, undefined, extra);
    if (fallback.ok) return fallback;
    return { ok: false, dataUrl: '', source: '', error: 'SVG 텍스트 썸네일은 폐지되었고 Flow 폴백도 실패했습니다.' };
  }

  // 🎯 v3.6.0: 기본값 = 보장형 폴백. 진짜 엔진 고정을 원하면 STRICT_THUMBNAIL_ENGINE=true 로 opt-in.
  const envStrictThumb = String(process.env['STRICT_THUMBNAIL_ENGINE'] || '').toLowerCase() === 'true';

  // AI 이미지 엔진 1순위 — 우회 가능 에러는 짧게 재시도 후 폴백
  // v3.7.10: dropshot은 "비용 0" 엔진 — 다른 API 폴백 대신 본인을 더 끈질기게 (3회·cooldown 30s).
  const isDropshotPrimary = thumbnailSource === 'dropshot-nanobanana-pro';
  const primaryResult = await attemptEngineWithRetry(
    thumbnailSource, title, keyword, env, onLog, true, undefined, extra,
    isDropshotPrimary
      ? { maxAttempts: 3, maxCooldownMs: 30000 }
      : (thumbnailSource === 'codex-image' || isMuseImage(thumbnailSource))
        ? { maxAttempts: 1, maxCooldownMs: 0 } // 구독 한도를 쓰는 엔진 — 같은 요청을 몰래 다시 보내지 않는다
        : { maxAttempts: 2, maxCooldownMs: 15000 },
  );
  if (primaryResult.ok) return primaryResult;
  if (isMuseImage(thumbnailSource)) return primaryResult;
  if (thumbnailSource === 'codex-image') return subscriptionEngineFailure(primaryResult, true, onLog);

  console.error(`[DISPATCH-THUMB] ❌ 1순위 ${thumbnailSource} 실패: ${primaryResult.error || '사유 미상'}`);
  onLog?.(`❌ ${thumbnailSource} 썸네일 실패: ${primaryResult.error || '사유 미상'}`);

  // 🛡️ 엄격 모드(opt-in): 명시 선택 + STRICT_THUMBNAIL_ENGINE=true → 폴백 차단
  if (envStrictThumb && userPickedExplicitly) {
    onLog?.(`🛡️ 엄격 모드(STRICT_THUMBNAIL_ENGINE): '${thumbnailSource}' 실패 — 폴백하지 않고 종료`);
    return {
      ok: false,
      dataUrl: '',
      source: '',
      error: `${thumbnailSource} 실패: ${primaryResult.error || '사유 미상'} (엄격 모드 — 폴백 차단)`,
    };
  }

  // 💸 v3.8.458 — 수집형 소스는 유료 폴백 금지 (위 H2 체인과 같은 이유)
  if (String(primaryResult.error || '').startsWith('NON_GENERATIVE_SOURCE')) {
    onLog?.('⬜ 수집 사진이 없어 썸네일을 비워 둡니다 (수집 모드 — 유료 폴백 안 함)');
    return primaryResult;
  }

  onLog?.(`🔄 신뢰성 우선 폴백 체인 시작`);

  // 신뢰성 우선 폴백 체인 (키 준비된 API 엔진 먼저, 브라우저 엔진 마지막)
  const fallbackOrder = buildFallbackChain(thumbnailSource, env);

  for (const engine of fallbackOrder) {
    // 🛑 v3.8.458 — 썸네일 폴백도 엔진마다 중지 여부를 본다 (실측: 중지 후에도 체인 계속)
    try {
      if (require('./cancel-token').isCanceled()) {
        onLog?.('🛑 중지 요청 — 썸네일 폴백 체인을 멈춥니다');
        return { ok: false, dataUrl: '', source: '', error: 'CANCELED_BY_USER' };
      }
    } catch { /* cancel 모듈이 없어도 폴백은 계속 */ }
    const result = await tryEngine(engine, title, keyword, env, onLog, true, undefined, extra);
    if (result.ok) {
      const sourceLabel = `${result.source} (요청한 ${thumbnailSource} 실패 → 폴백)`;
      console.log(`[DISPATCH-THUMB] ✅ 폴백 성공: ${engine} (원래 요청: ${rawLower || 'auto'})`);
      onLog?.(`🔄 폴백 성공: ${engine} (${rawLower || 'auto'} → ${engine})`);
      return { ...result, source: sourceLabel };
    }
  }

  // v3.8.761: 모든 AI 엔진 실패 → 썸네일 없이 진행(대체 그림·Pollinations 없음)
  return noImageResult(thumbnailSource, true, onLog);
}

/**
 * v3.8.768 — 본인 구독 엔진(Codex 구독 이미지)이 실패했을 때.
 * 다른 엔진으로 넘어가지 않고, 일반 "모든 엔진 실패" 문구로 덮지도 않는다 — 사용자가 고쳐야 할 것(연결·한도)이 이 문구에 있다.
 * 호출자는 ok:false 를 받으면 그 칸을 비운다(썸네일 없이 진행 · 소제목 스킵).
 */
function subscriptionEngineFailure(
  failed: ImageResult,
  isThumbnail: boolean,
  onLog?: (msg: string) => void,
): ImageResult {
  const reason = failed.error || '사유 미상';
  if (reason !== 'CANCELED_BY_USER') {
    onLog?.(`❌ Codex 구독 이미지 실패: ${reason}`);
    onLog?.(isThumbnail
      ? '⬜ 다른 이미지 엔진으로 자동 전환하지 않습니다 — 썸네일 없이 진행합니다'
      : '⬜ 다른 이미지 엔진으로 자동 전환하지 않습니다 — 이 이미지는 건너뜁니다');
  }
  return { ok: false, dataUrl: '', source: '', error: reason };
}

/**
 * 🚫 v3.8.761 — 모든 엔진 실패 = **이미지 없이 진행**(사장님 결정 2026-10-10).
 *
 * v3.8.104 부터 여기서 Pollinations FLUX 로 채웠다. 키워드만 넣고 선정성 차단 없이 요청해서
 * 주제와 무관한 인물 사진이 들어갔다(실측: "2026 실업급여 조건" → 젊은 여성 초상). 쿠팡 보상 글의 선정적 사진도
 * 드롭샷 실패(무제한 아닌 계정, 7분 43초 간격) 뒤 이 경로로 들어간 것으로 본다. 그 전의 로컬 대체 그림도 쓰지 않는다.
 * 호출자는 ok:false 를 받으면 그 칸을 비운다 — 썸네일은 "썸네일 없이 진행", 소제목은 "이미지 스킵", 에이전트는 건너뜀.
 */
function noImageResult(
  requested: string,
  isThumbnail: boolean,
  onLog?: (msg: string) => void,
): ImageResult {
  // 🛑 v3.8.458: 중지됐으면 중지로 끝낸다
  try {
    if (require('./cancel-token').isCanceled()) {
      return { ok: false, dataUrl: '', source: '', error: 'CANCELED_BY_USER' };
    }
  } catch { /* noop */ }
  onLog?.(`⬜ 모든 이미지 엔진 실패 — 이 ${isThumbnail ? '썸네일' : '이미지'}은 넣지 않고 진행합니다 (요청: ${requested})`);
  console.log(`[DISPATCH] ⬜ 이미지 없이 진행 (요청: ${requested}, thumbnail=${isThumbnail})`);
  return { ok: false, dataUrl: '', source: '', error: `ALL_ENGINES_FAILED: 모든 이미지 엔진 실패 — 이미지 없이 진행 (${requested})` };
}

// ═══════════════════════════════════════════════════
// 🔧 Internal: 개별 엔진 실행
// ═══════════════════════════════════════════════════

async function tryEngine(
  engine: string,
  prompt: string,
  keyword: string,
  env: Record<string, string>,
  onLog?: (msg: string) => void,
  isThumbnail: boolean = false,
  contentMode?: string,
  extra?: DispatchExtraOptions,
): Promise<ImageResult> {
  // 🛡️ v3.5.86: 통계 자동 기록 — wrapper로 감싸 모든 return을 가로챔
  const result = await runImageGenerationQueued(
    {
      engine,
      label: `${isThumbnail ? '썸네일' : '본문 이미지'} · ${engine}`,
      onLog,
    },
    () => _tryEngineInternal(engine, prompt, keyword, env, onLog, isThumbnail, contentMode, extra),
  );
  try {
    const { recordSuccess, recordFailure } = require('./engine-stats');
    if (result.ok) {
      recordSuccess(engine);
    } else {
      // 에러 메시지에서 카테고리 추출
      let category = 'unknown';
      try {
        const { classifyImageError } = require('./image-error-classifier');
        category = classifyImageError(result.error || '').category;
      } catch { /* ignore */ }
      recordFailure(engine, category);
    }
  } catch (e: any) {
    console.warn('[DISPATCH] 통계 기록 실패 (무시):', e?.message);
  }
  return result;
}

/** tryEngine 실제 구현 — stats wrapper 분리용 */
async function _tryEngineInternal(
  engine: string,
  prompt: string,
  keyword: string,
  env: Record<string, string>,
  onLog?: (msg: string) => void,
  isThumbnailImage: boolean = false,
  contentMode?: string,
  extra?: DispatchExtraOptions,
): Promise<ImageResult> {
  // v3.8.770: a heading image may carry text only when the caller opted in AND the engine can draw Korean text.
  //   From here on `isThumbnail` means "this image may carry text", so every engine branch follows one switch.
  const sectionTextOn = !isThumbnailImage && extra?.sectionImageText === true && engineAllowsImageText(engine);
  const isThumbnail = isThumbnailImage || sectionTextOn;
  const textTitle = sectionTextOn ? String(extra?.sectionImageTitle || prompt) : prompt;
  // 🧠 AI 추론 프롬프트: 1회만 호출하여 모든 엔진에서 재사용
  // NanoBanana 3종 + Flow + GPT Image + Prodia는 내부에서 generateEnglishPrompt 호출하므로 추론 불필요
  let inferredPrompt = prompt;
  // v3.8.336: 사용자가 "텍스트 미포함 썸네일"을 켜면 텍스트 허용 엔진이라도 오버레이를 금지한다.
  const userWantsNoText = extra?.thumbnailNoText === true;
  /**
   * v3.8.499: 카드뉴스 "카드 전체 AI" 모드는 썸네일이 아닌데도 글자를 그려야 한다.
   * 그렇다고 판정을 따로 두면 안 된다 — 텍스트 허용이 두 군데서 갈리는 순간
   * "왜 여기만 글자가 나오지"를 못 쫓는다. 게이트는 계속 promptModeAllowsImageText 하나다.
   */
  const wantsImageText = isThumbnail || extra?.allowImageText === true;
  const allowImageText = promptModeAllowsImageText(engine, wantsImageText) && !userWantsNoText;
  const promptIsThumbnail = allowImageText;
  // v3.7.1: 한국어 처리 호환성 분류
  //   ✅ 한국어 OK (skip): nanobanana 3종, gptimage2(덕테이프), flow, imagefx
  //   ⚠️ 영어 변환 필수 (inferImagePrompt 적용): prodia, deepinfra, gptimage1
  //   prodia(FLUX schnell), gptimage1은 영어 위주 모델이라 한국어 받으면 의미 못 잡음.
  //
  // 🔴 v3.8.385 사고 수정: dropshot 을 이 목록에서 뺐다.
  //   기존 논리는 "한국어를 알아들으니 추론이 불필요하다"였는데, 두 가지를 혼동했다.
  //     (a) 언어 변환  — 나노바나나는 한국어를 알아들으므로 불필요
  //     (b) 장면 추론  — 제목 문장을 "무엇을 찍은 사진인지"로 바꾸는 것. 언어와 무관하게 필요하다.
  //   추론을 건너뛰면 프롬프트가 H2 제목 문장 그대로가 된다.
  //   실측(2026-07-29 발행분): 8개 섹션 이미지가 전부 같은 여성 인물 사진이었고
  //   제목 문장이 뭉개진 한글로 그림에 박혀 나왔다. 장면 지시가 없으니 모델이
  //   기본값 인물 사진으로 채우고, 받은 게 문장이라 그걸 그리려 한 것이다.
  //   inferImagePrompt 의 섹션 이미지 지시에는 'Pure visual — text-free' 가 이미 들어 있다.
  const skipInference = engine === 'nanobanana' || engine === 'nanobanana2'
    || isMuseImage(engine) || engine === 'nanobanana3' || engine === 'nanobananapro' || engine === 'gptimage2'
    || engine === 'gptimage25flare' || engine === 'gptimage25sunburst' || engine === 'flow';
  if (!skipInference) {
    try {
      const inference = await inferImagePrompt(prompt, keyword, promptIsThumbnail, contentMode);
      inferredPrompt = allowImageText ? inference.prompt : enforceNoTextPrompt(inference.prompt);
      if (!inference.cached) {
        onLog?.(`🧠 AI 프롬프트 추론 완료 (${inference.provider})`);
      }
    } catch (e: any) {
      console.log(`[DISPATCH] ⚠️ AI 추론 실패, 원본 프롬프트 사용: ${e.message?.slice(0, 60)}`);
    }
  }

  switch (engine) {
    case 'muse-code-image': {
      const { generateMuseCodeImage } = await import('./muse/muse-code');
      onLog?.('Muse Code 구독으로 이미지 1장을 요청합니다.');
      const text = userWantsNoText || !isThumbnail ? 'No text, letters or watermarks.' : 'Include this Korean title: ' + JSON.stringify(textTitle);
      try {
        const dataUrl = await generateMuseCodeImage(prompt + '\nLandscape 16:9. ' + text, extra?.referenceImageList);
        return { ok: true, dataUrl, source: 'Muse Code' };
      } catch (e: any) {
        if (e?.canceled) throw e;
        return { ok:false, dataUrl:'', source:'Muse Code', error:e?.message || 'Muse Code 이미지 생성 실패' };
      }
    }
    case 'muse-image': {
      const { generateMuseImage } = await import('./muse/muse-client');
      const instruction = `${prompt}\nCanvas: 16:9. ${userWantsNoText || !isThumbnail ? 'NO text, letters, typography or watermarks.' : `Korean title overlay: ${JSON.stringify(textTitle)}`}`;
      try { return { ok: true, dataUrl: await generateMuseImage(instruction, { ...(onLog ? { onLog } : {}), ...(extra?.referenceImageList?.length ? { referenceImages: extra.referenceImageList } : {}) }), source: 'Muse 이미지' }; }
      catch (e: any) { if (e?.canceled) throw e; return { ok: false, dataUrl: '', source: 'Muse 이미지', error: e?.message || '뮤즈 이미지 생성 실패' }; }
    }

    // ═══ 나노바나나 3종 (v3.5.88: 모델별 독립 케이스로 분리) ═══
    //   nanobanana    = gemini-2.5-flash-image        (저비용 원조)
    //   nanobanana2   = gemini-nano-banana-2.1 (Pro 품질·Flash 가격)
    //   nanobananapro = gemini-3-pro-image     (Pro 모델, 비용 高)
    case 'nanobanana':
    case 'nanobanana2':
    case 'nanobanana3':
    case 'nanobananapro': {
      const apiKey = getGeminiApiKey();
      if (!apiKey || apiKey.length < 10) {
        return { ok: false, dataUrl: '', source: '', error: 'Gemini API 키 없음' };
      }
      // [2026-10-20] Google 모델 목록 API 실측: preview ID 두 개는 더 이상 목록에 없다(2026-06-25 종료).
      //   nanobanana2 → 최신 Nano Banana 2.1, nanobananapro → 안정 ID gemini-3-pro-image.
      const modelMap = {
        'nanobanana':    { id: 'gemini-2.5-flash-image' as const, label: 'Nano Banana (2.5 저비용)' },
        'nanobanana2':   { id: 'gemini-nano-banana-2.1' as const, label: 'Nano Banana 2.1' },
        'nanobanana3':   { id: 'gemini-nano-banana-3' as const, label: 'Nano Banana 3' },
        'nanobananapro': { id: 'gemini-3-pro-image' as const,     label: 'Nano Banana Pro' },
      };
      const m = modelMap[engine as 'nanobanana' | 'nanobanana2' | 'nanobanana3' | 'nanobananapro'];
      let detail = '사유 미상';
      try {
        console.log(`[DISPATCH] 🍌 ${m.label} 시도... (${m.id})`);
        // 🖼️ v3.8.407 — 나노바나나도 i2i 를 지원한다. 참고 이미지를 실제로 넘긴다.
        //   사용자 지적: "한글 되면서 이미지2이미지 되는 건 나노바나나랑 GPT 이미지2"
        //   그동안 referenceImageList 를 dropshot 에만 넘겨 여기선 통째로 무시됐다.
        const nbRefs = (extra as any)?.referenceImageList as string[] | undefined;
        if (nbRefs?.length) {
          onLog?.(`   🖼️ ${m.label} i2i — 상품 사진 ${Math.min(nbRefs.length, 3)}장 참고`);
        }
        const result = await makeNanoBananaProThumbnail(textTitle, keyword, {
          apiKey,
          aspectRatio: '16:9',
          isThumbnail,
          // 썸네일 구도는 유지하고 제목 오버레이만 끈다
          noTextOverlay: userWantsNoText,
          modelId: m.id,
          ...(nbRefs?.length ? { referenceImages: nbRefs } : {}),
        });
        if (result.ok) {
          return { ok: true, dataUrl: result.dataUrl, source: m.label };
        }
        detail = (result as any).error || detail;
        console.log(`[DISPATCH] ⚠️ ${m.label} 실패: ${detail}`);
        onLog?.(`⚠️ ${m.label} 실패 원인: ${String(detail).substring(0, 300)}`);
      } catch (e: any) {
        detail = `예외: ${e?.message || e}`;
        console.log(`[DISPATCH] ⚠️ ${m.label} 예외: ${detail}`);
        onLog?.(`⚠️ ${m.label} ${detail.substring(0, 300)}`);
      }
      return { ok: false, dataUrl: '', source: '', error: `${m.label} 실패: ${detail}` };
    }

    // ═══ GPT Image 1 / 2 (OpenAI, 신분증 인증 필수) ═══
    //   v3.5.88: gpt-image-1 / gpt-image-2(덕테이프) 정식 라우트.
    //   인증 미완료 시 OPENAI_VERIFICATION_REQUIRED 코드 → UI가 인증 페이지로 안내.
    case 'gptimage1':
    case 'gptimage2':
    case 'gptimage25flare':
    case 'gptimage25sunburst': {
      const openaiKey = (env['openaiKey'] || env['OPENAI_API_KEY'] || '').trim();
      if (!openaiKey || openaiKey.length < 10) {
        return { ok: false, dataUrl: '', source: '', error: 'OpenAI API 키 없음 (OPENAI_API_KEY 설정 필요)' };
      }
      const gptMap = {
        'gptimage1': { id: 'gpt-image-1' as const, label: 'GPT Image 1' },
        'gptimage2': { id: 'gpt-image-2' as const, label: 'GPT Image 2 (덕테이프)' },
        // v3.8.709: 2026-09-08 출시 — flare(기본 추천·빠름) / sunburst(프리미엄·느림), 가격은 gpt-image-2의 2배
        'gptimage25flare': { id: 'gpt-image-2.5-flare' as const, label: 'GPT Image 2.5 플레어' },
        'gptimage25sunburst': { id: 'gpt-image-2.5-sunburst' as const, label: 'GPT Image 2.5 선버스트' },
      };
      const g = gptMap[engine as 'gptimage1' | 'gptimage2' | 'gptimage25flare' | 'gptimage25sunburst'];
      const gptQuality = extra?.gptImageQuality ?? 'medium';
      let detail = '사유 미상';
      try {
        console.log(`[DISPATCH] 🎯 ${g.label} 시도... (${g.id}, quality=${gptQuality})`);
        const { makeGptImageThumbnail } = await import('../thumbnail');
        // 🖼️ v3.8.407 — GPT Image 도 i2i 를 지원한다(images/edits). 참고 이미지를 넘긴다.
        const gptRefs = (extra as any)?.referenceImageList as string[] | undefined;
        if (gptRefs?.length) {
          onLog?.(`   🖼️ ${g.label} i2i — 상품 사진 ${Math.min(gptRefs.length, 3)}장 참고`);
        }
        /**
         * v3.8.503 — 방향을 용도에 맞춘다. OpenAI 는 세 가지뿐이다:
         *   1536x1024(가로) · 1024x1536(세로) · 1024x1024(정사각).
         * 예전엔 가로 고정이라 카드뉴스(세로 4:5)에서 좌우가 잘려나갔다.
         */
        const aspect = extra?.imageAspect || 'landscape';
        const gptSize = aspect === 'portrait' ? '1024x1536'
          : aspect === 'square' ? '1024x1024'
          : '1536x1024';
        const result = await makeGptImageThumbnail(textTitle, keyword, {
          apiKey: openaiKey,
          modelId: g.id,
          isThumbnail: promptIsThumbnail,
          size: gptSize,
          quality: gptQuality,
          ...(gptRefs?.length ? { referenceImages: gptRefs } : {}),
        });
        if (result.ok) {
          /**
           * 🖼️ v3.8.472 — OpenAI 는 16:9 를 못 만든다. landscape 최대치가 1536x1024(3:2)다.
           *   발행 경로(본문 썸네일 상자·워드프레스 주입 CSS·테마 대표 이미지)는 전부
           *   16:9 하드 크롭이라 3:2 를 그대로 넘기면 **위아래가 15.6% 잘린다.**
           *   여기서 캔버스만 넓혀 진짜 16:9 로 만들어 넘긴다 — 원본은 안 자른다.
           *   실패하면 원본 그대로 (지금까지의 동작과 같다).
           */
          // v3.8.503: 16:9 정규화는 발행(가로) 경로에서만. 세로·정사각 요청에 이걸 하면
          // 좌우에 띠를 붙여 도로 가로 그림이 된다 — 카드뉴스 잘림의 공범이었다.
          if (aspect !== 'landscape') {
            return { ok: true, dataUrl: result.dataUrl, source: `${g.label} · ${gptQuality}` };
          }
          const { padDataUrlToAspect, PUBLISH_ASPECT_RATIO } = await import('./final/image-aspect');
          const framed = await padDataUrlToAspect(result.dataUrl, PUBLISH_ASPECT_RATIO, g.label);
          if (framed !== result.dataUrl) onLog?.(`   🖼️ ${g.label} 16:9 정규화 (잘림 방지)`);
          return { ok: true, dataUrl: framed, source: `${g.label} · ${gptQuality}` };
        }
        detail = (result as any).error || detail;
        console.log(`[DISPATCH] ⚠️ ${g.label} 실패: ${detail}`);
        onLog?.(`⚠️ ${g.label} 실패 원인: ${String(detail).substring(0, 300)}`);
      } catch (e: any) {
        detail = `예외: ${e?.message || e}`;
        console.log(`[DISPATCH] ⚠️ ${g.label} 예외: ${detail}`);
        onLog?.(`⚠️ ${g.label} ${detail.substring(0, 300)}`);
      }
      return { ok: false, dataUrl: '', source: '', error: `${g.label} 실패: ${detail}` };
    }

    // ═══ Prodia FLUX schnell (가성비 챔피언, v3.5.90) ═══
    //   ≈$0.001/장 (DeepInfra의 1/12), 2~4초 생성, FLUX-1 schnell 2B 모델
    //   디테일 약함 + 한국 인물 약함 + 한글 텍스트 못 그림 — 가격/속도 우선 옵션
    case 'prodia': {
      const apiKey = getProdiaApiKey(env);
      if (!apiKey || apiKey.length < 10) {
        return { ok: false, dataUrl: '', source: '', error: 'Prodia API 키 없음 (PRODIA_API_KEY 설정 필요)' };
      }
      let detail = '사유 미상';
      try {
        console.log(`[DISPATCH] 🚀 Prodia FLUX schnell 시도...`);
        const { makeProdiaThumbnail } = await import('../thumbnail');
        // v3.8.408: Prodia 도 img2img 작업 타입이 있다 — 참고 이미지를 넘긴다
        const prodiaRefs = (extra as any)?.referenceImageList as string[] | undefined;
        if (prodiaRefs?.length) onLog?.(`   🖼️ Prodia i2i — 상품 사진 참고`);
        const result = await makeProdiaThumbnail(inferredPrompt, keyword, {
          apiKey,
          width: isThumbnail ? 1280 : 1024,
          height: isThumbnail ? 720 : 576,
          model: 'flux-schnell',
          steps: 4,
          ...(prodiaRefs?.length ? { referenceImages: prodiaRefs } : {}),
        });
        if (result.ok) {
          return { ok: true, dataUrl: result.dataUrl, source: 'Prodia FLUX schnell' };
        }
        detail = (result as any).error || detail;
        console.log(`[DISPATCH] ⚠️ Prodia 실패: ${detail}`);
        onLog?.(`⚠️ Prodia 실패 원인: ${String(detail).substring(0, 300)}`);
      } catch (e: any) {
        detail = `예외: ${e?.message || e}`;
        console.log(`[DISPATCH] ⚠️ Prodia 예외: ${detail}`);
        onLog?.(`⚠️ Prodia ${detail.substring(0, 300)}`);
      }
      return { ok: false, dataUrl: '', source: '', error: `Prodia 실패: ${detail}` };
    }

    // ═══ DeepInfra FLUX-2 ═══
    case 'deepinfra': {
      const apiKey = getDeepInfraApiKey(env);
      if (!apiKey || apiKey.length < 10) {
        return { ok: false, dataUrl: '', source: '', error: 'DeepInfra API 키 없음' };
      }
      let detail = '사유 미상';
      try {
        console.log(`[DISPATCH] 🔥 DeepInfra 시도...`);
        const { makeDeepInfraThumbnail } = await import('../thumbnail');
        // v3.8.408: DeepInfra 는 i2i 일 때 FLUX.1-Kontext-dev 로 갈아탄다
        const diRefs = (extra as any)?.referenceImageList as string[] | undefined;
        if (diRefs?.length) onLog?.(`   🖼️ DeepInfra i2i — 상품 사진 참고`);
        const result = await makeDeepInfraThumbnail(inferredPrompt, keyword, {
          apiKey,
          width: 1024,
          height: 576,
          skipOverlay: true,
          ...(diRefs?.length ? { referenceImages: diRefs } : {}),
        });
        if (result.ok) {
          return { ok: true, dataUrl: result.dataUrl, source: 'DeepInfra FLUX-2' };
        }
        detail = (result as any).error || detail;
        console.log(`[DISPATCH] ⚠️ DeepInfra 실패: ${detail}`);
        onLog?.(`⚠️ DeepInfra 실패 원인: ${String(detail).substring(0, 300)}`);
      } catch (e: any) {
        detail = `예외: ${e?.message || e}`;
        console.log(`[DISPATCH] ⚠️ DeepInfra 예외: ${detail}`);
        onLog?.(`⚠️ DeepInfra ${detail.substring(0, 300)}`);
      }
      return { ok: false, dataUrl: '', source: '', error: `DeepInfra 실패: ${detail}` };
    }

    // ═══ Leonardo.ai (Seedream / NanoBananaPro / Phoenix fallback) ═══
    case 'leonardo': {
      const apiKey = getLeonardoApiKey(env);
      if (!apiKey || apiKey.length < 10) {
        return { ok: false, dataUrl: '', source: '', error: 'Leonardo API 키 없음 (LEONARDO_API_KEY 설정 필요)' };
      }
      let detail = '사유 미상';
      try {
        console.log(`[DISPATCH] 🦁 Leonardo.ai 시도...`);
        const { makeLeonardoPhoenixImage } = await import('../thumbnail');
        const leonardoOptions: any = {
          apiKey,
          width: isThumbnail ? 1280 : 1024,
          height: isThumbnail ? 720 : 576,
          isThumbnail,
          noTextOverlay: userWantsNoText,
        };
        if (extra?.leonardoModel) leonardoOptions.modelPreference = extra.leonardoModel;
        const result = await makeLeonardoPhoenixImage(prompt, keyword, leonardoOptions);
        if (result.ok) {
          return { ok: true, dataUrl: result.dataUrl, source: 'Leonardo.ai' };
        }
        detail = (result as any).error || detail;
        console.log(`[DISPATCH] ⚠️ Leonardo 실패: ${detail}`);
        onLog?.(`⚠️ Leonardo 실패 원인: ${String(detail).substring(0, 300)}`);
      } catch (e: any) {
        detail = `예외: ${e?.message || e}`;
        console.log(`[DISPATCH] ⚠️ Leonardo 예외: ${detail}`);
        onLog?.(`⚠️ Leonardo ${detail.substring(0, 300)}`);
      }
      return { ok: false, dataUrl: '', source: '', error: `Leonardo 실패: ${detail}` };
    }

    // ═══ Dropshot nano-banana-pro (v3.6.0 — UI 자동화, API 키 불필요) ═══
    //   사이트: aistudio.dropshot.io
    //   인증: 계정 로그인 (1회 후 영구 세션, ~/.blogger-gpt/dropshot-profile/)
    //   비용: Pro 구독자 무제한 / 무료 사용자 creditCost 75/장 (quota 소진 시 fail)
    //   참조: docs/IMAGE_SITE_AUTOMATION_PORTING.md
    case 'flow': {
      try {
        console.log('[DISPATCH] Flow browser image engine start...');
        const { makeFlowImage } = await import('./flowGenerator');
        const result = await makeFlowImage(
          userWantsNoText ? enforceNoTextPrompt(inferredPrompt) : inferredPrompt,
          { aspectRatio: '16:9', isThumbnail },
          onLog,
        );
        if (result.ok) {
          return { ok: true, dataUrl: result.dataUrl, source: `Flow${result.modelUsed ? ` (${result.modelUsed})` : ''}` };
        }
        const detail = result.error || 'unknown';
        console.log(`[DISPATCH] Flow failed: ${detail}`);
        onLog?.(`Flow failed: ${String(detail).substring(0, 300)}`);
        return { ok: false, dataUrl: '', source: '', error: `Flow failed: ${detail}` };
      } catch (e: any) {
        const detail = `exception: ${e?.message || e}`;
        console.log(`[DISPATCH] Flow exception: ${detail}`);
        return { ok: false, dataUrl: '', source: '', error: `Flow ${detail}` };
      }
    }

    case 'dropshot-nanobanana-pro':
    case 'dropshot': {
      try {
        console.log(`[DISPATCH] 🍌 Dropshot 나노바나나 무제한 모드 확인 중...`);
        const { makeDropshotImage } = await import('./dropshotGenerator');
        // v3.6.0: extra.referenceImageList로 i2i 모드 활성 (쇼핑 모드의 productImages 등)
        const refImageList = (extra as any)?.referenceImageList as string[] | undefined;
        // 🎨 v3.7.20: 썸네일 모드일 때 한글 제목 텍스트 오버레이 지시 주입.
        //   기존 동작: dispatcher가 만든 `inferredPrompt`는 imagePromptInference의 시스템 프롬프트
        //   "Clean negative space for potential text overlay"를 따라 텍스트 없는 이미지만 생성.
        //   nano-banana 2(src/thumbnail.ts:1793)는 "TEXT OVERLAY: Include the title as stylish
        //   KOREAN text overlay"를 명시해 제목이 박힌 썸네일이 나오는데, dropshot 무제한 경로만
        //   이 지시가 빠져 텍스트 없는 일반 이미지로 떨어지던 문제.
        //   dispatchThumbnailGeneration이 `prompt` 인자에 원본 한글 제목을 그대로 넣어주므로
        //   isThumbnail=true 일 때 그 제목을 강제 오버레이 지시로 덧붙인다.
        let dropshotPrompt = inferredPrompt;
        // v3.8.336: "텍스트 미포함" 선택 시 오버레이 지시 대신 텍스트 금지를 건다.
        //   dropshot(나노바나나 프로)은 지시가 없으면 제목을 임의로 그려 넣는 경향이 있어 명시 금지가 필요.
        //
        // 🔴 v3.8.385 사고 수정: 위 "임의로 그려 넣는 경향"이 **본문 이미지에서 그대로 터졌다.**
        //   기존 분기는 (a) 텍스트미포함 → 금지, (b) 썸네일 → 오버레이, (c) 그 외 → 지시 없음 이었고,
        //   본문 섹션 이미지(isThumbnail=false)는 전부 (c)로 빠져 아무 지시도 못 받았다.
        //   실측(2026-07-29 발행분): 본문 이미지 8장 전부에 뭉개진 한글이 박혀 나왔다.
        //   나노바나나는 한글 글리프를 제대로 못 그려서 한자처럼 보이는 문자 덩어리가 된다.
        //   → 본문 이미지는 텍스트를 넣을 이유가 없다. 명시적으로 금지한다.
        if (userWantsNoText || !isThumbnail) {
          dropshotPrompt = enforceNoTextPrompt(inferredPrompt);
        } else if (isThumbnail && prompt) {
          const titleSafe = String(textTitle).replace(/["]/g, "'").trim().slice(0, 80);
          if (titleSafe) {
            dropshotPrompt = `${inferredPrompt}\n\nTEXT OVERLAY (MANDATORY): Render the exact KOREAN title "${titleSafe}" as a large, bold, high-contrast KOREAN typography prominently baked into the image as a hero design element. The title text must be clearly legible, well-balanced with the composition, with drop shadow or gradient fill, in a modern premium-blog-thumbnail style. Do NOT translate, paraphrase, or transliterate the title — preserve the Korean characters verbatim.`;
          }
        }
        const result = await makeDropshotImage(
          dropshotPrompt,
          refImageList && refImageList.length > 0 ? { referenceImageList: refImageList } : {},
          onLog,
        );
        if (result.ok) {
          const source = 'Dropshot ' + (result.model || '나노바나나');
          return { ok: true, dataUrl: result.dataUrl, source: refImageList?.length ? `${source} (i2i ${refImageList.length}장)` : source };
        }
        const detail = result.error || '사유 미상';
        console.log(`[DISPATCH] ⚠️ Dropshot 실패: ${detail}`);
        onLog?.(`⚠️ Dropshot 실패: ${String(detail).substring(0, 300)}`);
        return { ok: false, dataUrl: '', source: '', error: `Dropshot 실패: ${detail}` };
      } catch (e: any) {
        const detail = `예외: ${e?.message || e}`;
        console.log(`[DISPATCH] ⚠️ Dropshot 예외: ${detail}`);
        return { ok: false, dataUrl: '', source: '', error: `Dropshot ${detail}` };
      }
    }

    /**
     * ✨ v3.8.761 — 젠스파크 AI 이미지(본인 계정 · Nano Banana 2 Flash Lite). 실측 약 20초.
     * 결과는 작업 번호로 서버 기록에서 받는다(화면에서 고르지 않음). 글자 규칙은 같은 나노바나나 계열인 Dropshot 과 같다.
     */
    case 'genspark-image': {
      try {
        const { makeGensparkImage } = await import('./genspark/genspark-image');
        let gensparkPrompt = inferredPrompt;
        if (userWantsNoText || !isThumbnail) {
          gensparkPrompt = enforceNoTextPrompt(inferredPrompt);
        } else if (isThumbnail && prompt) {
          const titleSafe = String(textTitle).replace(/["]/g, "'").trim().slice(0, 80);
          if (titleSafe) {
            gensparkPrompt = `${inferredPrompt}\n\nTEXT OVERLAY (MANDATORY): Render the exact KOREAN title "${titleSafe}" as a large, bold, high-contrast KOREAN typography prominently baked into the image as a hero design element. Do NOT translate, paraphrase, or transliterate the title — preserve the Korean characters verbatim.`;
          }
        }
        const result = await makeGensparkImage(gensparkPrompt, { ...(onLog ? { onLog } : {}) });
        if (result.ok) return { ok: true, dataUrl: result.dataUrl, source: 'Genspark AI 이미지' };
        const detail = result.error || '사유 미상';
        console.log(`[DISPATCH] ⚠️ 젠스파크 이미지 실패: ${detail}`);
        onLog?.(`⚠️ 젠스파크 이미지 실패: ${String(detail).substring(0, 300)}`);
        return { ok: false, dataUrl: '', source: '', error: `젠스파크 실패: ${detail}` };
      } catch (e: any) {
        const detail = `예외: ${e?.message || e}`;
        console.log(`[DISPATCH] ⚠️ 젠스파크 이미지 예외: ${detail}`);
        return { ok: false, dataUrl: '', source: '', error: `젠스파크 ${detail}` };
      }
    }

    /**
     * v3.8.768 — Codex 구독 이미지(본인 ChatGPT 구독 · codex exec 의 image_gen). 한 장 = 세션 하나, 동시 4장.
     * 지시문이 프롬프트를 그대로 넘기라고 하므로 글자 규칙(썸네일 제목 오버레이 / 본문 글자 금지)은 프롬프트 안에 넣는다.
     * 실패는 연결·한도 안내 문구 그대로 돌려주고, 다른 엔진으로 넘어가지 않는다.
     */
    case 'codex-image': {
      try {
        const { makeCodexImage } = await import('./codex-image/codexImageEngine');
        let codexPrompt = inferredPrompt;
        if (userWantsNoText || !isThumbnail) {
          codexPrompt = enforceNoTextPrompt(inferredPrompt);
        } else if (isThumbnail && prompt) {
          const titleSafe = String(textTitle).replace(/["]/g, "'").trim().slice(0, 80);
          if (titleSafe) {
            codexPrompt = `${inferredPrompt}\n\nTEXT OVERLAY (MANDATORY): Render the exact KOREAN title "${titleSafe}" as a large, bold, high-contrast KOREAN typography prominently baked into the image as a hero design element. Do NOT translate, paraphrase, or transliterate the title — preserve the Korean characters verbatim.`;
          }
        }
        if ((extra as any)?.referenceImageList?.length) {
          onLog?.('   ℹ️ Codex 구독 이미지는 상품 사진을 참고하지 못합니다 — 글 내용만으로 그립니다 (다른 엔진으로 바꾸지 않음)');
        }
        const result = await makeCodexImage(codexPrompt, { aspectRatio: '16:9', ...(onLog ? { onLog } : {}) });
        if (result.ok) return { ok: true, dataUrl: result.dataUrl, source: `Codex 구독 이미지${result.model ? ` (${result.model})` : ''}` };
        const detail = result.error || '사유 미상';
        console.log(`[DISPATCH] ⚠️ Codex 구독 이미지 실패: ${detail}`);
        return { ok: false, dataUrl: '', source: '', error: detail };
      } catch (e: any) {
        const detail = `예외: ${e?.message || e}`;
        console.log(`[DISPATCH] ⚠️ Codex 구독 이미지 예외: ${detail}`);
        return { ok: false, dataUrl: '', source: '', error: `Codex 구독 이미지 ${detail}` };
      }
    }

    // DALL-E / Pollinations 케이스 제거 (2026-05-05)
    //   - DALL-E: dall-e 5/12 EOL + gpt-image-* verification 장벽
    //   - Pollinations: 저품질 → 사용자 메인 타겟(나노바나나2)으로 자동 폴백되도록 제거

    /**
     * 🚫 v3.8.450 — 'crawled' 는 **생성 엔진이 아니다.**
     *
     * "URL 수집 이미지를 그대로 사용"이라는 선택지이고, orchestration 이 분기에서
     * 처리한다. 수집한 사진이 0장이면 그 분기를 건너뛰어 여기까지 흘러오는데,
     * 예전에는 default 로 떨어져 "알 수 없는 엔진"이 됐고 엔진 고정 모드가 그걸
     * **발행 차단**으로 승격시켰다(사용자 실측 STRICT_ENGINE_FAILED).
     *
     * 여기서 이유를 분명히 밝혀 두면, 위 strict 분류기가 "우회 불가"로 오판하지 않고
     * 로그도 원인을 정확히 가리킨다. 애초에 orchestration 이 먼저 막지만 이중 방어다.
     */
    case 'crawled':
      console.log('[DISPATCH] ℹ️ crawled 는 생성 엔진이 아님 — 수집 사진이 없어 건너뜁니다');
      return {
        ok: false,
        dataUrl: '',
        source: '',
        error: 'NON_GENERATIVE_SOURCE:crawled — 수집한 사진이 없어 이 자리는 비웁니다(발행은 계속됩니다)',
      };

    default:
      console.log(`[DISPATCH] ⚠️ 알 수 없는 엔진: ${engine}`);
      return { ok: false, dataUrl: '', source: '', error: `알 수 없는 엔진: ${engine}` };
  }
}
