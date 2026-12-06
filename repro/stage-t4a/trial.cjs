'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {fork} = require('node:child_process');
const {createHash, randomUUID} = require('node:crypto');

const {limit, openJournal, schema: observationSchema, stage} = require('./observation.cjs');

const controls = {page: 'page.close', context: 'context.close', browser: 'browser.disconnected'};
const scenarios = new Set(['normal', 'streams', 'missing', 'late', 'reversed', 'interrupted']);
const MAX_STREAM_BYTES = 256 * 1024;
const guardedModes = new Set(['control', 'calibration', 'cancel', 'channel-loss', 'observer-loss']);
const validEvents = new Set(['close.request', 'close.done', 'page.crash', 'runner.error',
  'runner.finished', 'observation.ready', ...Object.values(controls)]);

function durableFile(filename, bytes) {
  const fd = fs.openSync(filename, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fdatasyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function syncDirectory(directory) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}


function classify(rows, expected) {
  const find = (event) => rows.filter((row) => row.source === 'runner' && row.event === event);
  const [request] = find('close.request');
  const [delivered] = find(expected);
  const [done] = find('close.done');
  const [finished] = find('runner.finished');
  const failures = find('runner.error');
  const losses = rows.filter((row) => row.source === 'supervisor' && ['deadline', 'input.loss', 'child.error', 'observer.channel_lost', 'external.cancel'].includes(row.event));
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
  const guarded = guardedModes.has(mode);
  if (!Object.hasOwn(controls, target) || !output || !Number.isSafeInteger(deadlineMs) || deadlineMs < 1 ||
      (mode === 'synthetic' ? !scenarios.has(engineOrScenario) :
        !guarded || !['chromium', 'webkit'].includes(engineOrScenario))) {
    throw new TypeError('expected synthetic <scenario> or a guarded browser mode, then <target> <new-output-directory>');
  }
  if (guarded && (process.platform !== 'linux' || process.env.T4A_GUARD_PID !== String(process.ppid))) {
    throw new Error('real browser controls require the Linux guard launcher');
  }
  fs.mkdirSync(output, {mode: 0o700});
  const eventPath = path.join(output, 'events.jsonl');
  const file = openJournal(eventPath);
  const ingress = openJournal(path.join(output, 'received.jsonl'));
  let ingressCount = 0;
  const rows = [];
  const runId = randomUUID();
  let runnerSequence = 0;
  let previousTick = -1;
  let rejecting = false;
  let timer;
  let child;
  let failure;

  function streamLog(stream, name) {
    const filename = path.join(output, name + '.log');
    const fd = fs.openSync(filename, 'wx', 0o600);
    let bytes = 0;
    let truncated = false;
    stream.once('end', () => {
      try { append('supervisor', 'stream.end', {name, bytes}); }
      catch (error) { failure = error; }
    });
    stream.on('data', (block) => {
      if (truncated || failure) return;
      try {
        const accepted = block.subarray(0, Math.max(0, MAX_STREAM_BYTES - bytes));
        if (accepted.length) {
          fs.writeFileSync(fd, accepted);
          fs.fdatasyncSync(fd);
          bytes += accepted.length;
        }
        if (accepted.length < block.length) {
          truncated = true;
          append('supervisor', 'stream.truncated', {name, bytes});
        }
      } catch (error) {
        failure = error;
        terminate();
      }
    });
    return () => fs.closeSync(fd);
  }

  function append(source, event, fields = {}) {
    const row = {runId, sequence: rows.length + 1, seenNs: process.hrtime.bigint().toString(), source, event, ...fields};
    file.append(row);
    rows.push(row);
  }
  function terminate() {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    // In guarded runs the subreaper handles descendants, including separate sessions.
    if (guarded || process.platform === 'win32') { child.kill('SIGKILL'); return; }
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }

  let stopped = false;
  function stop(event, code) {
    if (stopped) return;
    stopped = true;
    append('supervisor', event, {code});
    terminate();
  }

  const interrupt = () => stop('deadline', 'GUARD_TIMEOUT');
  const cancel = () => stop('external.cancel', 'EXTERNAL_SIGTERM');
  const closeStreams = [];
  try {
    append('supervisor', 'trial.begin', {mode, engineOrScenario, target, observationSchema, platform: process.platform, node: process.version, pid: process.pid});
    syncDirectory(output);
    syncDirectory(path.dirname(output));
    if (guarded) {
      process.once('SIGTERM', cancel);
      process.once('SIGINT', interrupt);
    }
    const fingerprint = guarded ? require('./environment.cjs').assertBaseline() : null;
    if (guarded) append('supervisor', 'environment.checked', {fingerprint});
    child = fork(path.join(__dirname, 'worker.cjs'), [mode, engineOrScenario, target, output, runId], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      execArgv: [],
      detached: process.platform !== 'win32',
    });
    append('supervisor', 'child.spawn', {pid: child.pid ?? null});
    closeStreams.push(streamLog(child.stdout, 'stdout'), streamLog(child.stderr, 'stderr'));
    syncDirectory(output);
    child.on('message', (message) => {
      const seenNs = process.hrtime.bigint().toString();
      try {
        const {sequence, tick, event, emittedNs, targetId} = message ?? {};
        if (ingressCount++ < limit) ingress.append({sequence, event, emittedNs, targetId, receivedNs: seenNs});
        if (rejecting || failure || stopped) return;
        if (runnerSequence >= limit || !message || !Number.isSafeInteger(message.tick) ||
            message.tick < previousTick || message.sequence !== runnerSequence + 1 ||
            !validEvents.has(event) || targetId !== runId + ':' + target ||
            typeof emittedNs !== 'string' || !/^(0|[1-9]\d{0,23})$/.test(emittedNs) ||
            BigInt(emittedNs) / 1_000n !== BigInt(tick)) {
          rejecting = true;
          stop('input.loss', 'INVALID_OR_EXCESS_EVENTS');
          return;
        }
        previousTick = message.tick;
        runnerSequence++;
        append('runner', message.event, {tick, runnerSequence, targetId, emittedNs, receivedNs: seenNs});
        if (message.event === 'observation.ready' && child.connected) {
          child.send('ready.saved', (error) => {
            if (error && !stopped) stop('input.loss', 'READY_ACK_FAILED');
          });
        }
      } catch (error) {
        failure = error;
        terminate();
      }
    });
    child.on('disconnect', () => {
      if (guarded && !stopped && rows.findLast((row) => row.source === 'runner')?.event !== 'runner.finished') {
        stop('observer.channel_lost', 'IPC_DISCONNECTED');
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
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', cancel);
    for (const closeStream of closeStreams) closeStream();
    ingress.close();
    file.close();
  }
  const original = fs.readFileSync(eventPath);
  const capture = stage(output);
  const verdict = classify(rows, controls[target]);
  if (verdict.status === 'ON_TIME' && (capture.storage !== 'COMPLETE' || capture.observation !== 'COMPLETE' || capture.timing !== 'WITHIN_WINDOW' ||
      capture.sourceOrder !== 'BETWEEN_REQUEST_AND_DONE')) {
    verdict.status = 'PARTIAL';
  }
  if (guarded && verdict.status === 'MISSING') verdict.status = 'NOT_OBSERVED_WITHIN_WINDOW';
  const requested = rows.find((row) => row.source === 'runner' && row.event === 'close.request');
  const received = rows.find((row) => row.source === 'runner' && row.event === controls[target]);
  const closeReceiveNs = requested && received && received.sequence > requested.sequence
    ? (BigInt(received.receivedNs) - BigInt(requested.receivedNs)).toString() : null;
  const receipt = {
    runId, mode, engineOrScenario, target, rows: rows.length,
    bytes: original.length, sha256: createHash('sha256').update(original).digest('hex'),
    closeReceiveNs, verdict, capture,
  };
  durableFile(path.join(output, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  syncDirectory(output);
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
