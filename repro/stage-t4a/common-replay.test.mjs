import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {replayGuardedTrial} from './common-replay.mjs';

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
