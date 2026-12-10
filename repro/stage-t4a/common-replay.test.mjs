import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {replayGuardedTrial, replayStudy} from './common-replay.mjs';

const {stage, deriveReceiptFields} = createRequire(import.meta.url)('./observation.cjs');

const corePath = process.env.T4A_R6_CORE;
const core = corePath ? await import(pathToFileURL(path.resolve(corePath))) : null;
const options = {commit: 'a'.repeat(40), tree: 'b'.repeat(40), deadlineMs: 5};
const fingerprint = 'c'.repeat(64);
const sha = (value) => createHash('sha256').update(value).digest('hex');
const jsonl = (rows) => rows.map((row) => JSON.stringify(row) + '\n').join('');

function trialFixture(t, {mode = 'control', observerPid = 31, signal, notification = true, delay = 2} = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 't4a-r6-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  fs.mkdirSync(path.join(directory, 'trial'));
  const runId = 'fixed-fixture';
  const guardPid = 30;
  const guard = [
    {event: 'observer.begin', pid: 31, value: 0},
    ...(mode === 'cancel' ? [{event: 'external.cancel', pid: 31, value: 0}] : []),
    ...(mode === 'observer-loss' ? [{event: 'observer.force_fixture', pid: 31, value: 0}] : []),
    {event: 'observer.exit', pid: 31, value: signal ?? (mode === 'control' ? 0 : 1)},
    {event: 'adopted.exit', pid: 41, value: -9},
    {event: 'scope.empty', pid: guardPid, value: 0},
  ].map((row, index) => ({atMs: index, ...row}));
  fs.writeFileSync(path.join(directory, 'guard.jsonl'), jsonl(guard));
  const fields = {mode, target: 'browser', engineOrScenario: 'webkit'};
  const startTime = 1_000_000_000;
  const observation = [
    {source: 'supervisor', event: 'trial.begin', pid: observerPid, ...fields},
    {source: 'supervisor', event: 'environment.checked', fingerprint},
    {source: 'runner', event: 'observation.ready', tick: 3, runnerSequence: 1},
  ];
  if (mode === 'control') {
    observation.push({source: 'runner', event: 'close.request', tick: 4, runnerSequence: 2});
    if (notification) observation.push({source: 'runner', event: 'browser.disconnected', tick: 5, runnerSequence: 3});
  }
  if (mode === 'channel-loss') observation.push({source: 'supervisor', event: 'observer.channel_lost'});
  if (mode !== 'observer-loss') observation.push({source: 'supervisor', event: 'child.close',
    code: mode === 'control' ? 0 : null, signal: mode === 'control' ? null : 'SIGKILL'});
  const log = jsonl(observation.map((row, index) => ({...row, runId, sequence: index + 1,
    seenNs: String(startTime + index * delay * 1_000_000)})));
  fs.writeFileSync(path.join(directory, 'trial', 'events.jsonl'), log);
  if (mode !== 'observer-loss') {
    fs.writeFileSync(path.join(directory, 'trial', 'receipt.json'), JSON.stringify({
      ...fields, runId, rows: observation.length, bytes: Buffer.byteLength(log), sha256: sha(log),
      verdict: {status: mode === 'control' ? 'ON_TIME' : 'PARTIAL'},
    }));
  }
  return directory;
}

test('receiver deadline uses observer clock, while scope and exit use independent guard evidence',
  {skip: !core}, (t) => {
    const timely = replayGuardedTrial(core, trialFixture(t), options);
    assert.equal(timely.notification, 'OBSERVED');
    assert.equal(timely.firstReceivedAfterRequestNs, '2000000');
    assert.equal(timely.scopeEmpty, true);
    assert.deepEqual(timely.runnerExit, {code: 0, signal: null});
    assert.equal(timely.browserExit, 'UNKNOWN');
    const delayed = replayGuardedTrial(core, trialFixture(t, {delay: 6}), options);
    assert.equal(delayed.notification, 'DEADLINE');
  });

