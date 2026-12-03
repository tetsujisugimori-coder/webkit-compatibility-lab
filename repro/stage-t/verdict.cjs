'use strict';

const {before, id, inTarget, matchesTarget, ns, object, own, results, statuses,
  targetContext, terminations, validateSpec} = require('./contract.cjs');

const closureEvent = {page: 'page.close', context: 'context.close', browser: 'browser.disconnected'};
const abnormalEvents = ['page.crash', 'evaluate.error', 'page.close', 'context.close', 'browser.disconnected'];
const deadlines = ['test', 'action', 'assertion', 'global', 'external'];
const processRoles = ['browser', 'web_process', 'runner_worker', 'synthetic_child'];
const cleanupPhases = ['test', 'cleanup', 'supervisor'];

function validPayload(spec, row) {
  const data = row.payload;
  if (!object(data)) return false;
  if (row.observation_status !== 'OBSERVED') return typeof data.reason === 'string' && !!data.reason.trim();
  switch (row.event_type) {
    case 'coverage.begin':
    case 'coverage.end':
    case 'coverage.heartbeat':
      return Array.isArray(data.scope) && data.scope.length === spec.sources[row.source_id].scope.length &&
        spec.sources[row.source_id].scope.every(target => data.scope.includes(target));
    case 'coverage.gap':
      return typeof data.reason === 'string' && !!data.reason.trim();
    case 'operation.result':
      return results.includes(data.result);
    case 'deadline.reached':
      return deadlines.includes(data.kind) && data.confirmed === true;
    case 'close.request':
      return id(data.correlation_id) && id(data.caller) && id(data.reason) &&
        ['explicit', 'cleanup'].includes(data.intent);
    case 'close.result':
    case 'external.stop.confirmed':
      return id(data.correlation_id) && typeof data.ok === 'boolean';
    case 'external.stop.request':
      return id(data.correlation_id) && id(data.caller) && id(data.reason);
    case 'process.start':
    case 'process.exit': {
      const outcome = row.event_type === 'process.start' ||
        (Number.isInteger(data.code) && data.signal === null) ||
        (data.code === null && id(data.signal));
      return outcome && Number.isInteger(data.pid) && data.pid > 0 &&
        (data.parent_pid === null || (Number.isInteger(data.parent_pid) && data.parent_pid > 0 && data.parent_pid !== data.pid)) &&
        (data.start_id === null || id(data.start_id)) && (data.role === null || processRoles.includes(data.role)) &&
        typeof data.owned === 'boolean';
    }
    case 'worker.delivery':
      return ['accepted', 'rejected', 'received'].includes(data.disposition) && typeof data.synthetic === 'boolean' &&
        Number.isSafeInteger(data.current_generation) && data.current_generation >= 0 &&
        Number.isSafeInteger(row.mount_generation) && id(row.document_id);
    case 'page.worker':
      return own(spec.targets, data.worker_id) && spec.targets[data.worker_id].kind === 'worker' &&
        spec.targets[data.worker_id].parent === row.target_id;
    case 'document.mount':
    case 'document.dispose':
      return id(row.document_id) && Number.isSafeInteger(row.mount_generation);
    default:
      return true;
  }
}

