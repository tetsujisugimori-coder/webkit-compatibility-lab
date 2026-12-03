'use strict';

const targets = {
  runner: {kind: 'runner'}, browser: {kind: 'browser'}, context: {kind: 'context', parent: 'browser'},
  page: {kind: 'page', parent: 'context'}, second: {kind: 'page', parent: 'context'},
  worker: {kind: 'worker', parent: 'page'}, process: {kind: 'process', affects: 'page'},
};
const host = {clock_domain: 'collector', scope: Object.keys(targets)};
const remote = {clock_domain: 'remote', scope: ['runner']};
function manifest(test_id, more = {}) {
  return {run_id: 'stage-t2-synthetic', attempt: 1, test_id, operation_id: 'operation',
    runner_id: 'runner', targets, sources: {host}, ...more};
}

const e = (event_type, target_id = null, payload = {}, extra = {}) => ({event_type, target_id, payload, ...extra});
const r = result => e('operation.result', 'runner', {result});
const teardown = name => e('teardown.' + name, 'runner', {}, {phase: 'cleanup'});
const request = (target, intent, key = 'close-1') => e(
  intent === 'cleanup' ? 'cleanup.close.request' : 'close.request', target,
  {intent, correlation_id: key, caller: 'fixture', reason: 'synthetic-control'},
  {phase: intent === 'cleanup' ? 'cleanup' : 'test'});
const result = (target, intent, key = 'close-1') => e(
  intent === 'cleanup' ? 'cleanup.close.result' : 'close.result', target, {correlation_id: key, ok: true},
  {phase: intent === 'cleanup' ? 'cleanup' : 'test'});
const error = () => e('evaluate.error', 'page', {kind: 'generic_closed'});
const deadline = kind => e('deadline.reached', 'runner', {kind, confirmed: true});
const stopRequest = e('external.stop.request', 'runner', {correlation_id: 'stop-1', caller: 'supervisor', reason: 'cancel'});
const stop = e('external.stop.confirmed', 'runner', {correlation_id: 'stop-1', ok: true});
const owner = {pid: 1234, parent_pid: 1200, owned: true, start_id: 'launch-1', role: 'web_process'};
const exit = e('process.exit', 'process', {...owner, code: null, signal: 'SIGTERM'});
const begin = e('process.start', 'process', owner);
const unavailable = e('evidence.status', null, {artifact: 'dom', reason: 'PAGE_ALREADY_CLOSED'},
  {observation_status: 'UNAVAILABLE', evidence_ref: 'dom'});
const closeStack = [e('page.close', 'page'), e('page.close', 'second'),
  e('context.close', 'context'), e('browser.disconnected', 'browser')];
const oldWorker = e('worker.delivery', 'worker', {synthetic: true, current_generation: 2, disposition: 'rejected'},
  {document_id: 'doc', mount_generation: 1});
const currentWorker = e('worker.delivery', 'worker', {synthetic: false, current_generation: 2, disposition: 'accepted'},
  {document_id: 'doc', mount_generation: 2});

// These rows specify expected outputs from Issue #30 independently of classify().
const cases = [
  ['L01', [r('PASS'), teardown('begin'), request('page', 'cleanup'), e('page.close', 'page'),
    result('page', 'cleanup'), teardown('end')], 'EXPECTED_TEARDOWN', 'PASS', 'COMPLETE', ['PAGE_CLOSE_OBSERVED']],
  ['L02', [request('page', 'explicit'), e('page.close', 'page'), result('page', 'explicit'), r('PASS')],
    'EXPLICIT_CLOSE', 'PASS', 'COMPLETE', ['PAGE_CLOSE_OBSERVED']],
  ['L03', [request('context', 'explicit'), e('context.close', 'context'), e('page.close', 'page'),
    result('context', 'explicit'), r('PASS')], 'EXPLICIT_CLOSE', 'PASS', 'COMPLETE',
    ['CONTEXT_CLOSE_OBSERVED', 'PAGE_CLOSE_OBSERVED']],
  ['L04', [request('browser', 'explicit'), ...closeStack, result('browser', 'explicit'), r('PASS')],
    'EXPLICIT_CLOSE', 'PASS', 'COMPLETE', ['PAGE_CLOSE_OBSERVED', 'PAGE_CLOSE_OBSERVED',
      'CONTEXT_CLOSE_OBSERVED', 'BROWSER_DISCONNECTED_OBSERVED']],
  ['L05', [e('page.crash', 'page')], 'UNKNOWN', 'INTERRUPTED', 'COMPLETE', ['PAGE_CRASH_OBSERVED']],
  ['L06', [e('browser.disconnected', 'browser')], 'UNKNOWN', 'UNKNOWN', 'COMPLETE', ['BROWSER_DISCONNECTED_OBSERVED']],
  ['L07', [deadline('test'), teardown('begin'), request('page', 'cleanup'), e('page.close', 'page'),
    result('page', 'cleanup'), teardown('end')], 'TEST_TIMEOUT', 'TIMEOUT', 'COMPLETE', ['PAGE_CLOSE_OBSERVED']],
  ['L08', [deadline('action'), e('page.alive', 'page')], 'UNKNOWN', 'TIMEOUT', 'COMPLETE', []],
  ['L09', [stopRequest, stop, r('INTERRUPTED')], 'EXTERNAL_STOP', 'INTERRUPTED', 'COMPLETE', []],
  ['L10', [begin, exit, error()], 'PROCESS_EXIT', 'FAIL', 'COMPLETE', ['PROCESS_EXIT_OBSERVED']],
  ['L11', [begin, e('process.exit', 'process', {...owner, start_id: 'launch-2', role: null, code: 1, signal: null}),
    error()], 'UNKNOWN', 'FAIL', 'PARTIAL', []],
  ['L12', [e('worker.close', 'worker'), r('PASS')], 'UNKNOWN', 'PASS', 'COMPLETE', ['WORKER_CLOSE_OBSERVED']],
  ['L13', [oldWorker, r('PASS')], 'UNKNOWN', 'PASS', 'COMPLETE', []],
  ['L14', [currentWorker, e('page.pageerror', 'page', {message: 'worker error'})],
    'UNKNOWN', 'UNKNOWN', 'COMPLETE', []],
  ['L15', [e('switch.request', 'page'), e('switch.complete', 'page'), e('evaluate.begin', 'page'), error()],
    'UNKNOWN', 'FAIL', 'COMPLETE', []],
  ['L16', [e('coverage.gap', null, {reason: 'MONITOR_LOST'}, {source_seq: 3}), error()],
    'UNKNOWN', 'FAIL', 'PARTIAL', []],
  ['L17', [e('evaluate.begin', 'page', {}, {source_mono_ns: '99'}), error()],
    'UNKNOWN', 'FAIL', 'INVALID', []],
  ['L18', [error(), unavailable], 'UNKNOWN', 'FAIL', 'PARTIAL', []],
  ['L19', [deadline('test'), e('cleanup.begin', 'runner')], 'UNKNOWN', 'TIMEOUT', 'COMPLETE', [],
    {sources: {host, remote},
      remoteEvents: [stopRequest, stop]}],
  ['L20', [e('page.crash', 'page'), error(), r('PASS'), teardown('begin'), request('page', 'cleanup'),
    e('page.close', 'page'), result('page', 'cleanup'), teardown('end')],
    'UNKNOWN', 'FAIL', 'COMPLETE', ['PAGE_CRASH_OBSERVED', 'PAGE_CLOSE_OBSERVED']],
];

module.exports = {cases, closeStack, e, exit, host, manifest, r, request, result, teardown};
