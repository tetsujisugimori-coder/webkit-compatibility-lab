'use strict';

const {spawnSync} = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');
const {evaluateBatch} = require('./recovery-review.cjs');

const scope = {runId: 'run-01', trialId: 'trial-01', environmentId: 'env-01', scopeId: 'scope-01'};
const plan = {...scope, environmentManager: 'operator'};
const manager = {...scope, actor: 'operator', result: 'PASS', evidenceRef: 'managed-exit'};
const confirmation = {...scope, actor: 'reviewer', remaining: 0, evidenceRef: 'independent-check'};
const raw = {...scope, environmentState: 'OBSERVED', manager, confirmation,
  preservation: 'PASS', observation: 'PASS', operation: 'PASS'};

const cases = [
  ['normal recovery', plan, raw, 'PASS', 'PASS'],
  ['no designated manager', {...plan, environmentManager: null}, raw, 'UNKNOWN', 'PASS'],
  ['missing recovery record', plan, {...raw, manager: null}, 'UNKNOWN', 'PASS'],
  ['residual check missing', plan, {...raw, confirmation: null}, 'UNKNOWN', 'PASS'],
  ['preservation failure with recovery success', plan, {...raw, preservation: 'FAIL'}, 'PASS', 'FAIL'],
  ['recovery failure with preservation success', plan,
    {...raw, manager: {...manager, result: 'FAIL'}}, 'FAIL', 'PASS'],
  ['environment unknown', plan, {...raw, environmentState: 'UNKNOWN'}, 'UNKNOWN', 'PASS'],
  ['unrelated target', plan, {...raw, confirmation: {...confirmation, scopeId: 'other'}}, 'FAIL', 'PASS'],
  ['same operator cannot supply independent synthetic check', plan,
    {...raw, confirmation: {...confirmation, actor: 'operator'}}, 'UNKNOWN', 'PASS'],
  ['whitespace in an actor does not establish independence', plan,
    {...raw, confirmation: {...confirmation, actor: ' operator '}}, 'UNKNOWN', 'PASS'],
  ['whitespace in an evidence reference does not establish independence', plan,
    {...raw, confirmation: {...confirmation, evidenceRef: ' managed-exit '}}, 'UNKNOWN', 'PASS'],
  ['incomplete scope reference does not assert a foreign record', plan,
    {...raw, confirmation: {...confirmation, scopeId: null}}, 'UNKNOWN', 'PASS'],
  ['residual observed', plan, {...raw, confirmation: {...confirmation, remaining: 1}}, 'FAIL', 'PASS'],
];

for (const [name, spec, source, recovery, preservation] of cases) {
  test(name, () => {
    const result = evaluateBatch({planned: [spec], acquired: [source]});
    assert.equal(result.trials[0].recovery.state, recovery);
    assert.equal(result.trials[0].preservation, preservation);
    assert.equal(result.permission, 'NOT_ISSUED');
  });
}

test('batch keeps missing and unexpected trials distinct', () => {
  const extra = {...raw, trialId: 'extra'};
  const result = evaluateBatch({planned: [plan], acquired: [extra]});
  assert.equal(result.coverage, 'PARTIAL');
  assert.deepEqual(result.missing, ['trial-01']);
  assert.deepEqual(result.unexpected, ['extra']);
  assert.equal(result.trials[0].recovery.state, 'UNKNOWN');
  assert.throws(() => evaluateBatch({planned: [plan], acquired: [raw, raw]}), /duplicate/);
});

test('CLI returns 0/1/2 for verified, incomplete and malformed synthetic records', () => {
  const run = (packet) => spawnSync(process.execPath, [require.resolve('./recovery-review.cjs')],
    {input: JSON.stringify(packet), encoding: 'utf8'});
  assert.equal(run({planned: [plan], acquired: [raw]}).status, 0);
  assert.equal(run({planned: [plan], acquired: []}).status, 1);
  assert.equal(run({planned: [], acquired: []}).status, 2);
});