function readEvents(spec, evidence, issues) {
  const valid = [];
  const sources = new Map(Object.keys(spec.sources).map(key => [key, new Map()]));
  let received = -1n;
  let receiveSeq = 0;
  const mark = (quality, reason) => issues.push({quality, reason});
  for (const row of evidence.events) {
    if (!object(row) || row.schema_version !== 1 || row.run_id !== spec.run_id || row.attempt !== spec.attempt ||
        row.test_id !== spec.test_id || row.operation_id !== spec.operation_id || !sources.has(row.source_id) ||
        row.clock_domain !== spec.sources[row.source_id].clock_domain || !ns(row.source_mono_ns) ||
        !ns(row.received_mono_ns) || typeof row.utc !== 'string' || !Number.isFinite(Date.parse(row.utc)) ||
        !Number.isSafeInteger(row.source_seq) || row.source_seq < 1 ||
        !Number.isSafeInteger(row.received_seq) || row.received_seq <= receiveSeq ||
        !matchesTarget(spec, row) || !statuses.includes(row.observation_status) ||
        !cleanupPhases.includes(row.phase) || (row.evidence_ref !== null && !id(row.evidence_ref)) ||
        (row.document_id !== null && !id(row.document_id)) ||
        (row.mount_generation !== null && (!Number.isSafeInteger(row.mount_generation) || row.mount_generation < 0)) ||
        !Object.entries(targetContext(spec, row.target_id)).every(([field, expected]) => row[field] === expected) ||
        !validPayload(spec, row)) {
      mark('INVALID', 'INVALID_EVENT');
      continue;
    }
    if (row.received_seq !== receiveSeq + 1) mark('PARTIAL', 'RECEIVE_SEQUENCE_GAP');
    receiveSeq = row.received_seq;
    const now = BigInt(row.received_mono_ns);
    if (now < received) mark('INVALID', 'RECEIVE_CLOCK_REVERSED');
    received = now;
    const source = sources.get(row.source_id);
    if (source.has(row.source_seq)) {
      mark('INVALID', 'DUPLICATE_SOURCE_SEQUENCE');
      continue;
    }
    source.set(row.source_seq, row);
    valid.push(row);
  }
  for (const source of sources.values()) {
    const rows = [...source.values()].sort((a, b) => a.source_seq - b.source_seq);
    if (rows[0]?.event_type !== 'coverage.begin' || rows.at(-1)?.event_type !== 'coverage.end' ||
        rows[0].observation_status !== 'OBSERVED' || rows.at(-1).observation_status !== 'OBSERVED') {
      mark('PARTIAL', 'UNTERMINATED_COVERAGE');
    }
    for (const [index, row] of rows.entries()) {
      const prev = rows[index - 1];
      if (row.source_seq !== index + 1) mark('PARTIAL', 'SOURCE_SEQUENCE_GAP');
      if (prev && before(row, prev)) mark('INVALID', 'SOURCE_CLOCK_REVERSED');
      if ((row.event_type === 'coverage.begin' && index !== 0) ||
          (row.event_type === 'coverage.end' && index !== rows.length - 1)) mark('INVALID', 'COVERAGE_ORDER');
      if (row.event_type === 'coverage.gap' || ['UNAVAILABLE', 'UNKNOWN'].includes(row.observation_status)) {
        mark('PARTIAL', row.payload.reason);
      }
    }
  }
  return valid;
}

function pairEvents(rows, startType, endType, issues) {
  const starts = rows.filter(row => row.event_type === startType);
  const ends = rows.filter(row => row.event_type === endType);
  const pairs = [];
  for (const start of starts) {
    const key = start.payload.correlation_id;
    const matches = ends.filter(row => row.payload.correlation_id === key);
    if (starts.filter(row => row.payload.correlation_id === key).length !== 1 || matches.length > 1 ||
        matches.some(row => row.target_id !== start.target_id || before(row, start))) {
      issues.push({quality: 'INVALID', reason: 'CONTRADICTORY_CORRELATION'});
    } else if (!matches.length) {
      issues.push({quality: 'PARTIAL', reason: 'MISSING_CORRELATION_RESULT'});
    } else if (matches[0].payload.ok && before(start, matches[0])) {
      pairs.push([start, matches[0]]);
    }
  }
  if (ends.some(end => !starts.some(start => start.payload.correlation_id === end.payload.correlation_id))) {
    issues.push({quality: 'PARTIAL', reason: 'MISSING_CORRELATION_REQUEST'});
  }
  return pairs;
}

function processEvidence(rows, issues) {
  const starts = rows.filter(row => row.event_type === 'process.start');
  const endings = rows.filter(row => row.event_type === 'process.exit');
  const verified = [];
  const contradicted = new Set();
  for (const end of endings) {
    if (endings.filter(row => row.target_id === end.target_id).length > 1) {
      if (!contradicted.has(end.target_id)) issues.push({quality: 'INVALID', reason: 'DUPLICATE_PROCESS_EXIT'});
      contradicted.add(end.target_id);
      continue;
    }
    const {pid, start_id, parent_pid, role, owned} = end.payload;
    const matching = starts.filter(row => row.target_id === end.target_id);
    const start = matching[0];
    if (matching.length === 1 && start_id && role && owned && start.payload.owned &&
        start.payload.pid === pid && start.payload.start_id === start_id && start.payload.role === role &&
        parent_pid !== null && start.payload.parent_pid === parent_pid && before(start, end)) {
      verified.push(end);
    } else {
      issues.push({quality: 'PARTIAL', reason: 'UNVERIFIED_PROCESS_IDENTITY'});
    }
  }
  return verified;
}

