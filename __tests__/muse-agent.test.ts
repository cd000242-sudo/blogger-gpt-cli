jest.mock('../src/env', () => ({ loadEnvFromFile: jest.fn(() => ({ MODEL_API_KEY: 'test-secret-key' })) }));
import { generateMuseText, generateMuseImage, checkMuseConnection, getMuseApiKey } from '../src/core/muse/muse-client';
import { chooseTextModel } from '../src/core/final/engine-selection';
import { findTier } from '../src/core/llm/pricing';
const originalFetch = global.fetch, oldNoLive = process.env.NO_LIVE_LLM;
const fetchMock = jest.fn();
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFOsAAAAASUVORK5CYII=';
const answer = { status: 'completed', output: [{ type: 'reasoning', summary: 'internal' }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '<article>한국어 글</article>' }] }] };
beforeEach(() => { jest.clearAllMocks(); delete process.env.NO_LIVE_LLM; global.fetch = fetchMock; fetchMock.mockResolvedValue({ ok: true, json: async () => answer }); });
afterAll(() => { global.fetch = originalFetch; if (oldNoLive === undefined) delete process.env.NO_LIVE_LLM; else process.env.NO_LIVE_LLM = oldNoLive; });

test('Muse selection resolves to official Spark with priced Standard mode', () => {
 expect(chooseTextModel({ provider: 'muse', primaryGeminiTextModel: 'muse-agent' }).modelValue).toBe('muse-agent');
 expect(findTier('muse-agent')).toMatchObject({ provider: 'muse', modelId: 'muse-spark-1.3', costKrw: 43 });
});
test('text calls official endpoint once and returns only final assistant text', async () => {
 expect(await generateMuseText('주제에 맞게 작성')).toBe('<article>한국어 글</article>');
 expect(fetchMock).toHaveBeenCalledTimes(1);
 expect(fetchMock.mock.calls[0][0]).toBe('https://api.meta.ai/v1/responses');
 expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer test-secret-key');
 expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ model: 'muse-spark-1.3', input: '주제에 맞게 작성', store: false });
});
test('partial responses are rejected without retries', async () => {
 fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ...answer, status: 'incomplete' }) });
 await expect(generateMuseText('test')).rejects.toThrow('MUSE_INCOMPLETE'); expect(fetchMock).toHaveBeenCalledTimes(1);
});
test('image generation returns validated PNG data and requests exactly one image', async () => {
 fetchMock.mockResolvedValue({ ok: true, json: async () => ({ data: [{ b64_json: png }] }) });
 expect(await generateMuseImage('coffee')).toBe(`data:image/png;base64,${png}`);
 expect(fetchMock.mock.calls[0][0]).toBe('https://api.meta.ai/v1/images/generations');
 expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ model: 'muse-image-1.0', n: 1, output_format: 'png' });
});
test('reference images use the official edits endpoint', async () => {
 fetchMock.mockResolvedValue({ ok: true, json: async () => ({ data: [{ b64_json: png }] }) });
 await generateMuseImage('coffee', { referenceImages: [`data:image/png;base64,${png}`] });
 expect(fetchMock.mock.calls[0][0]).toBe('https://api.meta.ai/v1/images/edits');
 expect(JSON.parse(fetchMock.mock.calls[0][1].body).images).toEqual([{ image_url: `data:image/png;base64,${png}` }]);
});
test('authentication can pass while generation needs a payment method', async () => {
 fetchMock.mockResolvedValue({ ok: false, status: 402 });
 await expect(generateMuseText('test')).rejects.toThrow(/402.*결제.*dev.meta.ai\/billing/);
 await expect(generateMuseImage('test')).rejects.toThrow(/402.*결제.*dev.meta.ai\/billing/);
 expect(fetchMock).toHaveBeenCalledTimes(2);
});
test.each([401,403,429,500])('HTTP %s stops after one request and hides provider details', async (status) => {
 fetchMock.mockResolvedValue({ ok: false, status, json: async () => ({ error: { message: 'test-secret-key' } }) });
 await expect(generateMuseText('test')).rejects.toThrow(`HTTP ${status}`); expect(fetchMock).toHaveBeenCalledTimes(1);
});
test('network errors do not leak request data or keys', async () => {
 fetchMock.mockRejectedValue(new Error('test-secret-key')); await expect(generateMuseText('test')).rejects.toThrow('MUSE_NETWORK');
});
test('timeout aborts request without retry', async () => {
 fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))));
 await expect(generateMuseText('test', { timeoutMs: 5 })).rejects.toThrow('MUSE_TIMEOUT'); expect(fetchMock).toHaveBeenCalledTimes(1);
});
test('cancel before request prevents spending', async () => {
 await expect(generateMuseText('test', { isCanceled: () => true })).rejects.toMatchObject({ canceled: true }); expect(fetchMock).not.toHaveBeenCalled();
});
test('cancel during request aborts without retries', async () => {
 let canceled = false;
 fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => { canceled = true; init.signal.addEventListener('abort', () => reject(new Error('aborted'))); }));
 await expect(generateMuseText('test', { isCanceled: () => canceled })).rejects.toMatchObject({ canceled: true }); expect(fetchMock).toHaveBeenCalledTimes(1);
});
test('NO_LIVE_LLM prevents live calls', async () => {
 process.env.NO_LIVE_LLM = '1'; await expect(generateMuseText('test')).rejects.toThrow('NO_LIVE_LLM'); expect(fetchMock).not.toHaveBeenCalled();
});
test('connection checks models without generating text or images', async () => {
 fetchMock.mockResolvedValue({ ok: true, json: async () => ({ data: [{ id: 'muse-spark-1.3' }, { id: 'muse-image-1.0' }] }) });
 expect(await checkMuseConnection()).toEqual({ loggedIn: true, textReady: true, imageReady: true });
 expect(fetchMock.mock.calls[0][0]).toBe('https://api.meta.ai/v1/models'); expect(fetchMock.mock.calls[0][1].method).toBe('GET');
});
test('successful auth does not falsely promise unavailable image access', async () => {
 fetchMock.mockResolvedValue({ ok: true, json: async () => ({ data: [{ id: 'muse-spark-1.3' }] }) });
 expect(await checkMuseConnection()).toMatchObject({ loggedIn: true, textReady: true, imageReady: false });
});
test('missing key is reported without a request', async () => {
 expect(await checkMuseConnection('')).toMatchObject({ loggedIn: false, error: expect.stringContaining('MUSE_KEY_REQUIRED') }); expect(fetchMock).not.toHaveBeenCalled();
 expect(getMuseApiKey({ META_API_KEY: 'alternate' })).toBe('alternate');
});
test('malformed images are not reported as success', async () => {
 fetchMock.mockResolvedValue({ ok: true, json: async () => ({ data: [{ b64_json: 'bm90IGFuIGltYWdl' }] }) });
 await expect(generateMuseImage('coffee')).rejects.toThrow('MUSE_INVALID_IMAGE');
});

test('search sends official tool and passes only citation URLs to evidence validation', async () => {
 const onEvidence = jest.fn();
 fetchMock.mockResolvedValue({ ok: true, json: async () => ({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '검증 내용', annotations: [{ type: 'url_citation', url: 'https://example.com/source' }, { type: 'url_citation', url: 'javascript:alert(1)' }] }] }] }) });
 expect(await generateMuseText('verify', { webSearch: true, onEvidence })).toBe('검증 내용');
 expect(JSON.parse(fetchMock.mock.calls[0][1].body).tools).toEqual([{ type: 'web_search' }]);
 expect(onEvidence).toHaveBeenCalledWith(['https://example.com/source']);
});
test('search without citations cannot pass as verified evidence', async () => {
 await expect(generateMuseText('verify', { webSearch: true })).rejects.toThrow('MUSE_NO_EVIDENCE');
});