test('lost observer retains independent scope proof and unavailable worker exit',
  {skip: !core}, (t) => {
    const result = replayGuardedTrial(core, trialFixture(t, {mode: 'observer-loss', signal: -9}), options);
    assert.equal(result.observerStorage, 'INTERRUPTED');
    assert.equal(result.observationPath, 'INTERRUPTED');
    assert.equal(result.notification, 'NOT_APPLICABLE');
    assert.equal(result.runnerExit, 'UNKNOWN');
    assert.equal(result.observerExit, -9);
    assert.equal(result.observerFixtureStop, 'OBSERVED');
    assert.equal(result.guardReceipt, 'PROJECTION_ONLY');
    assert.equal(result.scopeEmpty, true);
    assert.equal(result.adoptedExits, 1);
  });

test('external cancellation and IPC loss preserve their distinct evidence',
  {skip: !core}, (t) => {
    const cancelled = replayGuardedTrial(core, trialFixture(t, {mode: 'cancel'}), options);
    assert.equal(cancelled.externalCancel, 'OBSERVED');
    assert.equal(cancelled.observationPath, 'OBSERVED');
    const disconnected = replayGuardedTrial(core, trialFixture(t, {mode: 'channel-loss'}), options);
    assert.equal(disconnected.observerStorage, 'OBSERVED');
    assert.equal(disconnected.observationPath, 'INTERRUPTED');
    assert.equal(disconnected.externalCancel, 'MISSING');
  });

test('unlinked guard PID and a journal mutation cannot pass replay',
  {skip: !core}, (t) => {
    assert.throws(() => replayGuardedTrial(core, trialFixture(t, {observerPid: 99}), options), /identity/);
    const directory = trialFixture(t);
    const file = path.join(directory, 'trial', 'events.jsonl');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('browser.disconnected', 'observation.ready'));
    assert.throws(() => replayGuardedTrial(core, directory, options), /receipt/);
  });

