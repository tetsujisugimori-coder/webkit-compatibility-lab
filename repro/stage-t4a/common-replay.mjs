import observation from './observation.cjs';
import contract from './evidence-contract.cjs';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {pathToFileURL} from 'node:url';

const safeTargets = {page: 'page.close', context: 'context.close', browser: 'browser.disconnected'};
const guardEvents = new Set(['observer.begin', 'observer.exit', 'adopted.exit',
  'scope.empty', 'external.cancel', 'guard.deadline', 'observer.force', 'observer.force_fixture',
  'observer.timeout', 'cleanup.timeout', 'signal.error', 'children.error',
  'wait.error', 'fork.error']);
const sourceVerdicts = new Set(['ON_TIME', 'LATE', 'MISSING', 'REVERSED',
  'PARTIAL', 'UNKNOWN', 'NOT_OBSERVED_WITHIN_WINDOW']);
const guardErrors = new Set(['observer.timeout', 'cleanup.timeout', 'signal.error',
  'children.error', 'wait.error', 'fork.error']);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isClock = (value) => typeof value === 'string' && /^(0|[1-9][0-9]{0,29})$/.test(value);
const isPid = (value) => Number.isSafeInteger(value) && value > 0;
const isSha = (value, length) => typeof value === 'string' && value.length === length && /^[a-f0-9]+$/.test(value);

function readJournal(filename) {
  const bytes = contract.readEvidenceFile(filename);
  return {bytes, rows: contract.parseJournal(bytes), sha256: sha(bytes)};
}

