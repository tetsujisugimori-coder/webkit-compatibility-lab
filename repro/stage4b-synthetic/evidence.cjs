'use strict';
const {createHash} = require('node:crypto');
const {lstatSync, readdirSync, readFileSync, writeFileSync} = require('node:fs');
const {resolve, join} = require('node:path');
const {execFileSync} = require('node:child_process');
const {isDeepStrictEqual} = require('node:util');
const {CAPS, DEFAULTS, VARIANTS, correlate, realStartGate, runSuite} = require('./coordinator.cjs');
const digest = b => createHash('sha256').update(b).digest('hex');
const sha = /^[0-9a-f]{40}$/;
const positiveNumber = /^[1-9][0-9]*$/;
const MIN_OFFLINE_TESTS = 30;
const REQUIRED_TESTS = [
  'complete, headers-only, quarantined and worker failure are separate',
  'scope and time caps cannot be bypassed via public input',
  'public state distinguishes null, unsupported and read error',
  'browser contract reads one fixed marker on a blank page',
  'browser contract distinguishes deadline, page notification and API error',
  'ELF preflight requires both SHA-256 and one matching GNU Build ID',
  'process monitor captures actual PID, exit code, close and byte streams',
  'process monitor preserves a deadline without claiming exit and records observed exit signals separately',
  'process monitor separates spawn refusal from exit and limits captured streams',
  'raw record audit rejects contradictory evidence even when reported verdict remains PASS',
];
const prefix = Object.freeze(['document','snapshot','request','headers']);
const extended = Object.freeze([...prefix,'body','ready']);
const expectations = Object.freeze({
  complete: {status:'COMPLETE', types:extended, quarantine:[], body:1, ready:true},
  'headers-only': {status:'INCOMPLETE', types:prefix, quarantine:[], body:0, ready:false},
  'late-document': {status:'INCOMPLETE', types:extended, quarantine:['OTHER_DOCUMENT','OTHER_DOCUMENT'], body:0, ready:false},
  malformed: {status:'INCOMPLETE', types:extended, quarantine:['IDENTITY_OR_SEQUENCE','INVALID_READY_CHAIN'], body:0, ready:false},
  'worker-error': {status:'WORKER_ERROR', types:prefix, quarantine:[], body:0, ready:false},
  deadline: {status:'INCOMPLETE', types:prefix, quarantine:[], body:0, ready:false},
});
function validateFixtureBatch(report) {
  const failures = [];
  if (report?.schema !== 1 || report.mode !== 'synthetic' || typeof report.runId !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(report.runId) || !isDeepStrictEqual(report.caps,CAPS) ||
      !isDeepStrictEqual(report.real,realStartGate()) || report.attemptsPerVariant !== 1 ||
      !Array.isArray(report.cases) || report.cases.length !== VARIANTS.length) return ['BATCH_IDENTITY_OR_CENSUS'];
  if (!Object.entries(CAPS).every(([key, limit]) =>
    Number.isInteger(report.bounds?.[key]) && report.bounds[key] > 0 && report.bounds[key] <= limit))
    return ['INVALID_OBSERVATION_BOUNDS'];
  const threads = new Set();
  for (const [index, variant] of VARIANTS.entries()) {
    const row = report.cases[index], e = expectations[variant], caseId = 'case-' + (index + 1);
    const error = code => failures.push(variant + ':' + code);
    if (!row || row.runId !== report.runId || row.caseId !== caseId || row.variant !== variant ||
        row.attempt !== 1 || row.status !== e.status) {error('FIXTURE_IDENTITY_OR_RESULT'); continue;}
    const fault = variant === 'worker-error', deadline = variant === 'deadline';
    if (row.stop !== (deadline ? 'OBSERVATION_DEADLINE' : 'WORKER_EXIT') ||
        !row.worker || row.worker.startup !== 'THREAD_CREATED' || row.worker.onlineObserved !== true ||
        !Number.isInteger(row.worker.threadId) || row.worker.threadId <= 0 || threads.has(row.worker.threadId) ||
        row.worker.exitCode !== (fault || deadline ? 1 : 0) ||
        row.worker.cleanup !== (deadline ? 'CONFIRMED' : 'NOT_NEEDED') ||
        row.worker.cleanupError !== null || row.worker.error !== (fault ? 'intentional synthetic worker fault' : null)) error('WORKER_STOP_EVIDENCE');
    threads.add(row.worker?.threadId);
    const expectedStdout = Buffer.from('synthetic fixture ' + variant + '\n').toString('base64');
    const expectedStderr = fault ? Buffer.from('planned synthetic fault\n').toString('base64') : '';
    if (row.streamsEncoding !== 'base64' || row.streamsTruncated !== false ||
        row.stdout !== expectedStdout || row.stderr !== expectedStderr) error('STREAM_EVIDENCE');
    if (!Array.isArray(row.receipts) || !isDeepStrictEqual(row.receipts.map(x => x?.payload?.kind), e.types) ||
        row.receipts.some((r,i) => r.hostSeq !== i+1 || r.payload.originSeq !== i+1 ||
          !Number.isFinite(r.receivedMs) || r.receivedMs < 0 ||
          (i > 0 && r.receivedMs < row.receipts[i-1].receivedMs))) {
      error('RAW_RECEIPT_CHAIN'); continue;
    }
    const {observationBudgetMs: budget, observationEndMs: end, elapsedMs: elapsed} = row;
    if (![budget, end, elapsed].every(Number.isFinite) || budget <= 0 || budget > report.bounds.variantMs ||
        end < 0 || elapsed < end || (deadline ? end < budget : end >= budget) ||
        row.receipts.some(r => r.receivedMs >= budget || r.receivedMs > end))
      error('RAW_OBSERVATION_TIMELINE');
    if (row.receipts.some(({payload:x},i) =>
      x.runId !== report.runId || x.caseId !== (variant === 'malformed' && i === 4 ? 'unrelated' : caseId) ||
      x.frameId !== 'frame-1' || x.documentId !== (variant === 'late-document' && i >= 4 ? 'document-former' : 'document-current') ||
      (['request','headers','body'].includes(x.kind) && x.requestId !== 'request-1') ||
      (x.kind === 'headers' && x.status !== 200) ||
      (x.kind === 'snapshot' && !isDeepStrictEqual(x.value,{status:'SYNTHETIC',marker:'fixture-state'})))) error('RAW_FIXTURE_VALUES');
    const actual = correlate(row.receipts, {runId:report.runId, caseId});
    if (!isDeepStrictEqual(row.evidence,actual) || !actual.documentBound || !actual.snapshotObserved ||
        actual.requestsOpened !== 1 || actual.responseHeaders !== 1 || actual.responseBody !== e.body ||
        actual.readyObserved !== e.ready ||
        !isDeepStrictEqual(actual.quarantined.map(x => x.reason),e.quarantine)) error('CORRELATED_EVIDENCE');
  }
  return failures;
}
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', {flag: 'wx'});
function assertDirectory(root) {
  if (!lstatSync(root).isDirectory()) throw new Error('expected private evidence directory');
}
function commitIdentity() {
  const [head, tree, parent] = execFileSync('git', ['show', '-s', '--format=%H%n%T%n%P', 'HEAD'], {
    encoding:'utf8', timeout:3000, stdio:['ignore','pipe','pipe'],
  }).trimEnd().split('\n');
  return {head, tree, parent, eventSha:process.env.GITHUB_SHA ?? null,
    run:process.env.GITHUB_RUN_ID ?? null, attempt:process.env.GITHUB_RUN_ATTEMPT ?? null,
    event:process.env.GITHUB_EVENT_NAME ?? null};
}
function validateTestLog(output) {
  const lines = output.trimEnd().split('\n');
  const plan = lines.findIndex(line => /^1\.\.[1-9][0-9]*$/.test(line));
  if (lines[0] !== 'TAP version 13' || plan < 0 || lines.some(line => /^\s*Bail out!/i.test(line))) return false;
  const count = Number(lines[plan].slice(3));
  const cases = lines.slice(1, plan).filter(line => /^(?:not )?ok\b/.test(line));
  const titles = new Set(cases.map(line => line.replace(/^(?:not )?ok [0-9]+ - /, '')));
  const footer = lines.slice(plan + 1).filter(line => !line.startsWith('# duration_ms '));
  return count >= MIN_OFFLINE_TESTS && count === cases.length && titles.size === count &&
    REQUIRED_TESTS.every(title => titles.has(title)) &&
    cases.every((line, index) => line.startsWith('ok ' + (index + 1) + ' - ') && !/ # (?:SKIP|TODO)\b/i.test(line)) &&
    isDeepStrictEqual(footer, ['# tests ' + count, '# suites 0', '# pass ' + count,
      '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0']);
}
function validateEvidenceRecords(raw, trusted) {
  const failures = [];
  if (![trusted?.head, trusted?.tree, trusted?.parent, trusted?.eventSha].every(v => typeof v === 'string' && sha.test(v)) ||
      ![trusted.run, trusted.attempt].every(v => typeof v === 'string' && positiveNumber.test(v)) ||
      trusted.event !== 'pull_request') return ['TRUSTED_CHECKOUT_OR_CI_IDENTITY'];
  if (raw('commit-tree-parent.txt') !== [trusted.head, trusted.tree, trusted.parent, ''].join('\n'))
    failures.push('GIT_IDENTITY_MISMATCH');
  if (raw('ci-run.txt') !== [trusted.run, trusted.attempt, trusted.event, trusted.eventSha, ''].join('\n'))
    failures.push('CI_RUN_IDENTITY_MISMATCH');
  try {
    if (!isDeepStrictEqual(JSON.parse(raw('checkout.json')), trusted)) failures.push('CHECKOUT_IDENTITY_MISMATCH');
  } catch { failures.push('INVALID_CHECKOUT_JSON'); }
  if (raw('test.exit') !== '0\n' || raw('test.stderr') !== '' || !validateTestLog(raw('test.stdout')))
    failures.push('TEST_LOG_OR_EXIT_MISMATCH');
  if (['entry.stdout', 'entry.stderr'].some(name => raw(name) !== '') || raw('entry.exit') !== '0\n')
    failures.push('ENTRY_LOG_OR_EXIT_MISMATCH');
  try {
    const report = JSON.parse(raw('report.json'));
    if (!isDeepStrictEqual(report?.checkout, trusted)) failures.push('REPORT_CHECKOUT_MISMATCH');
    if (!isDeepStrictEqual(report?.bounds, DEFAULTS) ||
        report?.syntheticFixtureVerdict !== 'PASS' || !isDeepStrictEqual(report?.syntheticFixtureFailures, []) ||
        validateFixtureBatch(report).length !== 0) failures.push('REPORT_CASE_CONTENT_MISMATCH');
  } catch { failures.push('INVALID_REPORT_JSON_OR_CONTENT'); }
  return failures;
}
function manifest(root) {
  assertDirectory(root);
  const names = readdirSync(root).sort();
  if (names.includes('manifest.json')) throw new Error('previous manifest must remain unchanged');
  const bytesByName = new Map(names.map(name => {
    if (!/^[a-zA-Z0-9_.-]+$/.test(name)) throw new Error('unexpected evidence name');
    const file = join(root,name);
    if (!lstatSync(file).isFile()) throw new Error('evidence entry is not a regular file');
    return [name, readFileSync(file)];
  }));
  const files = Object.fromEntries([...bytesByName].map(([name, bytes]) =>
    [name, {size:bytes.length, sha256:digest(bytes)}]));
  const required = ['commit-tree-parent.txt','ci-run.txt','checkout.json','test.stdout','test.stderr','test.exit',
    'entry.stdout','entry.stderr','entry.exit','report.json'];
  let consistencyErrors = required.filter(name => !bytesByName.has(name)).map(name => 'MISSING:' + name);
  if (consistencyErrors.length === 0) {
    try {
      consistencyErrors = validateEvidenceRecords(name => bytesByName.get(name).toString('utf8'), commitIdentity());
    } catch {
      consistencyErrors = ['TRUSTED_CHECKOUT_UNAVAILABLE'];
    }
  }
  const consistent = consistencyErrors.length === 0;
  const evidenceState = consistent ? 'EXPECTED_SYNTHETIC_RECORDS' : 'PARTIAL';
  write(join(root,'manifest.json'), {schema:2, scope:'offline checks only', evidenceState, inventoryOnly:true,
    contentConsistency: consistent ? 'PASS' : 'FAIL', consistencyErrors, files});
  return consistent;
}
async function run(mode, root) {
  assertDirectory(root);
  if (mode === 'manifest') {
    if (!manifest(root)) process.exitCode = 1;
    return;
  }
  if (!['synthetic','real'].includes(mode)) throw new Error('unexpected run mode');
  const identity = commitIdentity();
  write(join(root,'checkout.json'), identity);
  if (mode === 'real') {
    write(join(root,'report.json'), realStartGate());
    process.exitCode = 2;
    return;
  }
  const report = await runSuite();
  report.checkout = identity;
  report.syntheticFixtureFailures = validateFixtureBatch(report);
  report.syntheticFixtureVerdict = report.syntheticFixtureFailures.length === 0 ? 'PASS' : 'FAIL';
  write(join(root,'report.json'), report);
  if (report.syntheticFixtureVerdict !== 'PASS') process.exitCode = 1;
}
if (require.main === module) {
  const [mode, directory, ...extra] = process.argv.slice(2);
  if (!directory || extra.length !== 0) throw new Error('expected mode and dedicated output directory');
  run(mode, resolve(directory)).catch(error => { console.error(error); process.exitCode = 1; });
}
module.exports = {manifest, validateFixtureBatch, validateEvidenceRecords};