function bindGuard(directory, trialId, guardPid = 30, acquisition) {
  const observerPath = path.join(directory, 'trial', 'events.jsonl');
  const observerReceiptPath = path.join(directory, 'trial', 'receipt.json');
  const guardPath = path.join(directory, 'guard.jsonl');
  const readRows = (filename) => fs.readFileSync(filename, 'utf8').trimEnd().split('\n').map(JSON.parse);
  const observer = readRows(observerPath);
  Object.assign(observer[0], {guardJournalSchema: 1, guardPid});
  observer.forEach((row) => { row.runId = trialId; });
  const observerBytes = jsonl(observer);
  const guardBytes = jsonl(readRows(guardPath).map((row) => ({...row, trialId, guardPid,
    pid: row.event === 'scope.empty' ? guardPid : row.pid})));
  const describe = (bytes) => ({bytes: Buffer.byteLength(bytes), sha256: sha(bytes)});
  const observerReceipt = JSON.parse(fs.readFileSync(observerReceiptPath));
  fs.writeFileSync(observerPath, observerBytes);
  fs.writeFileSync(guardPath, guardBytes);
  if (observer[0].observationSchema === 1) {
    const capture = stage(path.dirname(observerPath));
    Object.assign(observerReceipt, {capture, ...deriveReceiptFields(observer, observer[0], capture)});
  }
  fs.writeFileSync(observerReceiptPath, JSON.stringify({...observerReceipt, ...describe(observerBytes), runId: trialId}));
  const receipt = {schema: 1, trialId, guardPid, exitCode: 0, signal: null,
    guard: describe(guardBytes), observer: describe(observerBytes), acquisition};
  const receiptPath = path.join(directory, 'guard-receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify(receipt));
  return {guardPath, guardBytes, receiptPath, receipt};
}

const boundTrialId = '12345678-90ab-cdef-0123-456789abcdef';

test('versioned guard association rejects swapped journals even with the same observer PID', {skip: !core}, (t) => {
  const first = trialFixture(t);
  const second = trialFixture(t);
  const a = bindGuard(first, boundTrialId);
  const b = bindGuard(second, boundTrialId.replace(/^1/, '2'));
  const replay = () => replayGuardedTrial(core, first, {...options, plannedTrialId: boundTrialId});
  assert.equal(replay().guardAssociation, 'RECEIPT_MATCHED');
  assert.equal(replay().scopeEmpty, true);
  fs.copyFileSync(b.guardPath, a.guardPath);
  assert.throws(replay, /trial association mismatch/);
  fs.writeFileSync(a.guardPath, a.guardBytes.replace('"value":-9', '"value":-8'));
  assert.throws(replay, /guard source receipt mismatch/);
  fs.writeFileSync(a.guardPath, a.guardBytes.replace('"event":"scope.empty","pid":30', '"event":"scope.empty","pid":32'));
  assert.throws(replay, /trial association mismatch/);
});

test('versioned guard journal without a source receipt or matching exit cannot establish scope completion',
  {skip: !core}, (t) => {
    const directory = trialFixture(t);
    const {receiptPath, receipt} = bindGuard(directory, boundTrialId);
    const replay = () => replayGuardedTrial(core, directory, options);
    fs.unlinkSync(receiptPath);
    let result = replay();
    assert.equal(result.guardAssociation, 'RECEIPT_UNAVAILABLE');
    assert.equal(result.scopeEmpty, false);
    assert.equal(result.evidenceIntegrity, 'PARTIAL');
    fs.writeFileSync(receiptPath, JSON.stringify({...receipt, exitCode: null, signal: 'SIGKILL'}));
    result = replay();
    assert.equal(result.scopeEmpty, false);
    assert(result.errors.includes('GUARD_EXIT_MISMATCH'));
    fs.writeFileSync(receiptPath, 'null');
    assert.throws(replay, /guard source receipt mismatch/);
    assert.throws(() => replayGuardedTrial(core, directory, {...options, plannedTrialId: boundTrialId.replace(/^1/, '2')}),
      /trial association mismatch/);
  });

test('a versioned study detects replaced, missing and duplicate plan IDs', {skip: !core}, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 't4a-study-bound-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const trial = {directory: 'first', trialId: boundTrialId};
  fs.cpSync(trialFixture(t), path.join(root, trial.directory), {recursive: true});
  bindGuard(path.join(root, trial.directory), boundTrialId);
  const plan = (trials) => JSON.stringify({guardJournalSchema: 1, trials});
  const writePlan = (trials) => fs.writeFileSync(path.join(root, 'study-plan.json'), plan(trials));
  const replay = () => spawnSync(process.execPath, [new URL('./common-replay.mjs', import.meta.url).pathname,
    corePath, root, options.commit, options.tree], {encoding: 'utf8'});
  writePlan([trial]);
  assert.equal(replay().status, 1, 'ID validity alone cannot establish complete evidence');
  writePlan([{directory: 'first', trialId: boundTrialId.replace(/^1/, '2')}]);
  assert.equal(replay().status, 1);
  writePlan([{directory: 'first'}]);
  assert.match(replay().stderr, /invalid or duplicate planned guard trial ID/);
  writePlan([trial, {...trial, directory: 'second'}]);
  assert.match(replay().stderr, /invalid or duplicate planned guard trial ID/);
  writePlan([trial]);
  fs.writeFileSync(path.join(root, 'study.json'), plan([{...trial, trialId: boundTrialId.replace(/^1/, '2')}]));
  assert.match(replay().stderr, /planned and completed guard trial IDs disagree/);
});

test('guard error retains its original proof, with no scope-empty claim',
  {skip: !core}, (t) => {
    const directory = trialFixture(t);
    const file = path.join(directory, 'guard.jsonl');
    fs.appendFileSync(file, jsonl([{event: 'cleanup.timeout', pid: 30, atMs: 999, value: 1}]));
    assert.throws(() => replayGuardedTrial(core, directory, options), /terminal/);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n')
      .filter((line) => !line.includes('scope.empty')).join('\n'));
    const report = replayGuardedTrial(core, directory, options);
    assert.equal(report.scopeEmpty, false);
    assert.deepEqual(report.errors, ['cleanup.timeout']);
  });

