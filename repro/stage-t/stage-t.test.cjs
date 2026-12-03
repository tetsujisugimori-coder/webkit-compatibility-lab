'use strict';

const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test, after} = require('node:test');
const {cases, closeStack, e, exit, host, manifest, r, request, result, teardown} = require('./cases.cjs');
const {openJournal, readJournal} = require('./journal.cjs');
const {createObserver} = require('./observer.cjs');
const {observeChild} = require('./process-monitor.cjs');
const {classify} = require('./verdict.cjs');

const keep = process.env.STAGE_T_EVIDENCE_DIR;
const root = keep ? path.resolve(keep) : fs.mkdtempSync(path.join(os.tmpdir(), 'stage-t-'));
if (keep) fs.mkdirSync(root, {mode: 0o700});
after(() => { if (!keep) fs.rmSync(root, {recursive: true, force: true}); });

function recorder(caseId, extra, limits) {
  const spec = manifest(caseId, extra);
  const file = path.join(root, caseId + '.jsonl');
  let now = 0;
  const observer = createObserver(spec, openJournal(file, limits), {
    clock: () => ++now, wall: () => '2026-01-01T00:00:00.000Z',
  });
  return {file, observer, spec};
}

function preserve(file, spec, receipt, supplement = {}) {
  const evidence = readJournal(file, receipt);
  const verdict = classify(spec, evidence);
  if (keep) {
    const report = {spec, receipt, verdict, ...supplement};
    fs.writeFileSync(file.replace(/\.jsonl$/, '.json'), JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  }
  return {evidence, verdict};
}

function collect(caseId, events, options = {}) {
  const {file, observer, spec} = recorder(caseId, options.sources ? {sources: options.sources} : {});
  observer.coverage('host', 'coverage.begin');
  for (const event of events) observer.ingest('host', event);
  observer.coverage('host', 'coverage.end');
  if (options.remoteEvents) {
    observer.coverage('remote', 'coverage.begin', {source_seq: 1, source_mono_ns: '1'});
    for (const [index, event] of options.remoteEvents.entries()) {
      observer.ingest('remote', {...event, source_seq: index + 2, source_mono_ns: String(index + 2)});
    }
    observer.coverage('remote', 'coverage.end', {source_seq: 4, source_mono_ns: '4'});
  }
  const receipt = observer.finish();
  return {...preserve(file, spec, receipt), spec};
}

for (const [caseId, events, cause, operation, quality, scopes, options] of cases) {
  test(caseId, () => {
    const {verdict} = collect(caseId, events, options);
    assert.deepEqual(
      [verdict.initiating_event, verdict.operation_result, verdict.evidence_quality,
        verdict.observed_scope.map(row => row.event), verdict.root_cause],
      [cause, operation, quality, scopes, 'UNKNOWN'],
    );
    if (caseId === 'L13') assert.deepEqual(verdict.worker_delivery.map(entry =>
      [entry.generation, entry.current_generation, entry.synthetic, entry.disposition]), [[1, 2, true, 'rejected']]);
    if (caseId === 'L14') assert.equal(verdict.worker_delivery[0].disposition, 'accepted');
    if (caseId === 'L18') assert.equal(verdict.evidence_status[0].reason, 'PAGE_ALREADY_CLOSED');
    if (caseId === 'L19') assert.equal(verdict.ordering, 'UNORDERED_OR_CONFLICTING');
  });
}
test('X01 L04 with reversed notification delivery', () => {
  const {verdict} = collect('X01', [request('browser', 'explicit'), ...[...closeStack].reverse(),
    result('browser', 'explicit'), r('PASS')]);
  assert.equal(verdict.initiating_event, 'EXPLICIT_CLOSE');
  assert.deepEqual(verdict.observed_scope.map(item => item.event),
    ['BROWSER_DISCONNECTED_OBSERVED', 'CONTEXT_CLOSE_OBSERVED', 'PAGE_CLOSE_OBSERVED', 'PAGE_CLOSE_OBSERVED']);
});
test('X02 invalid identity and contradictory close correlation', () => {
  const {verdict, evidence, spec} = collect('X02', [request('page', 'explicit'),
    e('page.close', 'page'), result('second', 'explicit'), r('PASS')]);
  assert.equal(verdict.initiating_event, 'UNKNOWN');
  assert.equal(verdict.evidence_quality, 'INVALID');
  evidence.events[1].page_id = 'second';
  assert.ok(classify(spec, evidence).issues.some(x => x.reason === 'INVALID_EVENT'));
});
test('X03 journal limit and interrupted writes preserve earlier operation failure', () => {
  const {observer, file, spec} = recorder('X03', {}, {maxBytes: 3000});
  observer.coverage('host', 'coverage.begin');
  observer.ingest('host', r('FAIL'));
  assert.equal(observer.ingest('host', e('evaluate.error', 'page', {large: 'a'.repeat(8193)})), false);
  assert.equal(observer.coverage('host', 'coverage.end'), false);
  const receipt = observer.finish();
  assert.equal(receipt.loss, 'JOURNAL_LIMIT');
  assert.throws(() => openJournal(file), {code: 'EEXIST'});
  const {verdict} = preserve(file, spec, receipt);
  assert.equal(verdict.evidence_quality, 'PARTIAL');
  assert.equal(verdict.operation_result, 'FAIL');
  const torn = file + '.torn';
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  fs.writeFileSync(torn, lines.slice(0, -1).join('\n') + '\n{"partial":');
  assert.equal(readJournal(torn).reason, 'JOURNAL_UNTERMINATED');
  assert.equal(classify(spec, readJournal(torn)).operation_result, 'FAIL');
});
test('X04 mocked lifecycle listeners retain teardown events and release subscriptions', () => {
  const {observer, file, spec} = recorder('X04', {});
  const [browser, context, page, worker] = Array.from({length: 4}, () => new EventEmitter());
  page.workers = () => [worker];
  observer.coverage('host', 'coverage.begin');
  observer.attach('host', 'browser', browser);
  observer.attach('host', 'context', context);
  observer.attach('host', 'page', page, {workers: new Map([[worker, 'worker']])});
  page.emit('worker', worker);
  worker.emit('close');
  assert.throws(() => observer.attach('host', 'page', page), /duplicate/);
  observer.ingest('host', r('PASS'));
  observer.ingest('host', teardown('begin'));
  observer.ingest('host', request('browser', 'cleanup'));
  page.emit('close');
  context.emit('close');
  browser.emit('disconnected');
  observer.ingest('host', result('browser', 'cleanup'));
  observer.ingest('host', teardown('end'));
  observer.coverage('host', 'coverage.end');
  const receipt = observer.finish();
  for (const emitter of [browser, context, page, worker]) assert.deepEqual(emitter.eventNames(), []);
  const {evidence, verdict} = preserve(file, spec, receipt);
  assert.equal(evidence.events.filter(row => row.event_type === 'page.worker').length, 1);
  assert.equal(verdict.initiating_event, 'EXPECTED_TEARDOWN');
  assert.deepEqual(verdict.observed_scope.map(item => item.event),
    ['WORKER_CLOSE_OBSERVED', 'PAGE_CLOSE_OBSERVED', 'CONTEXT_CLOSE_OBSERVED', 'BROWSER_DISCONNECTED_OBSERVED']);
});
test('X05 externally observed owned synthetic child preserves stdio and separate exit/close', async () => {
  const {observer, file, spec} = recorder('X05', {});
  observer.coverage('host', 'coverage.begin');
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("out");process.stderr.write("err");']);
  const record = await observeChild(observer, 'host', 'process', child, {startId: 'owned-child', role: 'synthetic_child'});
  observer.coverage('host', 'coverage.end');
  const receipt = observer.finish();
  assert.equal(record.exit.code, 0);
  assert.equal(record.close.code, 0);
  assert.equal(Buffer.from(record.stdout, 'base64').toString(), 'out');
  assert.equal(Buffer.from(record.stderr, 'base64').toString(), 'err');
  const {verdict} = preserve(file, spec, receipt, {process_capture: record});
  assert.equal(verdict.evidence_quality, 'COMPLETE');
  assert.equal(verdict.initiating_event, 'UNKNOWN');
  assert.deepEqual(verdict.observed_scope.map(item => item.event), ['PROCESS_EXIT_OBSERVED']);
});
test('X06 receive order can differ from source order in a continuous remote stream', () => {
  const remote = {clock_domain: 'remote', scope: host.scope};
  const {observer, file, spec} = recorder('X06', {sources: {remote}});
  observer.coverage('remote', 'coverage.begin', {source_seq: 1, source_mono_ns: '1'});
  observer.ingest('remote', {...e('browser.disconnected', 'browser'), source_seq: 3, source_mono_ns: '3'});
  observer.ingest('remote', {...request('browser', 'explicit'), source_seq: 2, source_mono_ns: '2'});
  observer.ingest('remote', {...result('browser', 'explicit'), source_seq: 4, source_mono_ns: '4'});
  observer.coverage('remote', 'coverage.end', {source_seq: 5, source_mono_ns: '5'});
  const receipt = observer.finish();
  const {evidence, verdict} = preserve(file, spec, receipt);
  assert.equal(evidence.events[1].event_type, 'browser.disconnected');
  assert.equal(verdict.evidence_quality, 'COMPLETE');
  assert.equal(verdict.initiating_event, 'EXPLICIT_CLOSE');
});
test('X07 a stop request alone cannot explain an earlier crash', () => {
  const [stopRequest, stop] = cases.find(row => row[0] === 'L09')[1];
  const {verdict} = collect('X07', [stopRequest, e('page.crash', 'page'), stop, r('INTERRUPTED')]);
  assert.equal(verdict.initiating_event, 'UNKNOWN');
  assert.equal(verdict.operation_result, 'INTERRUPTED');
});
test('X08 an unconnected action timeout cannot mask a later evaluate error', () => {
  const [deadline, alive] = cases.find(row => row[0] === 'L08')[1];
  const {verdict} = collect('X08', [deadline, alive, e('evaluate.begin', 'page'),
    e('evaluate.error', 'page', {kind: 'generic_closed'})]);
  assert.equal(verdict.operation_result, 'FAIL');
  assert.equal(verdict.initiating_event, 'UNKNOWN');
});
test('X09 explicit close cannot explain an unrelated page error', () => {
  const {verdict} = collect('X09', [request('page', 'explicit'), e('evaluate.error', 'second'),
    e('page.close', 'page'), result('page', 'explicit')]);
  assert.equal(verdict.initiating_event, 'UNKNOWN');
  assert.equal(verdict.operation_result, 'FAIL');
});
test('X10 an observed process exit cannot explain an unrelated page error', () => {
  const [start] = cases.find(row => row[0] === 'L10')[1];
  const {verdict} = collect('X10', [start, exit, e('evaluate.error', 'second')]);
  assert.equal(verdict.initiating_event, 'UNKNOWN');
  assert.equal(verdict.observed_scope[0].event, 'PROCESS_EXIT_OBSERVED');
});
test('X11 descriptor closes and other listeners detach when one emitter fails to detach', () => {
  const {observer, file, spec} = recorder('X11', {});
  const page = new EventEmitter();
  page.off = () => { throw new Error('synthetic detach failure'); };
  const context = new EventEmitter();
  observer.coverage('host', 'coverage.begin');
  observer.attach('host', 'page', page);
  observer.attach('host', 'context', context);
  observer.coverage('host', 'coverage.end');
  const receipt = observer.finish();
  assert.equal(receipt.loss, 'OBSERVATION_DETACH_FAILED');
  assert.deepEqual(observer.finish(), receipt);
  assert.deepEqual(context.eventNames(), []);
  assert.doesNotThrow(() => page.emit('close'));
  const {verdict} = preserve(file, spec, receipt);
  assert.equal(verdict.evidence_quality, 'PARTIAL');
});
test('X12 synchronization failure at finalization cannot yield complete evidence', () => {
  const {observer, file, spec} = recorder('X12', {});
  observer.coverage('host', 'coverage.begin');
  for (const event of cases[0][1]) observer.ingest('host', event);
  observer.coverage('host', 'coverage.end');
  const sync = fs.fdatasyncSync;
  let receipt;
  try {
    fs.fdatasyncSync = () => { throw new Error('synthetic synchronization failure'); };
    receipt = observer.finish();
  } finally {
    fs.fdatasyncSync = sync;
  }
  assert.equal(receipt.loss, 'JOURNAL_FLUSH_FAILED');
  assert.equal(readJournal(file).reason, 'JOURNAL_RECEIPT_MISSING');
  const {verdict} = preserve(file, spec, receipt);
  assert.equal(verdict.evidence_quality, 'PARTIAL');
  assert.equal(verdict.initiating_event, 'UNKNOWN');
});
test('X13 rejects duplicate registration of a single emitter as different pages', () => {
  const {observer, file, spec} = recorder('X13', {});
  const page = new EventEmitter();
  observer.coverage('host', 'coverage.begin');
  observer.attach('host', 'page', page);
  assert.throws(() => observer.attach('host', 'second', page), /duplicate/);
  page.emit('close');
  observer.coverage('host', 'coverage.end');
  const {verdict} = preserve(file, spec, observer.finish());
  assert.deepEqual(verdict.observed_scope.map(row => row.target_id), ['page']);
});
test('X14 a deadline reported after operation and teardown cannot overwrite operation success', () => {
  const [deadline] = cases.find(row => row[0] === 'L08')[1];
  const {verdict} = collect('X14', [...cases[0][1], deadline]);
  assert.equal(verdict.operation_result, 'PASS');
});
test('X15 a confirmed test timeout interrupts the already active evaluation', () => {
  const [deadline, ...cleanup] = cases.find(row => row[0] === 'L07')[1];
  const {verdict} = collect('X15', [e('evaluate.begin', 'page'), deadline,
    e('evaluate.error', 'page', {kind: 'generic_closed'}), r('TIMEOUT'), ...cleanup]);
  assert.equal(verdict.initiating_event, 'TEST_TIMEOUT');
  assert.equal(verdict.operation_result, 'TIMEOUT');
});
test('X16 a new evaluation after a test deadline still records its own failure', () => {
  const [deadline, ...cleanup] = cases.find(row => row[0] === 'L07')[1];
  const {verdict} = collect('X16', [deadline, e('evaluate.begin', 'page'),
    e('evaluate.error', 'page', {kind: 'generic_closed'}), r('TIMEOUT'), ...cleanup]);
  assert.equal(verdict.operation_result, 'FAIL');
});
test('X17 contradictory exit records for one process identity are invalid', () => {
  const [start, finish, failure] = cases.find(row => row[0] === 'L10')[1];
  const normal = e('process.exit', 'process', {...start.payload, code: 0, signal: null});
  const {verdict} = collect('X17', [start, normal, finish, failure]);
  assert.equal(verdict.initiating_event, 'UNKNOWN');
  assert.equal(verdict.operation_result, 'FAIL');
  assert.equal(verdict.evidence_quality, 'INVALID');
  assert.ok(verdict.issues.some(issue => issue.reason === 'DUPLICATE_PROCESS_EXIT'));
});
