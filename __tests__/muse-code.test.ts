import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { museContext, museEnv, subscriptionStatus, executionArgs, readGeneratedImage } from '../src/core/muse/muse-code';

test('article context omits application settings, credentials and image blobs', () => {
  const context = museContext({
    keyword: 'spring', userRequest: 'short', contentMode: 'guide', openaiKey: 'secret',
    publishing: { id: 'hidden' }, customThumbnail: 'data:image/png;base64,xxxx',
    keywords: [{keyword: 'news', geminiKey: 'secret', token: 'secret'}],
  });
  expect(JSON.parse(context)).toEqual({
    keyword: 'spring', userRequest: 'short', contentMode: 'guide', keywords: [{keyword: 'news'}],
  });
});

test('subscription subprocess has no inherited API key or alternate endpoint', () => {
  const env = museEnv({PATH:'test',META_API_KEY:'x',MODEL_API_KEY:'x',MUSE_AUTH_PATH:'x',OPENAI_API_KEY:'x',museApiKey:'x',MUSE_BASE_URL:'x'});
  expect(env).toEqual({PATH:'test',MUSE_NO_AUTO_UPDATE:'1',MUSE_LOGIN:'0',NO_COLOR:'1'});
});
test('API keys, unclear status and exhausted subscriptions cannot initiate paid calls', () => {
  expect(subscriptionStatus({schemaVersion:1,allowance:null,reason:'no_allowance'})).toMatchObject({ready:false,subscriptionRequired:true,authRequired:false});
  const data = {tier:'Pro',weekly:{usedPercent:50},window:{usedPercent:2}};
  expect(subscriptionStatus({schemaVersion:1, allowance:data})).toMatchObject({ready:true});
  expect(subscriptionStatus({schemaVersion:1, allowance:{...data,window:{used_percent:100}}})).toMatchObject({ready:false,quotaExceeded:true});
  for (const value of [{},null,{...data,tier:'pay_as_you_go'},{...data,weekly:null},{...data,window:{usedPercent:'0'}}]) {
    expect(()=>subscriptionStatus({schemaVersion:1,allowance:value})).toThrow();
  }
});
test('prompt file isolates arguments and no shell is enabled for either task', () => {
  const text = executionArgs({prompt:'private',web:true,schema:'schema.json'},[]);
  const image = executionArgs({prompt:'private',image:true},['reference-0.png']);
  expect(text).toContain('--disable-write');
  expect(text).toContain('--output-schema');
  expect(image).toContain('--image');
  expect(image).toContain('--disable-web-tools');
  for(const args of [text,image]){
    expect(args).toContain('--disable-shell');
    expect(args).not.toContain('--yolo');
    expect(args).not.toContain('private');
    expect(args[args.indexOf('--contributor-mode')+1]).toBe('off');
  }
});
test('only a valid fresh rendered image is accepted, never the input attachment or text',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'orbit-mc-test-'));
  try {
    const valid=await sharp({create:{width:512,height:320,channels:3,background:'white'}}).webp().toBuffer();
    fs.writeFileSync(path.join(dir,'reference-0.webp'),valid);
    await expect(readGeneratedImage(dir)).rejects.toThrow();
    fs.writeFileSync(path.join(dir,'orbit.webp'),'invalid');
    await expect(readGeneratedImage(dir)).rejects.toThrow();
    fs.writeFileSync(path.join(dir,'orbit.webp'),valid);
    await expect(readGeneratedImage(dir)).resolves.toMatch(/^data:image\/png;base64,iVBOR/);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
