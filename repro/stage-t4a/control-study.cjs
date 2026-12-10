'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {createHash, randomUUID} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const {describe, readEvidenceFile} = require('./evidence-contract.cjs');
const {captureSnapshot, checkoutRevision, issuer} = require('./execution-source.cjs');

function rows(file) {
  return fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(JSON.parse);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, data) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n');
    fs.fdatasyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

async function awaitReadiness(file, finished) {
  for (;;) {
    if (finished()) throw new Error('guard exited before readiness');
    try {
      if (rows(file).some((event) => event.event === 'observation.ready')) return;
    } catch (error) {
      // The producer can still be creating the first file or appending the last row.
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    await delay(10);
  }
}

function originalProcessExists({pid, startTicks}) {
  try {
    const status = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = status.slice(status.lastIndexOf(')') + 2).trim().split(/ +/);
    return fields[19] === startTicks;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return false;
    throw error;
  }
}

async function runTrial(guard, output, {mode, engine, target, trialId}, runtimeReference) {
  const trial = path.join(output, 'trial');
  const logPath = path.join(trial, 'events.jsonl');
  const guardPath = path.join(output, 'guard.jsonl');
  const before = captureSnapshot(guard);
  const launcherLog = fs.openSync(output + '.console.log', 'wx', 0o600);
  let result;
  const proc = spawn(guard, [output, '16000', process.execPath, path.join(__dirname, 'trial.cjs'), mode, engine, target, trial], {
    env: {...process.env, T4A_RUNTIME_REFERENCE: runtimeReference ?? '', T4A_TRIAL_ID: trialId},
    stdio: ['ignore', launcherLog, launcherLog],
  });
  const exited = new Promise((resolve, reject) => {
    proc.once('error', reject);
    proc.once('close', (code, signal) => {
      result = {code, signal};
      resolve(result);
    });
  });
  try {
    if (mode === 'cancel' || mode === 'observer-loss') {
      await Promise.race([awaitReadiness(logPath, () => result), exited]);
      if (result) throw new Error('no live observer to interrupt');
      assert.equal(proc.kill(mode === 'cancel' ? 'SIGTERM' : 'SIGUSR1'), true);
    }
    await exited;
  } finally {
    fs.closeSync(launcherLog);
  }
  writeJson(path.join(output, 'guard-receipt.json'), {
    schema: 1, trialId, guardPid: proc.pid,
    guard: describe(readEvidenceFile(guardPath)), observer: describe(readEvidenceFile(logPath)),
    exitCode: result.code, signal: result.signal,
    acquisition: {schema: 1, issuer, executionId: trialId, before, after: captureSnapshot(guard),
      observerRecorder: {observationSchema: 1, guardJournalSchema: 1,
        observer: before.workspace['trial.cjs'], recorder: before.workspace['observation.cjs']}},
  });
  syncDirectory(output);
  const evidence = rows(logPath);
  const guardEvidence = rows(guardPath);
  const terminal = guardEvidence.filter(({event}) => event === 'scope.empty');
  const starts = guardEvidence.filter(({event}) => event === 'observer.begin');
  const stops = guardEvidence.filter(({event}) => event === 'observer.exit');
  assert.equal(terminal.length, 1);
  assert.equal(guardEvidence.at(-1), terminal[0]);
  assert.equal(starts.length, 1);
  assert.equal(stops.length, 1);
  assert.equal(starts[0].pid, stops[0].pid);
  assert.equal(evidence[0].pid, starts[0].pid);
  assert.equal(result.signal, null);
  assert.equal(guardEvidence.some(({event}) => /error|timeout|deadline/.test(event)), false);
  assert.equal(evidence.filter(({event}) => event === 'observation.ready').length, 1);

  const runtime = readJson(path.join(trial, 'runtime.json'));
  const worker = evidence.find(({event}) => event === 'child.spawn');
  const realBrowser = runtime.inventory.processes.filter(({executable}) => /\/chrome-headless-shell$|\/MiniBrowser$/.test(executable));
  assert(realBrowser.some(({pid, group}) => pid !== worker.pid && group !== worker.pid));
  const remaining = runtime.inventory.processes.filter(originalProcessExists);
  assert.deepEqual(remaining, []);
  const receiptFile = path.join(trial, 'receipt.json');
  const receipt = fs.existsSync(receiptFile) ? readJson(receiptFile) : null;
  if (receipt) {
    const original = fs.readFileSync(logPath);
    assert.equal(receipt.rows, evidence.length);
    assert.equal(receipt.bytes, original.length);
    assert.equal(receipt.sha256, createHash('sha256').update(original).digest('hex'));
  }
  const adopted = guardEvidence.filter(({event}) => event === 'adopted.exit');
  const has = (event) => evidence.some((row) => row.event === event);
  if (mode === 'control' || mode === 'calibration') {
    assert.equal(result.code, 0);
    assert.equal(stops[0].value, 0);
    assert.equal(receipt.verdict.status, 'ON_TIME');
    assert.notEqual(receipt.closeReceiveNs, null);
    assert.equal(has('page.crash'), false);
  } else if (mode === 'observer-loss') {
    assert.equal(result.code, 137);
    assert.equal(stops[0].value, -9);
    assert.equal(guardEvidence.filter(({event, pid}) => event === 'observer.force_fixture' && pid === starts[0].pid).length, 1);
    assert.equal(receipt, null);
    assert(adopted.some(({pid}) => pid === worker.pid));
  } else {
    assert.equal(result.code, 1);
    assert.equal(stops[0].value, 1);
    assert.equal(receipt.verdict.status, 'PARTIAL');
    assert.equal(has(mode === 'cancel' ? 'external.cancel' : 'observer.channel_lost'), true);
    assert.equal(guardEvidence.some(({event}) => event === 'external.cancel'), mode === 'cancel');
  }
  if (mode !== 'calibration') assert.match(runtime.localReferenceSha256, /^[0-9a-f]{64}$/);
  return {engine, target, mode, trialId, directory: path.basename(output), guardExit: result.code, adopted: adopted.length,
    observerExit: stops[0].value, remainingObservedIdentities: remaining.length, browserExitCause: 'UNKNOWN',
    verdict: receipt?.verdict.status ?? 'OBSERVATION_INTERRUPTED',
    closeReceiveNs: receipt?.closeReceiveNs ?? null};
}

function distribution(values) {
  const ordered = [...values].sort((a, b) => a - b);
  const nearest = (fraction) => ordered[Math.ceil(ordered.length * fraction) - 1];
  return {n: values.length, minMs: ordered[0], medianMs: nearest(0.5), p95Ms: nearest(0.95), maxMs: ordered.at(-1),
    within: Object.fromEntries([5, 10, 30, 50, 100, 250].map((ms) => [ms, values.filter((value) => value <= ms).length]))};
}

async function main(guard, directory, repeat = '20') {
  const repetitions = Number(repeat);
  if (!path.isAbsolute(guard ?? '') || !path.isAbsolute(directory ?? '') ||
      !Number.isSafeInteger(repetitions) || repetitions < 2 || repetitions > 40) {
    throw new TypeError('expected absolute guard path, absolute new evidence dir, and 2–40 repetitions per engine');
  }
  fs.mkdirSync(directory, {mode: 0o700});
  const engines = ['chromium', 'webkit'];
  const planned = engines.map((engine) => ({directory: engine + '-calibration',
    mode: 'calibration', engine, target: 'browser'}));
  for (const target of ['page', 'context', 'browser']) {
    for (const engine of engines) {
      const attempts = target === 'browser' ? repetitions : 2;
      for (let number = 1; number <= attempts; number++) {
        planned.push({directory: [engine, target, number].join('-'), mode: 'control', engine, target});
      }
    }
  }
  for (let number = 1; number <= 2; number++) {
    for (const mode of ['cancel', 'channel-loss', 'observer-loss']) {
      for (const engine of engines) {
        planned.push({directory: [engine, mode, number].join('-'), mode, engine, target: 'browser'});
      }
    }
  }
  for (const item of planned) item.trialId = randomUUID();
  const plannedRevision = checkoutRevision();
  writeJson(path.join(directory, 'study-plan.json'), {guardJournalSchema: 1, plannedRevision, trials: planned});
  syncDirectory(directory);
  syncDirectory(path.dirname(directory));
  const trials = [];
  for (const item of planned) {
    const output = path.join(directory, item.directory);
    const runtimeRef = path.join(directory, item.engine + '-reference.json');
    const result = await runTrial(guard, output, item,
      item.mode === 'calibration' ? undefined : runtimeRef);
    trials.push(result);
    console.log(JSON.stringify(result));
    if (item.mode === 'calibration') {
      writeJson(runtimeRef, readJson(path.join(output, 'trial', 'runtime.json')).inventory.reference);
    }
  }
  const browserLatency = Object.fromEntries(['chromium', 'webkit'].map((engine) => [engine, distribution(trials
    .filter((item) => item.mode === 'control' && item.engine === engine && item.target === 'browser')
    .map(({closeReceiveNs}) => Number(closeReceiveNs) / 1e6))]));
  writeJson(path.join(directory, 'study.json'), {guardJournalSchema: 1, plannedRevision,
    clock: 'OBSERVER_RECEIVE_MONOTONIC', browserLatency, trials});
  syncDirectory(directory);
}

if (require.main === module) main(...process.argv.slice(2)).catch((error) => {
  console.error(error.stack);
  process.exitCode = 2;
});
