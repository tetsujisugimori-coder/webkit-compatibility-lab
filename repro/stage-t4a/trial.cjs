'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {fork} = require('node:child_process');
const {createHash, randomUUID} = require('node:crypto');

const controls = {page: 'page.close', context: 'context.close', browser: 'browser.disconnected'};
const scenarios = new Set(['normal', 'missing', 'late', 'reversed', 'interrupted']);
const MAX_ROWS = 64;
const MAX_ROW_BYTES = 8192;

function classify(rows, expected) {
  const find = (event) => rows.filter((row) => row.source === 'runner' && row.event === event);
  const [request] = find('close.request');
  const [delivered] = find(expected);
  const [done] = find('close.done');
  const [finished] = find('runner.finished');
  const failures = find('runner.error');
  const losses = rows.filter((row) => row.source === 'supervisor' && ['deadline', 'input.loss', 'child.error'].includes(row.event));
  const exits = rows.filter((row) => row.source === 'supervisor' && row.event === 'child.close');
  const [exited] = exits;
  const runnerRows = rows.filter((row) => row.source === 'runner');
  const monotonic = runnerRows.every((row, index) => Number.isSafeInteger(row.tick) && row.tick >= 0 &&
    (index === 0 || row.tick >= runnerRows[index - 1].tick));
  const cleanExit = exits.length === 1 && rows.at(-1) === exited && exited.code === 0 && exited.signal === null;
  const unique = [find('close.request'), find('close.done'), find(expected), find('runner.finished')].every((hits) => hits.length <= 1);
  let status;
  if (!cleanExit || !monotonic || (failures.length || find('page.crash').length) || losses.length || !unique || !request || !done || !finished || finished.tick < done.tick || rows.findLast((row) => row.source === 'runner') !== finished) status = 'PARTIAL';
  else if (done.tick <= request.tick) status = 'UNKNOWN';
  else if (!delivered) status = 'MISSING';
  else if (delivered.tick < request.tick) status = 'REVERSED';
  else if (delivered.tick === request.tick || delivered.tick === done.tick) status = 'UNKNOWN';
  else if (delivered.tick > done.tick) status = 'LATE';
  else status = 'ON_TIME';
  return {status, cause: 'UNKNOWN'};
}

async function run(mode, engineOrScenario, target, output, {deadlineMs = 30_000} = {}) {
  if (!Object.hasOwn(controls, target) || !output ||
      (mode === 'synthetic' ? !scenarios.has(engineOrScenario) :
        mode !== 'control' || !['chromium', 'webkit'].includes(engineOrScenario))) {
    throw new TypeError('expected synthetic <scenario> or control <engine>, then <target> <new-output-directory>');
  }
  const fingerprint = mode === 'control' ? require('./environment.cjs').assertBaseline() : null;
  fs.mkdirSync(output, {mode: 0o700});
  const eventPath = path.join(output, 'events.jsonl');
  const file = fs.openSync(eventPath, 'wx', 0o600);
  const rows = [];
  const runId = randomUUID();
  let runnerSequence = 0;
  let previousTick = -1;
  let rejecting = false;
  let timer;
  let child;
  let failure;
  function append(source, event, fields = {}) {
    const row = {runId, sequence: rows.length + 1, seenNs: process.hrtime.bigint().toString(), source, event, ...fields};
    const bytes = Buffer.from(JSON.stringify(row) + '\n');
    if (bytes.length > MAX_ROW_BYTES) throw new Error('oversized event');
    let offset = 0;
    while (offset < bytes.length) {
      const written = fs.writeSync(file, bytes, offset);
      if (written <= 0) throw new Error('short journal write');
      offset += written;
    }
    fs.fdatasyncSync(file);
    rows.push(row);
  }
  function terminate() {
    if (!child.pid) return;
    if (process.platform === 'win32') { child.kill('SIGKILL'); return; }
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  function stop(event, code) {
    append('supervisor', event, {code});
    terminate();
  }
  try {
    append('supervisor', 'trial.begin', {mode, engineOrScenario, target, platform: process.platform, node: process.version, fingerprint});
    child = fork(path.join(__dirname, 'worker.cjs'), [mode, engineOrScenario, target], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: [],
      detached: process.platform !== 'win32',
    });
    append('supervisor', 'child.spawn', {pid: child.pid ?? null});
    child.on('message', (message) => {
      if (rejecting || failure) return;
      try {
        if (runnerSequence >= MAX_ROWS || !message || !Number.isSafeInteger(message.tick) ||
            message.tick < previousTick || message.sequence !== runnerSequence + 1 ||
            !['close.request', 'close.done', 'page.crash', 'runner.error', 'runner.finished', ...Object.values(controls)].includes(message.event)) {
          rejecting = true;
          stop('input.loss', 'INVALID_OR_EXCESS_EVENTS');
          return;
        }
        previousTick = message.tick;
        runnerSequence++;
        append('runner', message.event, {tick: message.tick, runnerSequence});
      } catch (error) {
        failure = error;
        terminate();
      }
    });
    child.on('error', (error) => {
      try { append('supervisor', 'child.error', {code: error.code ?? 'UNKNOWN'}); }
      catch (writeError) { failure = writeError; }
    });
    const closed = new Promise((resolve) => child.once('close', (...result) => resolve(result)));
    timer = setTimeout(() => {
      try { stop('deadline', 'RUNNER_TIMEOUT'); }
      catch (error) { failure = error; terminate(); }
    }, deadlineMs);
    const [code, signal] = await closed;
    if (failure) throw failure;
    append('supervisor', 'child.close', {code, signal});
  } finally {
    clearTimeout(timer);
    fs.closeSync(file);
  }
  const original = fs.readFileSync(eventPath);
  const verdict = classify(rows, controls[target]);
  if (mode === 'control' && verdict.status === 'MISSING') verdict.status = 'NOT_OBSERVED_WITHIN_WINDOW';
  const receipt = {
    runId, mode, engineOrScenario, target, rows: rows.length,
    bytes: original.length, sha256: createHash('sha256').update(original).digest('hex'), verdict,
  };
  const receiptFile = fs.openSync(path.join(output, 'receipt.json'), 'wx', 0o600);
  try {
    fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + '\n');
    fs.fdatasyncSync(receiptFile);
  } finally { fs.closeSync(receiptFile); }
  return receipt;
}

if (require.main === module) {
  run(...process.argv.slice(2)).then((result) => {
    console.log(JSON.stringify(result));
    if (result.verdict.status !== 'ON_TIME') process.exitCode = 1;
  }, (error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
module.exports = {classify, run};