function stagedTrial(t, endMs, cancelled, runId, withNotification = false) {
  const directory = trialFixture(t, {notification: false});
  const trial = path.join(directory, 'trial');
  const events = path.join(trial, 'events.jsonl');
  const receiptFile = path.join(trial, 'receipt.json');
  const rows = fs.readFileSync(events, 'utf8').trimEnd().split('\n').map(JSON.parse).slice(0, 2);
  const begin = rows[0];
  if (runId !== undefined) begin.runId = runId;
  begin.observationSchema = 1;
  const ns = (ms) => String(1_000_000_000 + ms * 1_000_000);
  const expectedEvents = ['close.request', ...(withNotification ? ['browser.disconnected'] : []), 'close.done', 'runner.finished'];
  const emitted = expectedEvents.map((event, index) => ({
    sequence: index + 1, event, targetId: begin.runId + ':browser', emittedNs: String((index + 1) * 1000),
  }));
  const received = emitted.map((row, index) => ({...row, receivedNs: ns(10 + index)}));
  rows.push(...received.map(({sequence, ...row}) => ({...row, source: 'runner', runnerSequence: sequence,
    tick: sequence, seenNs: row.receivedNs})));
  if (cancelled) rows.push({source: 'supervisor', event: 'external.cancel', seenNs: ns(endMs - 1)});
  for (const name of ['stdout', 'stderr']) {
    rows.push({source: 'supervisor', event: 'stream.end', seenNs: ns(endMs), name, bytes: 0});
    fs.writeFileSync(path.join(trial, name + '.log'), '');
  }
  rows.push({source: 'supervisor', event: 'child.close', seenNs: ns(endMs), code: 0, signal: null});
  rows.forEach((row, index) => Object.assign(row, {runId: begin.runId, sequence: index + 1}));
  const log = jsonl(rows);
  fs.writeFileSync(events, log);
  fs.writeFileSync(path.join(trial, 'emitted.jsonl'), jsonl(emitted));
  fs.writeFileSync(path.join(trial, 'received.jsonl'), jsonl(received));
  const capture = stage(trial);
  fs.writeFileSync(receiptFile, JSON.stringify({...JSON.parse(fs.readFileSync(receiptFile, 'utf8')),
    bytes: Buffer.byteLength(log), rows: rows.length, sha256: sha(log), capture,
    ...deriveReceiptFields(rows, begin, capture)}));
  return directory;
}

for (const [name, end, cancelled, expected] of [
  ['ends before deadline', 259, false, ['UNKNOWN', 'NOT_TESTED', 'UNKNOWN']],
  ['ends at deadline', 260, false, ['NOT_OBSERVED_BY_END', 'DEADLINE', 'NOT_OBSERVED_WITHIN_WINDOW']],
  ['cancelled before deadline with later final records', 260, true, ['INTERRUPTED', 'INTERRUPTED', 'PARTIAL']],
  ['cancelled with terminal beyond deadline', 270, true, ['INTERRUPTED', 'INTERRUPTED', 'PARTIAL']],
]) {
  test(name, {skip: !core}, (t) => {
    const result = replayGuardedTrial(core, stagedTrial(t, end, cancelled), {...options, deadlineMs: 250});
    assert.deepEqual([result.receiverWindow, result.notification, result.sourceVerdict], expected);
    assert.equal(result.evidenceIntegrity, 'PASS');
  });
}

