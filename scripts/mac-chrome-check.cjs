// Smoke test on an ephemeral macOS CI runner. Keep Chrome's original download
// and its attributes. Never dismiss or override a Gatekeeper prompt.
const { chromium } = require('playwright');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { version, build } = require('../package.json');

function check(bin, args, timeout = 60000) {
  const result = spawnSync(bin, args, { encoding:'utf8', timeout, killSignal:'SIGKILL' });
  if (result.status !== 0) throw Error(bin + ': ' + (result.error?.message || result.stderr || result.status));
  return result.stdout.trim();
}

async function download(src, dir) {
  const name = path.basename(src);
  const size = fs.statSync(src).size;
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html');
      return res.end('<a href="/' + name + '">Download Orbit</a>');
    }
    if (req.url !== '/' + name) return res.writeHead(404).end();
    res.writeHead(200, {
      'Content-Length': size, 'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="' + name + '"'
    });
    fs.createReadStream(src).pipe(res);
  });
  const profile = path.join(dir, 'profile');
  fs.mkdirSync(path.join(profile, 'Default'), {recursive:true});
  fs.writeFileSync(path.join(profile,'Default','Preferences'),
    JSON.stringify({download:{default_directory:dir,prompt_for_download:false}}));
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {channel:'chrome',headless:false});
    const page = context.pages()[0] || await context.newPage();
    console.log('Chrome version', context.browser()?.version());
    const cdp = await context.newCDPSession(page);
    await cdp.send('Browser.setDownloadBehavior', {behavior:'default'});
    await page.goto('http://127.0.0.1:' + server.address().port);
    await page.getByRole('link').click();
    const file = path.join(dir, name);
    for (let i = 0; i < 120; i++) {
      if (fs.existsSync(file) && fs.statSync(file).size === size) return file;
      await delay(500);
    }
    throw Error('Chrome download did not finish in the temporary profile');
  } finally {
    await context?.close();
    server.close();
  }
}

async function main() {
  if (process.platform !== 'darwin' || process.env.GITHUB_ACTIONS !== 'true') {
    throw Error('Use a disposable macOS Actions runner for this check');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-chrome-'));
  const src = path.resolve('release', 'LEADERNAM-Orbit-' + version + '-' + process.arch + '.dmg');
  const dmg = await download(src, dir);
  check('cmp', [src, dmg]);
  console.log('Chrome downloaded identical DMG', path.basename(dmg));
  console.log('DMG quarantine', check('xattr', ['-p', 'com.apple.quarantine', dmg]));
  const mount = path.join(dir, 'mounted');
  fs.mkdirSync(mount);
  const appName = build.productName + '.app';
  const installed = path.join(dir, appName);
  check('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, dmg]);
  try {
    check('ditto', [path.join(mount, appName), installed]);
  } finally {
    check('hdiutil', ['detach', mount]);
  }
  check('codesign', ['--verify', '--deep', '--strict', installed]);
  console.log('App quarantine', check('xattr', ['-p', 'com.apple.quarantine', installed]));
  const log = path.join(dir, 'startup.log');
  check('open', ['-n', '-W', '--stdout', log, '--env', 'ORBIT_MAC_SMOKE=1',
    installed, '--args', '--user-data-dir=' + path.join(dir, 'data')], 45000);
  if (!fs.existsSync(log) || !fs.readFileSync(log,'utf8').includes('ORBIT_LOGIN_LOADED')) {
    throw Error('Login window was not confirmed via Launch Services');
  }
  console.log('Chrome download opened via Launch Services and loaded login', process.arch);
}

main().catch(err => {
  console.error('Chrome first launch unconfirmed:',err.message);
  process.exitCode = 1;
});