function optionalJson(filename) {
  try {
    return JSON.parse(contract.readEvidenceFile(filename).toString('utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function optionalReceipt(filename) {
  const receipt = optionalJson(filename);
  if (receipt !== undefined && !sourceVerdicts.has(receipt?.verdict?.status)) {
    throw new Error('malformed observer receipt');
  }
  return receipt ?? null;
}

function guardAssociation(directory, begin, guard, observer, plannedTrialId) {
  const receipt = optionalJson(path.join(directory, 'guard-receipt.json'));
  const bound = plannedTrialId !== undefined || Object.hasOwn(begin, 'guardJournalSchema') ||
    Object.hasOwn(begin, 'guardPid') || receipt !== undefined ||
    guard.rows.some((row) => Object.hasOwn(row, 'trialId') || Object.hasOwn(row, 'guardPid'));
  if (!bound) return {status: 'LEGACY_UNVERIFIED', receipt: null};
  if (begin.guardJournalSchema !== 1 || !contract.isTrialId(begin.runId) ||
      (plannedTrialId !== undefined && plannedTrialId !== begin.runId) ||
      !isPid(begin.guardPid) || begin.guardPid === begin.pid ||
      guard.rows.some((row) => row.trialId !== begin.runId || row.guardPid !== begin.guardPid ||
        (row.event === 'scope.empty' && row.pid !== begin.guardPid))) {
    throw new Error('guard journal trial association mismatch');
  }
  if (receipt === undefined) return {status: 'RECEIPT_UNAVAILABLE', receipt: null};
  const cleanExit = Number.isSafeInteger(receipt?.exitCode) && receipt.exitCode >= 0 &&
    receipt.exitCode <= 255 && receipt.signal === null;
  const signaled = receipt?.exitCode === null && typeof receipt.signal === 'string' && /^SIG[A-Z0-9]+$/.test(receipt.signal);
  if (receipt?.schema !== 1 || receipt.trialId !== begin.runId || receipt.guardPid !== begin.guardPid ||
      !isDeepStrictEqual(receipt.guard, {bytes: guard.bytes.length, sha256: guard.sha256}) ||
      !isDeepStrictEqual(receipt.observer, {bytes: observer.bytes.length, sha256: observer.sha256}) ||
      (!cleanExit && !signaled)) {
    throw new Error('guard source receipt mismatch');
  }
  return {status: 'RECEIPT_MATCHED', receipt};
}

function replayProjection(core, plan, rows, hasSourceTerminal) {
  const bytes = Buffer.from(rows.map((row) => JSON.stringify(row) + '\n').join(''));
  const sha256 = sha(bytes);
  const receipt = hasSourceTerminal ? {bytes: bytes.length, rows: rows.length, sha256} : null;
  return {data: core.replay(plan, bytes, receipt), sha256};
}

function projectObserver(core, input, receipt, plan, begin) {
  if (!input.rows.every((row, index) => row.runId === begin.runId && row.sequence === index + 1 &&
    isClock(row.seenNs) && ['supervisor', 'runner'].includes(row.source) && typeof row.event === 'string')) {
    throw new Error('observer journal contains a foreign identity, invalid clock or sequence');
  }
  if (input.rows.filter((row) => row.event === 'trial.begin').length !== 1) {
    throw new Error('observer start must be unique');
  }
  const exits = input.rows.filter((row) => row.source === 'supervisor' && row.event === 'child.close');
  if (receipt && (receipt.runId !== begin.runId || receipt.rows !== input.rows.length ||
      receipt.bytes !== input.bytes.length || receipt.sha256 !== input.sha256 ||
      receipt.target !== begin.target || receipt.mode !== begin.mode ||
      receipt.engineOrScenario !== begin.engineOrScenario ||
      exits.length !== 1 || exits[0] !== input.rows.at(-1))) {
    throw new Error('observer receipt or terminal disagrees with original journal');
  }
  const target = begin.target;
  let supervisorSeq = 0;
  const rows = input.rows.map((row) => {
    const runner = row.source === 'runner';
    if (runner && (!Number.isSafeInteger(row.tick) || row.tick < 0)) {
      throw new Error('malformed runner source clock');
    }
    const eventTarget = Object.keys(safeTargets).find((name) => safeTargets[name] === row.event);
    const payload = {originalSha256: input.sha256, originalRow: row.sequence};
    if (row.event === 'child.close') {
      const knownCode = Number.isSafeInteger(row.code) && row.code >= 0 && row.signal === null;
      const knownSignal = row.code === null && typeof row.signal === 'string' && /^SIG[A-Z0-9]+$/.test(row.signal);
      if (!knownCode && !knownSignal) throw new Error('malformed runner exit');
      Object.assign(payload, {code: row.code, signal: row.signal});
    }
    const type = row.event === 'child.close' ? 'runner.exit' : row.event;
    return {version: 'r6a-1', identity: plan.identity, source: row.source,
      target: row.event === 'page.crash' ? 'page' : eventTarget ?? (row.event.startsWith('close.') ? target : 'runner'),
      type, phase: 'test', sourceClock: plan.sources[row.source].clock,
      sourceNs: runner ? String(BigInt(row.tick) * 1_000n) : row.seenNs,
      sourceSeq: runner ? row.runnerSequence : ++supervisorSeq,
      receiverClock: plan.receiverClock, receivedNs: row.receivedNs ?? row.seenNs, receivedSeq: row.sequence, payload};
  });
  return replayProjection(core, plan, rows, receipt !== null);
}

function projectGuard(core, input, plan, observerPid) {
  const {rows} = input;
  const starts = rows.filter(({event}) => event === 'observer.begin');
  const exits = rows.filter(({event}) => event === 'observer.exit');
  const terminals = rows.filter(({event}) => event === 'scope.empty');
  const stopped = rows.filter(({event}) => ['external.cancel', 'guard.deadline', 'observer.force_fixture'].includes(event));
  const errors = rows.filter(({event}) => guardErrors.has(event)).map(({event}) => event);
  const malformed = rows.some((row, index) => !guardEvents.has(row.event) || !isPid(row.pid) ||
    !Number.isSafeInteger(row.atMs) || row.atMs < 0 || !Number.isSafeInteger(row.value) ||
    (index !== 0 && row.atMs < rows[index - 1].atMs));
  if (malformed || starts.length !== 1 || starts[0] !== rows[0] || starts[0].pid !== observerPid ||
    exits.length > 1 || (exits.length === 1 && exits[0].pid !== observerPid) ||
    stopped.length > 1 || (stopped.length === 1 && (stopped[0].pid !== observerPid ||
      (exits.length === 1 && rows.indexOf(stopped[0]) > rows.indexOf(exits[0])))) ||
    terminals.length > 1 || (terminals.length === 1 && (terminals[0] !== rows.at(-1) ||
      terminals[0].value !== 0 || terminals[0].pid === observerPid || exits.length !== 1))) {
    throw new Error('guard journal and observer identity or terminal disagree');
  }
  const projection = rows.map((row, index) => {
    const sequence = index + 1;
    const time = String(BigInt(row.atMs) * 1_000_000n);
    return {version: 'r6a-1', identity: plan.identity, source: 'guard', target: 'owned-scope',
      type: row.event, phase: 'test',
      sourceClock: plan.receiverClock, sourceNs: time, sourceSeq: sequence,
      receiverClock: plan.receiverClock, receivedNs: time, receivedSeq: sequence,
      payload: {originalSha256: input.sha256, originalRow: sequence, value: row.value, pid: row.pid}};
  });
  return {...replayProjection(core, plan, projection, terminals.length === 1 && errors.length === 0), errors};
}

export function replayGuardedTrial(core, directory, {commit, tree, deadlineMs = 250, plannedTrialId}) {
  if (!isSha(commit, 40) || !isSha(tree, 40) || !Number.isSafeInteger(deadlineMs) || deadlineMs < 1) {
    throw new Error('commit, tree and positive whole-millisecond deadline required');
  }
  const observer = readJournal(path.join(directory, 'trial', 'events.jsonl'));
  const guard = readJournal(path.join(directory, 'guard.jsonl'));
  const receipt = optionalReceipt(path.join(directory, 'trial', 'receipt.json'));
  const [begin] = observer.rows;
  if (begin?.source !== 'supervisor' || begin.event !== 'trial.begin' || !isPid(begin.pid) ||
    typeof begin.runId !== 'string' || !begin.runId || !Object.hasOwn(safeTargets, begin.target)) {
    throw new Error('observer trial start is missing or malformed');
  }
  const association = guardAssociation(directory, begin, guard, observer, plannedTrialId);
  const verification = observation.verifyReceipt(path.join(directory, 'trial'), begin, receipt, observer.bytes);
  const capture = verification?.capture;
  const completeReceipt = capture?.storage === 'PARTIAL' ? null : receipt;
  const fingerprints = observer.rows.filter(({source, event}) => source === 'supervisor' && event === 'environment.checked');
  if (fingerprints.length > 1 || (fingerprints.length === 1 && !isSha(fingerprints[0].fingerprint, 64))) {
    throw new Error('observer environment fingerprint is duplicate or malformed');
  }
  const name = path.basename(directory);
  const identity = {experiment: 't4a-guarded-projection', executionId: begin.runId, testId: name,
    attempt: 1, commit, tree, environmentFingerprint: fingerprints[0]?.fingerprint ?? 'UNKNOWN',
    mountId: 'blank-fixture', operationId: begin.mode};
  const plan = {execution: 'ran', profile: 'full', identity, receiverClock: 't4a-observer',
    sources: {supervisor: {clock: 't4a-observer', targets: ['runner']},
      runner: {clock: 't4a-runner', targets: ['runner', ...Object.keys(safeTargets)]}}};
  const guardPlan = {...plan, receiverClock: 't4a-guard',
    sources: {guard: {clock: 't4a-guard', targets: ['owned-scope']}}};
  const observed = projectObserver(core, observer, completeReceipt, plan, begin);
  const guarded = projectGuard(core, guard, guardPlan, begin.pid);
  const requests = core.observe(observed.data, plan, {source: 'runner', target: begin.target, type: 'close.request'});
  const request = requests.rows.length === 1 ? requests.rows[0] : undefined;
  const deadlineNs = request && String(BigInt(request.receivedNs) + BigInt(deadlineMs) * 1_000_000n);
  const notification = core.observe(observed.data, plan, {source: 'runner', target: begin.target,
    type: safeTargets[begin.target], applicable: Boolean(request), deadlineNs, afterReceiveSeq: request?.receivedSeq});
  const terminal = observer.rows.at(-1);
  const point = (ns) => ({clock: plan.receiverClock, ns});
  const receiverWindow = contract.evaluateWindow({
    request: request && point(request.receivedNs),
    receive: notification.rows.length === 1 ? point(notification.rows[0].receivedNs) : null,
    end: terminal?.event === 'child.close' ? point(terminal.seenNs) : null,
    boundary: capture?.observation === 'COMPLETE' ? 'CLEAN' :
      capture?.observation === 'PARTIAL' ? 'INTERRUPTED' : 'UNKNOWN',
    deadlineMs,
  });
  let notificationCoverage = notification.coverage;
  if (requests.coverage === 'PATH_ERROR' || (receipt && verification?.errors.length)) {
    notificationCoverage = 'PATH_ERROR';
  } else if (capture && request && notification.rows.length === 0 &&
      ['MISSING', 'DEADLINE', 'INTERRUPTED'].includes(notificationCoverage)) {
    notificationCoverage = receiverWindow === 'INTERRUPTED' || notificationCoverage === 'INTERRUPTED'
      ? 'INTERRUPTED'
      : receiverWindow === 'NOT_OBSERVED_BY_END' && verification.evidenceIntegrity === 'PASS'
        ? 'DEADLINE' : 'NOT_TESTED';
  }
  const runnerExit = core.observe(observed.data, plan, {source: 'supervisor', target: 'runner', type: 'runner.exit'});
  const guardEvent = (type, cardinality) => core.observe(guarded.data, guardPlan,
    {source: 'guard', target: 'owned-scope', type, cardinality});
  const observerEvent = (type) => core.observe(observed.data, plan, {source: 'supervisor', target: 'runner', type});
  const channelLost = observerEvent('observer.channel_lost');
  const scope = guardEvent('scope.empty');
  const observerExit = guardEvent('observer.exit');
  const exit = observerExit.rows[0]?.payload.value;
  const guardExitMatches = association.status === 'LEGACY_UNVERIFIED' ||
    (association.receipt?.signal === null && association.receipt.exitCode !== 125 &&
      association.receipt.exitCode === (exit < 0 ? 128 - exit : exit));
  const scopeEmpty = scope.coverage === 'OBSERVED' && guardExitMatches;
  const guardSourceErrors = association.status === 'RECEIPT_UNAVAILABLE' ? ['GUARD_SOURCE_RECEIPT_UNAVAILABLE'] :
    scope.coverage === 'OBSERVED' && !guardExitMatches ? ['GUARD_EXIT_MISMATCH'] : [];
  const operationOutcome = observer.rows.some((row) => row.source === 'runner' && row.event === 'runner.error')
    ? 'FAIL' : capture?.observation === 'COMPLETE' && verification.evidenceIntegrity === 'PASS' &&
      !observed.data.errors.length ? 'PASS' : 'UNKNOWN';
  return {
    name, mode: begin.mode, engine: begin.engineOrScenario, target: begin.target,
    identity, observerSha256: observer.sha256, guardSha256: guard.sha256,
    observerProjectionSha256: observed.sha256, guardProjectionSha256: guarded.sha256,
    observerStorage: observed.data.storage, guardStorage: guarded.data.storage,
    guardTerminalBasis: scopeEmpty ? 'source-journal-scope.empty' : 'UNKNOWN',
    guardAssociation: association.status,
    guardReceipt: association.receipt ? 'SOURCE_MATCHED' :
      guarded.data.storage === 'OBSERVED' ? 'PROJECTION_ONLY' : 'UNAVAILABLE',
    errors: [...(verification?.errors ?? []), ...observed.data.errors, ...guarded.data.errors,
      ...guarded.errors, ...guardSourceErrors],
    sourceVerdict: verification?.evidenceIntegrity === 'PASS' && !observed.data.errors.length
      ? verification.derived.verdict.status : 'UNKNOWN',
    reportedSourceVerdict: receipt?.verdict?.status ?? 'UNKNOWN',
    byteIntegrity: verification?.byteIntegrity ?? 'LEGACY_UNVERIFIED',
    observerEvidenceIntegrity: observed.data.errors.length ? 'PARTIAL' : verification?.evidenceIntegrity ?? 'LEGACY_UNVERIFIED',
    evidenceIntegrity: guardSourceErrors.length || (verification && (observed.data.errors.length ||
      guarded.data.errors.length || guarded.errors.length || !scopeEmpty)) ? 'PARTIAL' :
      verification?.evidenceIntegrity ?? 'LEGACY_UNVERIFIED',
    receiverWindow, operationOutcome,
    recordedNotification: capture?.notification ?? 'UNKNOWN',
    observationCompletion: capture?.observation ?? 'UNKNOWN',
    stagedStorage: capture?.storage ?? 'LEGACY_UNVERIFIED',
    deadlineMs,
    notification: notificationCoverage,
    firstReceivedAfterRequestNs: request && notification.rows.length === 1
      ? String(BigInt(notification.rows[0].receivedNs) - BigInt(request.receivedNs)) : null,
    observationPath: channelLost.coverage === 'OBSERVED' ? 'INTERRUPTED' :
      receipt && verification?.errors.length ? 'PATH_ERROR' :
        observed.data.storage,
    runnerExit: runnerExit.coverage === 'OBSERVED' ? {
      code: runnerExit.rows[0].payload.code, signal: runnerExit.rows[0].payload.signal,
    } : 'UNKNOWN',
    observerExit: observerExit.coverage === 'OBSERVED' ? observerExit.rows[0].payload.value : 'UNKNOWN',
    externalCancel: guardEvent('external.cancel').coverage,
    observerCancel: observerEvent('external.cancel').coverage,
    guardDeadline: guardEvent('guard.deadline').coverage,
    observerFixtureStop: guardEvent('observer.force_fixture').coverage,
    observerDeadline: observerEvent('deadline').coverage,
    scopeEmpty,
    adoptedExits: guardEvent('adopted.exit', 'many').rows.length,
    browserExit: 'UNKNOWN', cause: 'UNKNOWN',
  };
}

function readTrialNames(evidence, filename) {
  let study;
  try {
    study = JSON.parse(contract.readEvidenceFile(path.join(evidence, filename)).toString('utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!Array.isArray(study?.trials)) throw new Error('invalid study inventory');
  const names = study.trials.map((trial) => trial?.directory);
  if (names.length === 0 || names.some((name) =>
    typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) ||
    new Set(names).size !== names.length) throw new Error('invalid or duplicate study trial identity');
  if (Object.hasOwn(study, 'guardJournalSchema') || study.trials.some((trial) => Object.hasOwn(trial, 'trialId'))) {
    const ids = study.trials.map((trial) => trial.trialId);
    if (study.guardJournalSchema !== 1 || !ids.every(contract.isTrialId) || new Set(ids).size !== ids.length) {
      throw new Error('invalid or duplicate planned guard trial ID');
    }
  }
  return new Map(study.trials.map((trial) => [trial.directory, trial]));
}

async function main(corePath, evidence, commit, tree, deadline = '250') {
  if (!corePath || !evidence) {
    throw new Error('usage: common-replay.mjs R6_CORE EVIDENCE_DIRECTORY COMMIT TREE [DEADLINE_MS]');
  }
  const core = await import(pathToFileURL(path.resolve(corePath)));
  const planned = readTrialNames(evidence, 'study-plan.json');
  const completed = readTrialNames(evidence, 'study.json');
  if (planned && completed && (planned.size !== completed.size || [...planned.keys()].some((name) => !completed.has(name)))) {
    throw new Error('planned and completed trial inventories disagree');
  }
  if (planned && completed && [...planned].some(([name, {trialId}]) => trialId !== completed.get(name).trialId)) {
    throw new Error('planned and completed guard trial IDs disagree');
  }
  const expected = planned ?? completed;
  const found = fs.readdirSync(evidence, {withFileTypes: true})
    .filter((entry) => entry.isDirectory() && ['guard.jsonl', 'trial'].some((marker) =>
      fs.existsSync(path.join(evidence, entry.name, marker))))
    .map((entry) => entry.name);
  const names = [...new Set([...(expected?.keys() ?? []), ...found])].sort();
  if (names.length === 0) throw new Error('no guarded trials found');
  const summary = names.map((name) => {
    try {
      if (expected && !expected.has(name)) throw new Error('trial absent from study inventory');
      const directory = path.join(evidence, name);
      if (!fs.lstatSync(directory).isDirectory()) throw new Error('trial directory is unavailable');
      const declared = expected?.get(name);
      const result = replayGuardedTrial(core, directory, {commit, tree, deadlineMs: Number(deadline), plannedTrialId: declared?.trialId});
      if (declared && ['mode', 'engine', 'target'].some((key) =>
        Object.hasOwn(declared, key) && declared[key] !== result[key])) throw new Error('trial metadata disagrees with inventory');
      return result;
    }
    catch (error) {
      return {name, observerStorage: 'PATH_ERROR', guardStorage: 'UNKNOWN',
        evidenceIntegrity: 'PARTIAL', browserExit: 'UNKNOWN', cause: 'UNKNOWN', errors: [error.message]};
    }
  });
  const runCounts = new Map();
  for (const trial of summary) {
    const id = trial.identity?.executionId;
    if (id) runCounts.set(id, (runCounts.get(id) ?? 0) + 1);
  }
  for (const trial of summary) {
    if (runCounts.get(trial.identity?.executionId) > 1) {
      trial.evidenceIntegrity = 'PARTIAL';
      trial.errors.push('DUPLICATE_TRIAL_RUN_ID');
    }
  }
  console.log(JSON.stringify(summary, null, 2));
  if (summary.some((trial) => trial.errors.length > 0 || trial.evidenceIntegrity === 'PARTIAL')) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(...process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
