import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

test('HTTP decisions, reload recovery and concurrent admission', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'triad-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['server.mjs','roles.json','decision.mjs']) {
    await cp(new URL('../' + name, import.meta.url), join(dir, name));
  }
  const child = fork(join(dir, 'server.mjs'), [], {
    cwd: dir, silent: true, execArgv: ['--import', new URL('./support/mock-model.mjs', import.meta.url).href],
    env: { ...process.env, HOST:'127.0.0.1', PORT:'0', DEEPSEEK_API_KEY:'test', TRUST_PROXY:'0',
      PUBLIC_DAILY_LIMIT:'10', LOCAL_REQUEST_LIMIT:'4' },
  });
  t.after(() => child.kill());
  const lines = createInterface({input:child.stdout});
  const [banner] = await once(lines, 'line');
  const base = 'http://127.0.0.1:' + banner.match(/localhost:(\d+)/)[1];
  const health = async () => (await fetch(base + '/api/health')).json();
  const rolesFile = join(dir, 'roles.json');
  const roles = JSON.parse(await readFile(rolesFile));
  assert.equal((await health()).version, roles.version);
  for (const invalid of ['{', '{}']) {
    await writeFile(rolesFile, invalid);
    assert.equal((await health()).version, roles.version);
  }
  await writeFile(rolesFile, JSON.stringify({...roles, version:'recovered'}));
  assert.equal((await health()).version, 'recovered');

  const question = JSON.stringify({question:'我想参加朋友的聚餐。', isExample:true});
  // Send all headers first so admission must use current counters after body validation.
  const pending = Array.from({length:4}, () => {
    const req = request(base + '/api/decide', {method:'POST', headers:{'content-type':'application/json'}});
    const response = once(req, 'response').then(async ([res]) => {
      let body = '';
      for await (const chunk of res) body += chunk;
      return {status:res.statusCode, data:JSON.parse(body)};
    });
    req.write(question.slice(0, 1));
    return {req, response};
  });
  let started = 0;
  const screening = new Promise(resolve => child.on('message', () => { if (++started === 3) resolve(); }));
  for (const {req} of pending) req.end(question.slice(1));
  await screening;
  assert.equal((await Promise.race(pending.map(p => p.response))).status, 429);
  const moduleFile = join(dir, 'decision.mjs');
  const source = await readFile(moduleFile, 'utf8');
  await writeFile(moduleFile, source.replace('passed: yes >= 2', 'passed: true'));
  await health(); // Reload while the three decisions are paused inside screening.
  child.send('resume');
  const accepted = (await Promise.all(pending.map(p => p.response))).filter(r => r.status === 200);
  assert.equal(accepted.length, 3);
  for (const {data} of accepted) {
    assert.deepEqual(data.votes.map(v => v.yes), [false,false,true]);
    assert.equal(data.passed, false);
  }
  const decide = () => fetch(base + '/api/decide', {method:'POST',headers:{'content-type':'application/json'},body:question});
  const ready = once(child, 'message');
  const last = decide();
  await ready;
  child.send('resume');
  assert.equal((await (await last).json()).passed, true);
  assert.equal((await decide()).status, 429);
  assert.equal((await health()).publicRemaining, 6);
  const quota = await fetch(base + '/api/health', {headers:{'x-forwarded-for':'192.0.2.10'}});
  assert.equal((await quota.json()).publicRemaining, 6);

});

