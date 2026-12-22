// src/core/url-image-crawler/visionRouter.ts
// Vision 모델 라우팅 SSOT — 글 생성 AI 키 → vision provider 매핑
// 원본: cd000242-sudo/naver — src/runtime/modelRegistry.ts (v2.7.62)

export const VISION_MODELS = {
  // 2026-11-07: 3.5 Flash 는 10/8 폐기. 3.8 Flash 가 기본 티어다.
  GEMINI_FLASH: 'gemini-3.8-flash',
  // 이미지 검증은 최상위(4 Argon, 비용 큼)로 올리지 않는다 — Stable 3.8 Flash 를 그대로 쓴다.
  GEMINI_PRO: 'gemini-3.8-flash',
  CLAUDE_SONNET: 'claude-sonnet-5-5',
  OPENAI_41: 'gpt-6.1-terra',
  OPENAI_41_MINI: 'gpt-6-luna',
} as const;

export type VisionProviderKey =
  | 'gemini-flash'
  | 'gemini-pro'
  | 'claude-sonnet'
  | 'openai-41'
  | 'openai-41-mini';

export interface VisionRouting {
  provider: VisionProviderKey;
  model: string;
  vendor: 'gemini' | 'claude' | 'openai';
  fellBack: boolean;
  reason?: string;
}

/**
 * 글 생성 AI 키 → vision provider 라우팅.
 *   사용자 요청: "글 생성에 고른 AI랑 같은 vendor로 이미지 검증"
 *   Perplexity는 vision 미지원 → Gemini Flash 폴백
 */
export function routeTextToVision(textKey: string): VisionRouting {
  switch (textKey) {
    case 'gemini-2.5-flash-lite':
    case 'gemini-3.1-flash-lite':
    case 'gemini-flash-lite':
      return { provider: 'gemini-flash', model: VISION_MODELS.GEMINI_FLASH, vendor: 'gemini', fellBack: true, reason: 'Lite는 vision 없음 → Flash 자동' };
    case 'gemini-2.5-flash':
    case 'gemini-3.5-flash':
    case 'gemini-3.6-flash':
    case 'gemini-3.8-flash':
    case 'gemini':
      return { provider: 'gemini-flash', model: VISION_MODELS.GEMINI_FLASH, vendor: 'gemini', fellBack: false };
    case 'gemini-2.5-pro':
    case 'gemini-4-argon':
    // v3.8.483: 3.1 Pro Preview 를 골라둔 기존 설정도 Stable 로 받는다
    case 'gemini-3.1-pro-preview':
      return { provider: 'gemini-pro', model: VISION_MODELS.GEMINI_PRO, vendor: 'gemini', fellBack: false };
    case 'claude-sonnet':
    case 'claude-haiku':
    case 'claude-opus':
    case 'claude-sonnet-5':
    case 'claude-sonnet-5-5':
    case 'claude-haiku-5-5':
    case 'claude-haiku-4-5-20251001':
    case 'claude-opus-5':
    case 'claude-opus-5-6':
    case 'claude-opus-5-5':
    case 'claude-fable-5':
    case 'claude-fable-5-1':
    case 'claude':
      return { provider: 'claude-sonnet', model: VISION_MODELS.CLAUDE_SONNET, vendor: 'claude', fellBack: false };
    case 'openai-gpt41':
    case 'openai-gpt4o':
    case 'gpt-6.1-terra':
    case 'gpt-6.1-sol':
    case 'gpt-5.6-terra':
    case 'gpt-5.6-sol':
    case 'openai-gpt6-astra':
    case 'gpt-6-astra':
    case 'openai':
      return { provider: 'openai-41', model: VISION_MODELS.OPENAI_41, vendor: 'openai', fellBack: false };
    case 'openai-gpt4o-mini':
    case 'gpt-6-luna':
    case 'gpt-5.6-luna':
    case 'gpt-5-nano':
    case 'openai-mini':
      return { provider: 'openai-41-mini', model: VISION_MODELS.OPENAI_41_MINI, vendor: 'openai', fellBack: false };
    case 'perplexity-sonar':
    case 'perplexity':
      return { provider: 'gemini-flash', model: VISION_MODELS.GEMINI_FLASH, vendor: 'gemini', fellBack: true, reason: 'Perplexity vision 미지원 → Gemini Flash 폴백' };
    default:
      return { provider: 'gemini-flash', model: VISION_MODELS.GEMINI_FLASH, vendor: 'gemini', fellBack: true, reason: `미지원 키(${textKey}) → Gemini Flash 기본` };
  }
}