function evaluationInterruptedByTestTimeout(error, rows, timeoutResults) {
  if (error.payload.kind !== 'generic_closed' || !timeoutResults.some(result => before(error, result))) return false;
  const earlier = rows.filter(row => row.target_id === error.target_id && before(row, error) &&
    ['evaluate.begin', 'evaluate.end', 'evaluate.error'].includes(row.event_type));
  const active = earlier.filter(row => row.event_type === 'evaluate.begin' &&
    earlier.every(other => other === row || before(other, row)));
  if (active.length !== 1) return false;
  return rows.some(row => row.event_type === 'deadline.reached' && row.payload.kind === 'test' &&
    before(active[0], row) && before(row, error));
}

function operationResult(rows) {
  const declared = rows.filter(row => row.event_type === 'operation.result');
  const has = status => declared.some(row => row.payload.result === status);
  const deadline = rows.some(row => row.event_type === 'deadline.reached' &&
    !declared.some(result => result.payload.result === 'PASS' && before(result, row)));
  const timeoutResults = declared.filter(row => row.payload.result === 'TIMEOUT');
  if (has('FAIL') || rows.some(row => row.event_type === 'evaluate.error' && row.phase === 'test' &&
    !evaluationInterruptedByTestTimeout(row, rows, timeoutResults))) return 'FAIL';
  if (has('TIMEOUT') || deadline) return 'TIMEOUT';
  if (has('INTERRUPTED') || rows.some(row => row.event_type === 'page.crash')) return 'INTERRUPTED';
  if (has('PASS')) return 'PASS';
  return has('NOT_TESTED') && !has('UNKNOWN') ? 'NOT_TESTED' : 'UNKNOWN';
}

