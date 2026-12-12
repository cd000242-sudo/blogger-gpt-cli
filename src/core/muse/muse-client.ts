import { loadEnvFromFile } from '../../env';
import { snapshotAgentCancel } from '../agent-cancel-epoch';

// Official API: https://dev.meta.ai/docs/quickstart and /docs/image-generation (2026-12-11).
export const MUSE_API_URL = 'https://api.meta.ai/v1';
export const MUSE_DEVELOPER_URL = 'https://dev.meta.ai/api-keys';
export const MUSE_TEXT_MODEL = 'muse-spark-1.3';
export const MUSE_IMAGE_MODEL = 'muse-image-1.0';
type Options = { timeoutMs?: number; onLog?: (s: string) => void; isCanceled?: () => boolean; referenceImages?: string[]; webSearch?: boolean; onEvidence?: (urls: string[]) => void };

export function getMuseApiKey(env?: Record<string, string | undefined>): string {
  const config = env || { ...process.env, ...loadEnvFromFile() };
  return String(config['MODEL_API_KEY'] || config['museApiKey'] || config['META_API_KEY'] || '').trim();
}

function failure(status: number): Error {
  const advice = status === 401 ? 'API 키가 유효하지 않습니다. 개발자 페이지에서 키를 확인해 주세요.'
    : status === 402 ? 'Meta Model API 결제 설정이 필요합니다. https://dev.meta.ai/billing 에서 결제 수단·잔액·사용 한도를 확인해 주세요.'
    : status === 403 ? '이 API 키의 모델 접근 권한을 확인해 주세요.'
    : status === 429 ? '요청 한도 또는 잔액을 확인해 주세요.'
    : status === 404 ? '선택 모델의 제공 여부와 계정 접근 권한을 확인해 주세요.'
    : '요청을 완료하지 못했습니다. 잠시 후 다시 확인해 주세요.';
  // Never echo a provider response or request headers: they may include a credential or article.
  return new Error(`Muse API HTTP ${status}: ${advice} 자동 재요청은 하지 않았습니다.`);
}

async function request(endpoint: string, body: Record<string, unknown> | undefined, options: Options = {}, apiKey = getMuseApiKey()): Promise<any> {
  if (process.env['NO_LIVE_LLM'] === '1') throw new Error('NO_LIVE_LLM=1 — Muse API 호출이 차단되었습니다.');
  if (!apiKey) throw new Error('MUSE_KEY_REQUIRED: 뮤즈 개발자 API 키를 저장해 주세요. 웹 로그인과는 별도입니다.');
  if (/[\r\n\s]/.test(apiKey)) throw new Error('MUSE_KEY_INVALID: API 키에 공백이나 줄바꿈이 들어 있습니다.');
  const canceled = options.isCanceled || snapshotAgentCancel();
  const cancelError = () => Object.assign(new Error('뮤즈 생성이 취소되었습니다.'), { canceled: true });
  if (canceled()) throw cancelError();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, options.timeoutMs ?? 180000);
  const poll = setInterval(() => { if (canceled()) controller.abort(); }, 200);
  try {
    const response = await fetch(`${MUSE_API_URL}${endpoint}`, {
      method: body ? 'POST' : 'GET', redirect: 'error',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: controller.signal,
    });
    if (!response.ok) throw failure(response.status);
    const data = await response.json();
    if (canceled()) throw cancelError();
    return data;
  } catch (error: any) {
    if (canceled()) throw cancelError();
    if (timedOut) throw new Error('MUSE_TIMEOUT: 응답 시간이 초과되었습니다. 중복 비용을 막기 위해 자동 재요청하지 않았습니다.');
    if (error?.message?.startsWith('Muse API HTTP')) throw error;
    throw new Error('MUSE_NETWORK: Muse API 연결 또는 응답 처리에 실패했습니다. 자동 재요청은 하지 않았습니다.');
  } finally { clearTimeout(timer); clearInterval(poll); }
}