test('daily public quota survives process termination and rolls over by local date', {timeout:10000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'triad-quota-'));
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = once(child,'exit');
      child.kill();
      await exit;
    }
    await rm(dir,{recursive:true,force:true});
  });
  for (const name of ['server.mjs','roles.json','decision.mjs']) {
    await cp(new URL('../' + name, import.meta.url), join(dir,name));
  }
  async function start() {
    child = fork(join(dir,'server.mjs'),[],{
      cwd:dir, silent:true, execArgv:['--import',new URL('./support/mock-model.mjs',import.meta.url).href],
      env:{...process.env,HOST:'127.0.0.1',PORT:'0',DEEPSEEK_API_KEY:'test',PUBLIC_DAILY_LIMIT:'1',LOCAL_REQUEST_LIMIT:'12'},
    });
    const [banner] = await once(createInterface({input:child.stdout}),'line');
    return 'http://127.0.0.1:' + banner.match(/localhost:(\d+)/)[1];
  }
  let base = await start();
  const submit = (extra = {}) => fetch(base + '/api/decide',{
    method:'POST', headers:{'content-type':'application/json'},
    body:JSON.stringify({question:'我想参加聚餐。',isExample:true,...extra}),
  });
  const health = () => fetch(base + '/api/health');
  const started = once(child,'message');
  const interrupted = submit().catch(() => null);
  await started;
  const exit = once(child,'exit');
  child.kill('SIGKILL');
  await exit;
  await interrupted;
  base = await start();
  assert.equal((await (await health()).json()).publicRemaining,0);
  assert.equal((await (await submit()).json()).code,'public_limit_reached');
  child.on('message', () => child.send('resume'));
  assert.equal((await submit({provider:'deepseek',apiKey:'test-private'})).status,200);
  const file = join(dir,'data','public-quota.json');
  const saved = JSON.parse(await readFile(file,'utf8'));
  await writeFile(file,JSON.stringify({...saved,day:'2000-1-1'}));
  assert.equal((await (await health()).json()).publicRemaining,1);
  const failed = await submit({question:'模拟上游繁忙'});
  assert.equal(failed.status,429);
  const error = await failed.json();
  assert.equal(error.code,'upstream_rate_limited');
  assert.equal(error.publicRemaining,0);
  assert.equal(error.publicDailyLimit,1);
  await writeFile(file,'{');
  assert.equal((await health()).status,503);
  assert.equal((await submit()).status,503);
  assert.equal(await readFile(file,'utf8'),'{');
});

test('split UTF-8 submissions preserve all three role inputs during history rotation', {timeout:10000}, async t => {
  const dir = await mkdtemp(join(tmpdir(),'triad-history-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  for (const name of ['server.mjs','roles.json','decision.mjs']) {
    await cp(new URL('../' + name, import.meta.url), join(dir,name));
  }
  const file = join(dir,'data','question-history.txt');
  await mkdir(join(dir,'data'));
  const oldRow = '2026-01-01T00:00:00Z\told-session-00001\t' + '旧'.repeat(300) + '\n';
  const seedRows = Math.floor(512 * 1024 / Buffer.byteLength(oldRow));
  await writeFile(file, oldRow.repeat(seedRows) + 'x'.repeat(512 * 1024 - seedRows * Buffer.byteLength(oldRow)) + '\n');
  const child = fork(join(dir,'server.mjs'),[],{
    cwd:dir,silent:true,execArgv:['--import',new URL('./support/mock-model.mjs',import.meta.url).href],
    env:{...process.env,HOST:'127.0.0.1',PORT:'0',DEEPSEEK_API_KEY:'test',PUBLIC_DAILY_LIMIT:'10',TYPESAFE_API_KEY:'test-jev',JEV_MODEL:'jev-1.13.0',TRIAD_TEST_TRACE:'1'},
  });
  t.after(() => child.kill());
  const [banner] = await once(createInterface({input:child.stdout}),'line');
  const base = 'http://127.0.0.1:' + banner.match(/localhost:(\d+)/)[1];
  const session = 'test-session-00001';
  const observed = [];
  child.on('message', vote => observed.push(vote));
  const questions = ['', '，', ', '].map(mark => '我决定不买电脑' + mark + '但朋友觉得我应该买。');
  await Promise.all(questions.map(async (question, index) => {
    const body = Buffer.from(JSON.stringify({question,historySession:session,provider:index === 1 ? 'jev' : 'deepseek'}));
    const req = request(base + '/api/decide',{method:'POST',headers:{'content-type':'application/json'}});
    const response = once(req,'response');
    if (index > 0) {
      const cut = body.indexOf(Buffer.from('不')) + index;
      req.write(body.subarray(0,cut));
      await new Promise(resolve => setTimeout(resolve,40));
      req.end(body.subarray(cut));
    } else req.end(body);
    const [res] = await response;
    res.resume();
    assert.equal(res.statusCode,200);
  }));
  const history = await (await fetch(base + '/api/history?session='+session)).json();
  assert.deepEqual(history.entries.map(row=>row.question).sort(), [...questions].sort());
  assert.ok((await readFile(file,'utf8')).trimEnd().split('\n').length <= 502);
  const health = await (await fetch(base + '/api/health')).json();
  assert.deepEqual(health.providers,{deepseek:true,jev:true});
  assert.equal(health.publicRemaining,7);
  for (const [index, question] of questions.entries()) {
    const votes = observed.filter(v => v.original === question && v.proposal === '决定不买电脑');
    assert.ok(votes.every(v => v.provider === (index === 1 ? 'jev' : 'deepseek')));
    assert.deepEqual(votes.map(v=>v.role).sort(), ['guardian','rational','self']);
  }
});