function classify(spec, evidence) {
  validateSpec(spec);
  if (!object(evidence) || !Array.isArray(evidence.events) ||
      !['COMPLETE', 'PARTIAL', 'INVALID', 'NOT_TESTED'].includes(evidence.quality)) {
    throw new TypeError('invalid evidence envelope');
  }
  const issues = [];
  if (evidence.quality !== 'COMPLETE') issues.push({quality: evidence.quality, reason: evidence.reason});
  const valid = evidence.quality === 'NOT_TESTED' && evidence.events.length === 0 ? [] :
    readEvents(spec, evidence, issues);
  if (evidence.quality === 'NOT_TESTED' && evidence.events.length) {
    issues.push({quality: 'INVALID', reason: 'EVENTS_MARKED_NOT_TESTED'});
  }
  const rows = valid.filter(row => row.observation_status === 'OBSERVED');
  const observed = rows.filter(row => own(terminations, row.event_type)).map(row => ({
    event: terminations[row.event_type], scope: spec.targets[row.target_id].kind,
    target_id: row.target_id, received_seq: row.received_seq,
  }));
  const candidates = [];
  const add = (kind, row, through = row, affected = null) => candidates.push({kind, row, through, affected});
  const cleanup = rows.filter(row => row.event_type === 'cleanup.begin');
  const cleanupEnd = rows.filter(row => row.event_type === 'cleanup.end');
  const completed = rows.filter(row => row.event_type === 'operation.result' && row.payload.result === 'PASS');
  for (const [request, result] of pairEvents(rows, 'close.request', 'close.result', issues)) {
    const notice = rows.filter(row => row.target_id === request.target_id &&
      row.event_type === closureEvent[spec.targets[request.target_id].kind]);
    if (notice.length !== 1 || !before(request, notice[0])) continue;
    if (request.payload.intent === 'explicit' && request.phase === 'test') add('EXPLICIT_CLOSE', request, notice[0], request.target_id);
    const begin = cleanup.find(row => before(row, request));
    if (request.payload.intent === 'cleanup' && request.phase === 'cleanup' && begin &&
        completed.some(row => before(row, begin)) &&
        cleanupEnd.some(row => before(result, row) && before(notice[0], row))) {
      add('EXPECTED_TEARDOWN', begin, notice[0], request.target_id);
    }
  }
  for (const row of rows.filter(row => row.event_type === 'deadline.reached' && row.payload.kind === 'test')) {
    if (!completed.some(done => before(done, row)) &&
        (cleanup.some(begin => before(row, begin)) || rows.some(event =>
          event.event_type === 'evaluate.error' && before(row, event)))) add('TEST_TIMEOUT', row);
  }
  for (const [request, confirmed] of pairEvents(rows, 'external.stop.request', 'external.stop.confirmed', issues)) {
    add('EXTERNAL_STOP', request, confirmed);
  }
  for (const row of processEvidence(rows, issues)) {
    observed.push({event: 'PROCESS_EXIT_OBSERVED', scope: 'process', target_id: row.target_id,
      received_seq: row.received_seq});
    // Require a manifest binding to the affected scope and independent downstream evidence.
    const affected = spec.targets[row.target_id].affects;
    if (row.payload.code === 0 || !affected || row.payload.role === 'synthetic_child') continue;
    const isRunner = row.payload.role === 'runner_worker';
    const affectedKind = spec.targets[affected].kind;
    if (isRunner ? affected !== spec.runner_id :
      !['browser', 'context', 'page'].includes(affectedKind)) continue;
    const relevant = event => isRunner ?
      event.event_type === 'operation.result' && ['FAIL', 'INTERRUPTED'].includes(event.payload.result) :
      abnormalEvents.includes(event.event_type) && inTarget(spec, event.target_id, affected);
    if (rows.some(event => relevant(event) && before(row, event))) {
      add('PROCESS_EXIT', row, row, isRunner ? null : affected);
    }
  }
  const quality = ['INVALID', 'PARTIAL', 'NOT_TESTED'].find(level => issues.some(issue => issue.quality === level)) ??
    'COMPLETE';
  const possible = candidates.filter(candidate =>
    candidates.every(other => candidate === other || candidate.row === other.row ||
      before(candidate.through, other.row)) &&
    rows.filter(row => abnormalEvents.includes(row.event_type)).every(row => {
      const expectedNotice = row === candidate.through;
      const anchor = candidate.kind === 'EXTERNAL_STOP' ? candidate.through : candidate.row;
      if (candidate.affected && !inTarget(spec, row.target_id, candidate.affected)) return false;
      if (candidate.kind === 'EXPECTED_TEARDOWN' || candidate.kind === 'EXPLICIT_CLOSE') {
        if (row.event_type === 'page.crash' && !before(candidate.through, row)) return false;
        if (candidate.kind === 'EXPECTED_TEARDOWN' && row.event_type === 'evaluate.error') return false;
      }
      return expectedNotice || before(anchor, row);
    }));
  const cause = quality === 'COMPLETE' && possible.length && possible.every(item => item.kind === possible[0].kind) ?
    possible[0] : null;
  return {
    observed_scope: observed.sort((a, b) => a.received_seq - b.received_seq),
    initiating_event: cause?.kind ?? 'UNKNOWN',
    initiating_event_ref: cause ? cause.row.received_seq : null,
    ordering: candidates.length && !possible.length ? 'UNORDERED_OR_CONFLICTING' :
      cause ? 'ESTABLISHED' : 'UNKNOWN',
    operation_result: quality === 'NOT_TESTED' ? 'NOT_TESTED' : operationResult(rows),
    evidence_quality: quality, issues, root_cause: 'UNKNOWN',
    evidence_status: valid.filter(row => row.event_type === 'evidence.status').map(row => ({
      ...row.payload, status: row.observation_status, evidence_ref: row.evidence_ref,
    })),
    worker_delivery: rows.filter(row => row.event_type === 'worker.delivery').map(row => ({
      ...row.payload, target_id: row.target_id, document_id: row.document_id, generation: row.mount_generation,
      received_seq: row.received_seq,
    })),
  };
}

module.exports = {classify};
