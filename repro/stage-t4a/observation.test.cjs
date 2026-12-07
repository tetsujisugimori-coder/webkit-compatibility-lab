'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {analyze, stage, verifyStage} = require('./observation.cjs');
const {run} = require('./trial.cjs');

function fixture() {
  const targetId = 'run:page';
  const emitted = ['close.request', 'page.close', 'close.done', 'runner.finished'].map((event, i) =>
    ({sequence: i + 1, event, targetId, emittedNs: String(800_000_000 + i * 1_000_000)}));
  const received = emitted.map((row, i) => ({...row, receivedNs: String(1_000_000 + i * 1_000_000)}));
  return {emitted, received, abnormal: false, terminal: true};
}

function primary(input) {
  const rows = [
    {source: 'supervisor', event: 'trial.begin', target: 'page', observationSchema: 1, seenNs: '0'},
    ...input.received.map(({sequence, event, emittedNs, targetId, receivedNs}) =>
      ({source: 'runner', runnerSequence: sequence, tick: Number(BigInt(emittedNs) / 1_000n), event, emittedNs, targetId, receivedNs, seenNs: receivedNs})),
    {source: 'supervisor', event: 'stream.end', name: 'stdout', bytes: 0, seenNs: '600000000'},
    {source: 'supervisor', event: 'stream.end', name: 'stderr', bytes: 0, seenNs: '600000000'},
  ];
  if (input.abnormal) rows.splice(2, 0, {source: 'supervisor', event: 'input.loss', seenNs: '1000000'});
  if (input.terminal) rows.push({source: 'supervisor', event: 'child.close', code: 0, signal: null, seenNs: '600000000'});
  return rows.map((row, i) => ({...row, runId: 'run', sequence: i + 1}));
}

function removeNotice(input) {
  for (const list of [input.emitted, input.received]) {
    list.splice(1, 1);
    list.forEach((row, i) => { row.sequence = i + 1; });
  }
}

const cases = [
  ['01 normal', () => {}, 'OBSERVED', 'WITHIN_WINDOW', 'COMPLETE'],
  ['02 delayed but inside the window', (x) => {
    x.received.slice(1).forEach((row, i) => { row.receivedNs = String(40_000_000 + i); });
  }, 'OBSERVED', 'WITHIN_WINDOW', 'COMPLETE'],
  ['03 received after deadline', (x) => {
    x.received.slice(1).forEach((row, i) => { row.receivedNs = String(300_000_000 + i); });
  }, 'OBSERVED', 'AFTER_DEADLINE', 'COMPLETE'],
  ['04 no notification recorded', removeNotice, 'NOT_OBSERVED', 'WINDOW_ELAPSED', 'COMPLETE'],
  ['05 notification before request', (x) => {
    for (const list of [x.emitted, x.received]) [list[0].event, list[1].event] = [list[1].event, list[0].event];
  }, 'OBSERVED', 'REVERSED', 'COMPLETE'],
  ['06 duplicate notice', (x) => {
    for (const list of [x.emitted, x.received]) list[2].event = 'page.close';
  }, 'UNKNOWN', 'UNKNOWN', 'PARTIAL'],
  ['07 sequence gap', (x) => { x.received[1].sequence = 9; }, 'UNKNOWN', 'UNKNOWN', 'PARTIAL'],
  ['08 contradictory receive clock', (x) => { x.received[1].receivedNs = '5'; }, 'UNKNOWN', 'UNKNOWN', 'PARTIAL'],
  ['12 observation end absent', (x) => { x.terminal = false; }, 'OBSERVED', 'WITHIN_WINDOW', 'PARTIAL'],
  ['13 normal notice after failure', (x) => { x.abnormal = true; }, 'OBSERVED', 'WITHIN_WINDOW', 'PARTIAL'],
  ['14 essential identity absent', (x) => { delete x.received[1].targetId; }, 'UNKNOWN', 'UNKNOWN', 'PARTIAL'],
];
for (const [name, change, notification, timing, completion] of cases) {
  test(name, () => {
    const input = fixture();
    change(input);
    const result = analyze(primary(input), input.emitted, input.received);
    assert.deepEqual([result.notification, result.timing, result.observation, result.browserEmission],
      [notification, timing, completion, 'UNKNOWN']);
  });
}

test('receipt missing at ingress is distinguishable from lack of worker emission', () => {
  const input = fixture();
  const emitted = structuredClone(input.emitted);
  removeNotice(input);
  assert.ok(analyze(primary(input), emitted, input.received).errors.includes('EMISSION_RECEIPT_DIFFER'));
  assert.equal(analyze(primary(input), emitted, null).notification, 'UNAVAILABLE');
});

test('a terminal after the deadline cannot replace missing worker completion', () => {
  const input = fixture();
  input.emitted.splice(1);
  input.received.splice(1);
  const result = analyze(primary(input), input.emitted, input.received);
  assert.equal(result.timing, 'UNKNOWN');
  assert.equal(result.observation, 'PARTIAL');
  assert.ok(result.errors.includes('WORKER_COMPLETION_UNCONFIRMED'));
});

test('09–11 streams are captured and an unfinished or mutated receipt cannot certify storage', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'staged-observation-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const output = path.join(root, 'trial');
  const receipt = await run('synthetic', 'streams', 'page', output);
  assert.equal(receipt.verdict.status, 'ON_TIME');
  assert.equal(receipt.capture.storage, 'COMPLETE');
  assert.equal(fs.readFileSync(path.join(output, 'stdout.log'), 'utf8'), 'synthetic stdout\n');
  assert.equal(fs.readFileSync(path.join(output, 'stderr.log'), 'utf8'), 'synthetic stderr\n');
  const begin = JSON.parse(fs.readFileSync(path.join(output, 'events.jsonl'), 'utf8').split('\n')[0]);
  assert.equal(verifyStage(output, begin, receipt).storage, 'COMPLETE');
  assert.equal(verifyStage(output, begin, null).storage, 'PARTIAL');
  fs.writeFileSync(path.join(output, 'stdout.log'), 'mutated contents\n');
  assert.equal(verifyStage(output, begin, receipt).storage, 'PARTIAL');
  assert.equal(stage(output).notification, 'OBSERVED');
});

test('coordinated omission of close.done cannot establish completion', () => {
  const input = fixture();
  for (const list of [input.emitted, input.received]) {
    list.splice(2, 1);
    list[2].sequence = 3;
  }
  assert.ok(analyze(primary(input), input.emitted, input.received).errors.includes('WORKER_COMPLETION_UNCONFIRMED'));
});

test('mutated verdict tick cannot establish completion even when ingress agrees', () => {
  const input = fixture();
  const rows = primary(input);
  rows[2].tick = 0;
  assert.ok(analyze(rows, input.emitted, input.received).errors.includes('EMISSION_TICK_CONTRADICTION'));
});
