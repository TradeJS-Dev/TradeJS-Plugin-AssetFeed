import { execFile, execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

// The packed CLI runs in a separate process with the Project's public peers.
test('packed collector checks access, syncs through TradeJS and resumes without another HTTP request', async (t) => {
  const plugin = resolve(import.meta.dirname, '..');
  const root = mkdtempSync(join(tmpdir(), 'tradejs-assetfeed-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archive = join(root, 'assetfeed.tgz');
  execFileSync('yarn', ['pack', '-o', archive], {
    cwd: plugin,
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  const scope = join(root, 'node_modules', '@tradejs');
  const installed = join(scope, 'plugin-assetfeed');
  mkdirSync(installed, { recursive: true });
  execFileSync('tar', [
    '-xzf',
    archive,
    '--strip-components=1',
    '-C',
    installed,
  ]);
  for (const name of ['types', 'infra', 'node']) {
    symlinkSync(
      resolve('node_modules', '@tradejs', name),
      join(scope, name),
      'dir',
    );
  }
  writeFileSync(
    join(root, 'tradejs.config.cjs'),
    "module.exports={dataProviders:['@tradejs/plugin-assetfeed']}",
  );
  const entry = JSON.parse(
    readFileSync(join(installed, 'package.json'), 'utf8'),
  ).bin['tradejs-assetfeed'];
  const cli = join(installed, entry);
  const marker = join(root, 'requests');
  const contract = {
    symbol: 'ETHUSDT',
    baseCoin: 'ETH',
    quoteCoin: 'USDT',
    settleCoin: 'USDT',
    status: 'Trading',
    contractType: 'LinearPerpetual',
  };
  const instruments = [
    contract,
    { ...contract, symbol: 'OLDUSDT', baseCoin: 'OLD', status: 'Settled' },
  ];
  writeFileSync(join(root, 'instruments.json'), JSON.stringify(instruments));
  const fake = join(root, 'network.mjs');
  writeFileSync(
    fake,
    `
  import {appendFileSync} from 'node:fs';
  globalThis.fetch=async (url,{headers})=>{
    if(url.host==='api.bybit.com' && !headers.has('Authorization'))
      return Response.json({retCode:0,result:{list:${JSON.stringify(instruments)},nextPageCursor:''}});
    if(url.host!=='api.assetfeed.com' || headers.get('Authorization')!=='Bearer fixture-only')throw Error('wrong endpoint');
    appendFileSync('requests',url.pathname+'\\n');
    if(url.pathname.endsWith('search_cryptos'))return Response.json({success:true,data:[{symbol:'ETH',id:2,slug:'ethereum'}],meta:{has_more:false,next_cursor:null}});
    const day=86400000,today=Math.floor(Date.now()/day)*day;
    const series=Array.from({length:29},(_,i)=>({date:new Date(today-(2+i)*day).toISOString().slice(0,10),value:40}));
    return Response.json({success:true,data:{kind:'mentions',asset:{class:'crypto',identifier:'ethereum'},series}}, {headers:{'X-Quota-Remaining':'12'}});
  };`,
  );
  const env = {
    ...process.env,
    PROJECT_CWD: root,
    PGOPTIONS: '-c search_path=pg_temp',
    PG_POOL_MAX: '1',
    TRADEJS_DATA_ASSETFEED_API_KEY: 'fixture-only',
  };
  const args = ['--import', fake, cli];
  const options = ['--plan', 'free', '--maxRequests', '5'];
  const run = (...command) =>
    JSON.parse(
      execFileSync(process.execPath, [...args, ...command], {
        cwd: root,
        env,
        encoding: 'utf8',
        timeout: 15000,
      }),
    );
  assert.deepEqual(run('symbols'), ['ETHUSDT']);
  assert.deepEqual(run('symbols', '--instruments', 'instruments.json'), [
    'ETHUSDT',
  ]);
  const check = run('check', ...options, '--symbols', 'ETHUSDT');
  assert.equal(check.targetAvailable, true);
  assert.equal(check.slug, 'ethereum');
  assert.equal(check.limits['X-Quota-Remaining'], '12');
  const result = run('sync', ...options);
  assert.equal(result.complete, 1, JSON.stringify(result.status));
  assert.equal(result.charged, 2);
  const report = await new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [...args, 'watch', ...options, '--instruments', 'instruments.json'],
      { cwd: root, env, timeout: 15000, killSignal: 'SIGKILL' },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
    child.stdout.once('data', () => child.kill('SIGTERM'));
  });
  assert.equal(JSON.parse(report).complete, 1);
  assert.equal(run('sync', ...options, '--symbols', 'ETHUSDT').charged, 2);
  assert.equal(readFileSync(marker, 'utf8').trim().split('\n').length, 4);
  const dir = join(root, 'data', 'assetfeed');
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  assert.doesNotMatch(
    readFileSync(join(dir, files[0]), 'utf8'),
    /fixture-only/,
  );
});