test('CLI reports surviving trials, missing guard files and missing inventory directories', {skip: !core}, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 't4a-batch-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const good = path.join(root, 'complete');
  const incomplete = path.join(root, 'missing-guard');
  fs.cpSync(trialFixture(t), good, {recursive: true});
  fs.cpSync(trialFixture(t), incomplete, {recursive: true});
  fs.unlinkSync(path.join(incomplete, 'guard.jsonl'));
  const run = () => spawnSync(process.execPath, [
    new URL('./common-replay.mjs', import.meta.url).pathname, path.resolve(corePath),
    root, options.commit, options.tree, '5',
  ], {encoding: 'utf8'});
  let result = run();
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).map((row) => row.name), ['complete', 'missing-guard']);
  const study = path.join(root, 'study.json');
  const writeStudy = (names) => fs.writeFileSync(study, JSON.stringify({trials: names.map(directory => ({directory}))}));
  writeStudy(['complete', 'missing-guard', 'missing-directory']);
  result = run();
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).map((row) => [row.name, row.evidenceIntegrity]), [
    ['complete', 'LEGACY_UNVERIFIED'], ['missing-directory', 'PARTIAL'], ['missing-guard', 'PARTIAL'],
  ]);
  fs.renameSync(study, path.join(root, 'study-plan.json'));
  assert.equal(run().status, 1);
  writeStudy(['complete']);
  assert.equal(run().status, 2);
  writeStudy(['complete', 'complete']);
  assert.equal(run().status, 2);
  fs.rmSync(study);
  const plan = path.join(root, 'study-plan.json');
  fs.rmSync(plan);
  fs.copyFileSync(path.join(good, 'guard.jsonl'), path.join(incomplete, 'guard.jsonl'));
  writeStudy(['complete', 'missing-guard']);
  result = run();
  assert.equal(result.status, 1, result.stderr);
  assert.ok(JSON.parse(result.stdout).every((row) => row.evidenceIntegrity === 'PARTIAL' &&
    row.errors.includes('DUPLICATE_TRIAL_RUN_ID')));
  fs.writeFileSync(study, JSON.stringify({trials: [{directory: 'complete', engine: 'chromium'}, {directory: 'missing-guard'}]}));
  result = run();
  assert.equal(result.status, 1, result.stderr);
  assert.match(JSON.parse(result.stdout)[0].errors[0], /metadata disagrees/);
});

const revision = {head: options.commit, tree: options.tree};
function studyFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 't4a-provenance-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const planned = {directory: 'first', trialId: boundTrialId, mode: 'control', engine: 'webkit', target: 'browser'};
  const trialDir = path.join(root, planned.directory);
  fs.cpSync(stagedTrial(t, 260, false, boundTrialId, true), trialDir, {recursive: true});
  const descriptor = {bytes: 4, sha256: 'd'.repeat(64)};
  const sources = Object.fromEntries(['control-study.cjs', 'environment-fingerprint.cjs', 'environment.cjs',
    'evidence-contract.cjs', 'execution-source.cjs', 'guard.c', 'observation.cjs', 'trial.cjs', 'worker.cjs']
    .map((name) => [name, descriptor]));
  const snapshot = {revision, workspace: sources, indexed: sources, guardBinary: descriptor};
  const acquisition = {schema: 1, issuer: 'webkit-t4a-study-launcher', executionId: boundTrialId, before: snapshot, after: snapshot,
    observerRecorder: {observationSchema: 1, guardJournalSchema: 1, observer: descriptor, recorder: descriptor}};
  const binding = bindGuard(trialDir, boundTrialId, 30, acquisition);
  const completed = {...planned, guardExit: 0, observerExit: 0, adopted: 1,
    verdict: 'ON_TIME', closeReceiveNs: '1000000', remainingObservedIdentities: 0, browserExitCause: 'UNKNOWN'};
  const write = (file, trials, plannedRevision = revision) => fs.writeFileSync(path.join(root, file),
    JSON.stringify({guardJournalSchema: 1, plannedRevision, trials}));
  write('study-plan.json', [planned]);
  write('study.json', [completed]);
  return {root, planned, completed, trialDir, write, ...binding, replay: (override) =>
    replayStudy(core, root, {...options, deadlineMs: 250, ...override})};
}

