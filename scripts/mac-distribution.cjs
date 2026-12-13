const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { appDirFor } = require('./mac-sharp-binaries.js');
const yaml = require('js-yaml');

function signingMode(args, env) {
  if (args.includes('--unsigned')) {
    if (args.includes('--publish') || args.includes('--adhoc')) throw Error('Unsigned packages are local tests only');
    return 'unsigned';
  }
  if (args.includes('--adhoc')) return 'adhoc';
  const missing = ['CSC_LINK','CSC_KEY_PASSWORD','APPLE_ID','APPLE_APP_SPECIFIC_PASSWORD','APPLE_TEAM_ID']
    .filter(name => !env[name]?.trim());
  if (missing.length) throw Error('Developer ID configuration missing: ' + missing.join(', ') + '. For a local signature use --adhoc.');
  return 'developer-id';
}

function run(bin, args, optional = false) {
  const r = spawnSync(bin,args,{encoding:'utf8',timeout:300000});
  if (r.error) throw r.error;
  const output = (r.stdout + r.stderr).trim();
  if (r.status !== 0 && !optional) throw Error(bin + ' failed: ' + output);
  return {ok:r.status === 0,output};
}

function verifySignature(file, mode, app) {
  run('codesign',['--verify','--strict',...(app ? ['--deep'] : []),'--verbose=2',file]);
  const details = run('codesign',['--display','--verbose=4',file]).output;
  if (app && !/flags=.*runtime/.test(details)) throw Error('Hardened runtime missing: ' + file);
  if (mode === 'developer-id') {
    if (!details.includes('Authority=Developer ID Application:') ||
      !details.includes('TeamIdentifier=' + process.env.APPLE_TEAM_ID)) throw Error('Unexpected signing identity: ' + file);
    run('xcrun',['stapler','validate',file]);
  } else if (!details.includes('Signature=adhoc')) throw Error('Expected an ad-hoc signature: ' + file);
  const assessment = run('spctl',['--assess','--verbose=4',...(app
    ? ['--type','execute'] : ['--type','open','--context','context:primary-signature']),file],mode === 'adhoc');
  console.log('codesign OK:',path.basename(file), 'Gatekeeper:',assessment.ok ? 'accepted' : 'not accepted',assessment.output);
}

async function sha512(file) {
  const hash = crypto.createHash('sha512');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('base64');
}

async function finishMacBuild({mode, arch, output, productName, prefix, version, publish}) {
  const manifest = path.join(output,'latest-mac.yml');
  const meta = yaml.load(fs.readFileSync(manifest,'utf8'));
  const cpus = arch === 'both' ? ['arm64','x64'] : [arch];
  if (meta.version !== version || meta.files.length !== cpus.length * 2) throw Error('Incomplete or stale macOS update manifest');
  const files = [];
  for (const cpu of cpus) {
    const app = appDirFor(output,productName,cpu);
    verifySignature(app,mode,true);
    const name = prefix + '-' + version + '-' + cpu;
    const dmg = path.join(output,name + '.dmg');
    if (mode === 'developer-id') {
      // electron-builder already notarized and stapled the app inside the disk image.
      await require('@electron/notarize').notarize({ appPath:dmg, appleId:process.env.APPLE_ID,
        appleIdPassword:process.env.APPLE_APP_SPECIFIC_PASSWORD, teamId:process.env.APPLE_TEAM_ID });
    } else {
      run('codesign',['--force','--sign','-','--timestamp=none',dmg]);
    }
    verifySignature(dmg,mode,false);
    run('hdiutil',['verify',dmg]);
    const mount = fs.mkdtempSync(path.join(os.tmpdir(),'orbit-dmg-'));
    run('hdiutil',['attach','-readonly','-nobrowse','-mountpoint',mount,dmg]);
    try {
      const packaged = path.join(mount,path.basename(app));
      verifySignature(packaged,mode,true);
      if (cpu === process.arch || cpu === 'universal') {
        const exe = path.join(packaged,'Contents','MacOS',productName);
        const launch = spawnSync(exe,['--user-data-dir=' + fs.mkdtempSync(path.join(os.tmpdir(),'orbit-smoke-'))],
          {timeout:60000,encoding:'utf8',env:{...process.env,ORBIT_MAC_SMOKE:'1'}});
        if (launch.status !== 0 || !launch.stdout.includes('ORBIT_LOGIN_LOADED')) {
          throw Error('Packaged app did not load the login window: ' + (launch.error?.message || launch.stderr?.slice(-500)));
        }
        console.log('Packaged login window loaded on',process.arch);
      }
    } finally {
      run('hdiutil',['detach',mount]);
      if (fs.existsSync(mount)) fs.rmdirSync(mount);
    }
    // Stapling and ad-hoc signing both modify DMG bytes after electron-builder exits.
    const {executeAppBuilderAsJson} = require('app-builder-lib/out/util/appBuilder');
    await executeAppBuilderAsJson(['blockmap','--input',dmg,'--output',dmg+'.blockmap']);
    for (const ext of ['.zip','.dmg']) {
      const url = name + ext;
      const file = path.join(output,url);
      const item = meta.files.find(entry => entry.url === url);
      if (!item || !fs.statSync(file+'.blockmap').size) throw Error('Missing update entry: ' + url);
      const digest = await sha512(file);
      if (ext === '.zip' && item.sha512 !== digest) throw Error('ZIP digest mismatch: ' + file);
      item.sha512 = digest;
      item.size = fs.statSync(file).size;
      if (meta.path === url) meta.sha512 = digest;
      files.push(file,file+'.blockmap');
    }
  }
  if (!meta.files.some(item => item.url === meta.path)) throw Error('Missing primary update asset');
  fs.writeFileSync(manifest,yaml.dump(meta,{lineWidth:-1}));
  if (publish) {
    const tag = 'v'+version;
    if (run('git',['rev-parse','HEAD']).output !== run('git',['rev-parse',tag+'^{commit}']).output) throw Error('Wrong release tag');
    run('gh',['release','upload',tag,...files]);
    run('gh',['release','upload',tag,manifest]);
  }
}

module.exports = {signingMode,finishMacBuild};