export async function checkMuseConnection(apiKey = getMuseApiKey()): Promise<{ loggedIn: boolean; textReady?: boolean; imageReady?: boolean; error?: string }> {
  try {
    const data = await request('/models', undefined, { timeoutMs: 20000 }, apiKey.trim());
    if (!Array.isArray(data?.data)) throw new Error('Muse 모델 목록을 확인하지 못했습니다.');
    const ids = new Set(data.data.map((model: any) => model.id));
    return { loggedIn: true, textReady: ids.has(MUSE_TEXT_MODEL), imageReady: ids.has(MUSE_IMAGE_MODEL) };
  } catch (error: any) { return { loggedIn: false, error: error.message }; }
}

export async function generateMuseText(prompt: string, options: Options = {}): Promise<string> {
  options.onLog?.('Muse Spark 1.3 API로 글을 생성합니다.');
  const data = await request('/responses', { model: MUSE_TEXT_MODEL, input: prompt, store: false,
    ...(options.webSearch ? { tools: [{ type: 'web_search' }] } : {}),
  }, options);
  if (data.status !== 'completed') throw new Error('MUSE_INCOMPLETE: 글 생성이 완료되지 않아 결과를 적용하지 않았습니다.');
  const parts = (Array.isArray(data.output) ? data.output : [])
    .filter((item: any) => item.type === 'message' && item.role === 'assistant')
    .flatMap((item: any) => Array.isArray(item.content) ? item.content : [])
    .filter((item: any) => item.type === 'output_text' && typeof item.text === 'string');
  const urls: string[] = [...new Set<string>(parts.flatMap((part: any) => Array.isArray(part.annotations) ? part.annotations : [])
    .filter((annotation: any) => annotation.type === 'url_citation' && /^https?:\/\//.test(annotation.url))
    .map((annotation: any) => annotation.url))];
  options.onEvidence?.(urls);
  if (options.webSearch && !urls.length) throw new Error('MUSE_NO_EVIDENCE: 검색 출처가 반환되지 않아 검증된 정보로 사용하지 않았습니다.');
  const text = parts.map((item: any) => item.text).join('\n').trim();
  if (!text) throw new Error('MUSE_EMPTY: 완성된 본문이 없어 결과를 적용하지 않았습니다.');
  const runtime = globalThis as any;
  runtime.__llmActualModels ||= {};
  const modelKey = `muse/${MUSE_TEXT_MODEL}`;
  runtime.__llmActualModels[modelKey] = (runtime.__llmActualModels[modelKey] || 0) + 1;
  return text;
}

export async function generateMuseImage(prompt: string, options: Options = {}): Promise<string> {
  const references = options.referenceImages || [];
  if (references.some(url => !/^https:\/\/|^data:image\/(png|jpeg|webp);base64,/i.test(url))) {
    throw new Error('MUSE_REFERENCE: 참조 이미지는 HTTPS 주소 또는 PNG/JPEG/WebP 데이터여야 합니다.');
  }
  options.onLog?.('Muse Image API로 이미지 1장을 생성합니다.');
  const data = await request(references.length ? '/images/edits' : '/images/generations', {
    model: MUSE_IMAGE_MODEL, prompt, n: 1, size: '1792x1024', response_format: 'b64_json', output_format: 'png',
    ...(references.length ? { images: references.map(image_url => ({ image_url })) } : {}),
  }, { ...options, timeoutMs: options.timeoutMs ?? 300000 });
  const base64 = data?.data?.[0]?.b64_json;
  if (typeof base64 !== 'string' || !base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new Error('MUSE_EMPTY_IMAGE: 이미지가 반환되지 않았습니다.');
  const buffer = Buffer.from(base64, 'base64');
  const format = buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? 'png'
    : buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255 ? 'jpeg'
    : buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP' ? 'webp' : '';
  if (!format) throw new Error('MUSE_INVALID_IMAGE: 이미지 형식을 확인하지 못했습니다.');
  return `data:image/${format};base64,${base64}`;
}
