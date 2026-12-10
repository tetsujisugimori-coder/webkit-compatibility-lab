'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {createHash} = require('node:crypto');
const {classify, run} = require('./trial.cjs');

const root = process.env.T4A_EVIDENCE_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 't4a-'));
const scenarios = {
  normal: 'ON_TIME', missing: 'MISSING', late: 'LATE',
  reversed: 'REVERSED', interrupted: 'PARTIAL',
};
for (const target of ['page', 'context', 'browser']) {
  for (const [scenario, expected] of Object.entries(scenarios)) {
    test(target + ' ' + scenario, async () => {
      const folder = path.join(root, target + '-' + scenario);
      const receipt = await run('synthetic', scenario, target, folder);
      assert.deepEqual(receipt.verdict, {status: expected, cause: 'UNKNOWN'});
      const bytes = fs.readFileSync(path.join(folder, 'events.jsonl'));
      const rows = bytes.toString().trimEnd().split('\n').map(JSON.parse);
      assert.equal(rows.length, receipt.rows);
      assert.equal(bytes.length, receipt.bytes);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), receipt.sha256);
      for (const [index, row] of rows.entries()) {
        assert.equal(row.sequence, index + 1);
        assert.equal(row.runId, receipt.runId);
      }
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(folder, 'receipt.json'))), receipt);
    });
  }
}
test('observed close missing after clean exit is not a cause', () => {
  assert.deepEqual(classify([
    {source: 'runner', event: 'close.request', tick: 1},
    {source: 'runner', event: 'close.done', tick: 2},
    {source: 'runner', event: 'runner.finished', tick: 3},
    {source: 'supervisor', event: 'child.close', code: 0, signal: null},
  ], 'page.close'), {status: 'MISSING', cause: 'UNKNOWN'});
});
test('equal tick cannot establish the order', () => {
  assert.equal(classify([
    {source: 'runner', event: 'close.request', tick: 1},
    {source: 'runner', event: 'page.close', tick: 1},
    {source: 'runner', event: 'close.done', tick: 2},
    {source: 'runner', event: 'runner.finished', tick: 3},
    {source: 'supervisor', event: 'child.close', code: 0, signal: null},
  ], 'page.close').status, 'UNKNOWN');
});
test('supervisor deadline retains prior journal and returns partial', async () => {
  const folder = path.join(root, 'deadline');
  const receipt = await run('synthetic', 'normal', 'page', folder, {deadlineMs: 1});
  assert.equal(receipt.verdict.status, 'PARTIAL');
  assert.match(fs.readFileSync(path.join(folder, 'events.jsonl'), 'utf8'), /"event":"deadline"/);
});
test('reused evidence location is rejected', async () => {
  await assert.rejects(run('synthetic', 'normal', 'page', root), {code: 'EEXIST'});
});

test('replay with duplicate terminal rows cannot pass', () => {
  const exit = {source: 'supervisor', event: 'child.close', code: 0, signal: null};
  assert.equal(classify([
    {source: 'runner', event: 'close.request', tick: 1},
    {source: 'runner', event: 'page.close', tick: 2},
    {source: 'runner', event: 'close.done', tick: 3},
    {source: 'runner', event: 'runner.finished', tick: 4},
    exit, exit,
  ], 'page.close').status, 'PARTIAL');
});
test('replay with a contradictory runner clock cannot pass', () => {
  assert.equal(classify([
    {source: 'runner', event: 'close.request', tick: 2},
    {source: 'runner', event: 'page.close', tick: 1},
    {source: 'runner', event: 'close.done', tick: 3},
    {source: 'runner', event: 'runner.finished', tick: 4},
    {source: 'supervisor', event: 'child.close', code: 0, signal: null},
  ], 'page.close').status, 'PARTIAL');
});
