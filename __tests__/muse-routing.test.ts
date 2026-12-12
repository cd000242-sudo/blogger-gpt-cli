jest.mock('../src/core/muse/muse-client', () => ({ generateMuseText: jest.fn() }));
import { generateMuseText } from '../src/core/muse/muse-client';
import { callGeminiWithRetry, callGeminiWithGrounding } from '../src/core/final/gemini-engine';
const oldModel = process.env.PRIMARY_TEXT_MODEL, oldNoLive = process.env.NO_LIVE_LLM;
beforeEach(() => { jest.clearAllMocks(); process.env.PRIMARY_TEXT_MODEL = 'muse-agent'; delete process.env.NO_LIVE_LLM; });
afterAll(() => {
 if (oldModel === undefined) delete process.env.PRIMARY_TEXT_MODEL; else process.env.PRIMARY_TEXT_MODEL = oldModel;
 if (oldNoLive === undefined) delete process.env.NO_LIVE_LLM; else process.env.NO_LIVE_LLM = oldNoLive;
});
test('article and editor generation call Muse once even when a retry count was supplied', async () => {
 (generateMuseText as jest.Mock).mockRejectedValue(new Error('Muse API HTTP 429'));
 await expect(callGeminiWithRetry('글', 3)).rejects.toThrow('HTTP 429');
 expect(generateMuseText).toHaveBeenCalledTimes(1);
});
test('required grounding stays with Muse and exposes citation evidence', async () => {
 const evidence = jest.fn();
 (generateMuseText as jest.Mock).mockImplementation(async (_prompt, options) => { options.onEvidence(['https://example.com/official']); return '검증 결과'; });
 expect(await callGeminiWithGrounding('확인', 3, true, evidence)).toBe('검증 결과');
 expect(generateMuseText).toHaveBeenCalledWith('확인', expect.objectContaining({ webSearch: true }));
 expect(evidence).toHaveBeenCalledWith(['https://example.com/official']);
});
