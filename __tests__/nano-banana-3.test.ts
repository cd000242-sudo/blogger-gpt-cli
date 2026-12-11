jest.mock('../src/core/final/gemini-engine', () => ({
  callGeminiWithRetry: jest.fn(async () => 'A sunlit Korean cafe with fresh coffee on a wooden table'),
}));
const mockGenerate = jest.fn();
const mockModel = jest.fn(() => ({ generateContent: mockGenerate }));
jest.mock('@google/generative-ai', () => ({
  GoogleGenerativeAI: jest.fn(() => ({ getGenerativeModel: mockModel })),
}));
import { makeNanoBananaProThumbnail } from '../src/thumbnail';
import fs from 'node:fs';
import path from 'node:path';

beforeEach(() => {
  jest.clearAllMocks();
  mockGenerate.mockResolvedValue({ response: { candidates: [{ content: { parts: [
    { thought: true, inlineData: { mimeType: 'image/png', data: 'DRAFT' } },
    { inlineData: { mimeType: 'image/png', data: 'FINAL' } },
  ] } }] } });
});

test.each([false, true])('Nano Banana 3 sends exact model, 1K canvas and text preference=%s', async noTextOverlay => {
  const ref = Buffer.from('x'.repeat(300)).toString('base64');
  const result = await makeNanoBananaProThumbnail('겨울 커피', 'coffee', {
    apiKey: 'test-key', modelId: 'gemini-nano-banana-3', isThumbnail: true,
    aspectRatio: '16:9', noTextOverlay, referenceImages: [`data:image/png;base64,${ref}`],
  });
  expect(result).toEqual({ ok: true, dataUrl: 'data:image/png;base64,FINAL' });
  expect(mockModel).toHaveBeenCalledWith(expect.objectContaining({
    model: 'gemini-nano-banana-3', generationConfig: expect.objectContaining({ imageConfig: { aspectRatio: '16:9', imageSize: '1K' } }),
  }));
  const parts = mockGenerate.mock.calls[0][0];
  expect(parts[0]).toEqual({ inlineData: { mimeType: 'image/png', data: ref } });
  expect(parts[1]).toContain(noTextOverlay ? 'NO TEXT: ABSOLUTELY NO' : '"겨울 커피"');
  expect(mockGenerate).toHaveBeenCalledTimes(1);
});

test('all HTML engine selectors offering Nano Banana 2 also offer 3 without changing saved defaults', () => {
  const html = fs.readFileSync(path.join(__dirname, '../electron/ui/index.html'), 'utf8');
  const selectors = html.match(/<select\b[\s\S]*?<\/select>/g) || [];
  const relevant = selectors.filter(s => s.includes('value="nanobanana2"'));
  expect(relevant.length).toBeGreaterThan(5);
  relevant.forEach(s => expect(s).toContain('value="nanobanana3"'));
  expect(html).not.toContain('value="nanobanana3" selected');
});

test('free-tier image quota zero stops without repeated paid calls or model downgrade', async () => {
  mockGenerate.mockRejectedValue(new Error('429 RESOURCE_EXHAUSTED: check your plan and billing details; generate_content_free_tier_requests, limit: 0'));
  const result = await makeNanoBananaProThumbnail('coffee', 'coffee', { apiKey: 'test-key', modelId: 'gemini-nano-banana-3' });
  expect(result).toMatchObject({ ok: false, error: expect.stringContaining('BILLING_REQUIRED') });
  expect(mockGenerate).toHaveBeenCalledTimes(1);
  expect(mockModel).toHaveBeenCalledTimes(1);
});