test('a complete current-format study separates the version claim from source use', {skip: !core}, (t) => {
  const {replay} = studyFixture(t);
  const {batch, trials: [trial]} = replay();
  assert.deepEqual([batch.status, batch.coverage, trial.evidenceIntegrity, trial.provenance.status],
    ['PASS', 'PASS', 'PASS', 'PASS']);
  assert.equal(trial.provenance.actualLoadedSource, 'UNKNOWN');
  for (const key of ['commit', 'tree']) {
    const mismatch = replay({[key]: 'e'.repeat(40)});
    assert.equal(mismatch.batch.status, 'PARTIAL');
    assert.equal(mismatch.trials[0].provenance.status, 'FAIL');
    assert.deepEqual(mismatch.trials[0].provenance.acquiredRevision, revision);
  }
});

test('new batches without a start plan retain individual evidence without claiming coverage', {skip: !core}, (t) => {
  const {root, replay} = studyFixture(t);
  fs.unlinkSync(path.join(root, 'study-plan.json'));
  for (const removedCompletion of [false, true]) {
    if (removedCompletion) fs.unlinkSync(path.join(root, 'study.json'));
    const {batch, trials: [trial]} = replay();
    assert.deepEqual([batch.status, batch.coverage, batch.planned, trial.evidenceIntegrity, trial.provenance.status],
      ['PARTIAL', 'UNKNOWN', null, 'PASS', 'UNKNOWN']);
  }
});

test('missing trials remain listed even when no originals were acquired', {skip: !core}, (t) => {
  const {planned, completed, write, trialDir, replay} = studyFixture(t);
  const missing = {...planned, directory: 'missing', trialId: boundTrialId.replace(/^1/, '2')};
  write('study-plan.json', [planned, missing]);
  write('study.json', [completed]);
  let {batch, trials} = replay();
  assert.deepEqual([batch.status, batch.missing, batch.verified, batch.output],
    ['PARTIAL', ['missing'], ['first'], ['first', 'missing']]);
  assert.equal(trials[0].evidenceIntegrity, 'PASS');
  fs.rmSync(trialDir, {recursive: true});
  ({batch, trials} = replay());
  assert.deepEqual([batch.status, batch.acquired, batch.missing], ['PARTIAL', [], ['first', 'missing']]);
  assert(trials.every((trial) => trial.evidenceIntegrity === 'PARTIAL'));
});

test('current-format conditions, completion and acquisition evidence are independently checked', {skip: !core}, (t) => {
  const {planned, completed, write, replay, receipt, receiptPath} = studyFixture(t);
  write('study-plan.json', [{...planned, mode: undefined}]);
  assert(replay().trials[0].inventoryErrors.includes('PLAN_INCOMPLETE_TRIAL_CONDITIONS'));
  write('study-plan.json', [planned]);
  write('study.json', [{...completed, mode: 'observer-loss', guardExit: 137}]);
  assert.deepEqual(replay().trials[0].inventoryErrors, ['COMPLETION_TRIAL_CONDITIONS_MISMATCH', 'COMPLETION_OUTCOME_MISMATCH']);
  write('study.json', [completed]);
  fs.writeFileSync(receiptPath, JSON.stringify({...receipt, acquisition: undefined}));
  let result = replay();
  assert.deepEqual([result.batch.status, result.trials[0].provenance.status], ['PARTIAL', 'UNKNOWN']);
  const altered = JSON.parse(JSON.stringify(receipt));
  altered.acquisition.after.workspace['guard.c'] = {bytes: 5, sha256: 'e'.repeat(64)};
  fs.writeFileSync(receiptPath, JSON.stringify(altered));
  result = replay();
  assert.deepEqual([result.batch.status, result.trials[0].provenance.sourceSnapshot], ['PARTIAL', 'FAIL']);
  fs.writeFileSync(receiptPath, JSON.stringify({...receipt, acquisition: {...receipt.acquisition, issuer: 'other'}}));
  result = replay();
  assert.deepEqual([result.batch.status, result.trials[0].provenance.reason], ['PARTIAL', 'ACQUISITION_ISSUER_MISMATCH']);
});
