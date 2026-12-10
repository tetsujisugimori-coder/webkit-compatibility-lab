import observation from './observation.cjs';
import contract from './evidence-contract.cjs';
import executionSource from './execution-source.cjs';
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
  if ((Object.hasOwn(begin, 'guardJournalSchema') && begin.guardJournalSchema !== 1) ||
      (receipt && Object.hasOwn(receipt, 'schema') && receipt.schema !== 1)) {
    throw new Error('unsupported guard evidence schema');
  }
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

export function replayGuardedTrial(core, directory, {commit, tree, deadlineMs = 250, plannedTrialId,
  plannedRevision, replayer = null}) {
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
  if (begin.observationSchema !== undefined && begin.observationSchema !== observation.schema) {
    throw new Error('unsupported observer journal schema');
  }
  const verification = observation.verifyReceipt(path.join(directory, 'trial'), begin, receipt, observer.bytes);
  const format = association.status === 'LEGACY_UNVERIFIED' ? 'LEGACY_UNVERIFIED' :
    begin.observationSchema === undefined ? 'MIXED_INCOMPLETE' :
      !association.receipt || verification?.evidenceIntegrity !== 'PASS' ? 'VERSIONED_INCOMPLETE' : 'VERSIONED';
  const provenance = executionSource.reviewAcquisition(association.receipt?.acquisition, {
    id: begin.runId, planned: plannedRevision, requested: {head: commit, tree},
  });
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
  const adopted = guardEvent('adopted.exit', 'many').rows;
  const worker = observer.rows.find(({source, event}) => source === 'supervisor' && event === 'child.spawn');
  const exit = observerExit.rows[0]?.payload.value;
  const guardExitMatches = association.status === 'LEGACY_UNVERIFIED' ||
    (association.receipt?.signal === null && association.receipt.exitCode !== 125 &&
      association.receipt.exitCode === (exit < 0 ? 128 - exit : exit));
  const scopeEmpty = scope.coverage === 'OBSERVED' && guardExitMatches;
  const guardSourceErrors = association.status === 'RECEIPT_UNAVAILABLE' ? ['GUARD_SOURCE_RECEIPT_UNAVAILABLE'] :
    scope.coverage === 'OBSERVED' && !guardExitMatches ? ['GUARD_EXIT_MISMATCH'] : [];
  if (format === 'MIXED_INCOMPLETE') guardSourceErrors.push('MIXED_OBSERVATION_FORMAT');
  const operationOutcome = observer.rows.some((row) => row.source === 'runner' && row.event === 'runner.error')
    ? 'FAIL' : capture?.observation === 'COMPLETE' && verification.evidenceIntegrity === 'PASS' &&
      !observed.data.errors.length ? 'PASS' : 'UNKNOWN';
  return {
    name, mode: begin.mode, engine: begin.engineOrScenario, target: begin.target,
    identity, format,
    provenance: {...provenance, plannedRevision: plannedRevision ?? null, requestedRevision: {head: commit, tree},
      replayer, projectionIdentityOnly: true},
    observerSha256: observer.sha256, guardSha256: guard.sha256,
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
    observerReceiptPresent: receipt !== null,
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
    guardExit: association.receipt ? association.receipt.exitCode : 'UNKNOWN',
    validatedCloseReceiveNs: verification?.evidenceIntegrity === 'PASS' ? verification.derived.closeReceiveNs : null,
    externalCancel: guardEvent('external.cancel').coverage,
    observerCancel: observerEvent('external.cancel').coverage,
    channelLoss: channelLost.coverage,
    guardDeadline: guardEvent('guard.deadline').coverage,
    observerFixtureStop: guardEvent('observer.force_fixture').coverage,
    observerDeadline: observerEvent('deadline').coverage,
    scopeEmpty,
    adoptedExits: adopted.length,
    adoptedWorker: isPid(worker?.pid) && adopted.some(({payload}) => payload.pid === worker.pid),
    crashObserved: observer.rows.some(({source, event}) => source === 'runner' && event === 'page.crash'),
    browserExit: 'UNKNOWN', cause: 'UNKNOWN',
  };
}

const plannedKeys = ['mode', 'engine', 'target'];
const modes = new Set(['control', 'calibration', 'cancel', 'channel-loss', 'observer-loss']);
const validConditions = (trial) => modes.has(trial.mode) && ['chromium', 'webkit'].includes(trial.engine) &&
  Object.hasOwn(safeTargets, trial.target);

function readInventory(evidence, filename) {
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
  const versioned = Object.hasOwn(study, 'guardJournalSchema') || study.trials.some((trial) => Object.hasOwn(trial, 'trialId'));
  if (versioned) {
    const ids = study.trials.map((trial) => trial.trialId);
    if (study.guardJournalSchema !== 1 || !ids.every(contract.isTrialId) || new Set(ids).size !== ids.length) {
      throw new Error('invalid or duplicate planned guard trial ID');
    }
  }
  const revision = study.plannedRevision;
  return {versioned, revision, trials: new Map(study.trials.map((trial) => [trial.directory, trial]))};
}

function compareCompletion(completed, result) {
  const verdict = result.reportedSourceVerdict === 'UNKNOWN' && result.mode === 'observer-loss'
    ? 'OBSERVATION_INTERRUPTED' : result.sourceVerdict;
  const observed = {guardExit: result.guardExit, observerExit: result.observerExit, adopted: result.adoptedExits,
    verdict, closeReceiveNs: result.validatedCloseReceiveNs, browserExitCause: result.cause};
  // The current launcher reports this from a live process scan. Offline replay
  // can validate the report's shape, but cannot independently certify residuals.
  const mismatches = Object.keys(observed).filter((key) => !Object.hasOwn(completed, key) || completed[key] !== observed[key]);
  if (completed.remainingObservedIdentities !== 0) mismatches.push('remainingObservedIdentities');
  return mismatches;
}

function matchesMode(result) {
  const {mode, guardExit, observerExit, sourceVerdict, externalCancel} = result;
  switch (mode) {
  case 'calibration':
  case 'control':
    return guardExit === 0 && observerExit === 0 && sourceVerdict === 'ON_TIME' &&
      result.validatedCloseReceiveNs !== null && !result.crashObserved;
  case 'cancel':
    return guardExit === 1 && observerExit === 1 && sourceVerdict === 'PARTIAL' &&
      externalCancel === 'OBSERVED' && result.observerCancel === 'OBSERVED';
  case 'channel-loss':
    return guardExit === 1 && observerExit === 1 && sourceVerdict === 'PARTIAL' &&
      externalCancel === 'MISSING' && result.channelLoss === 'OBSERVED';
  case 'observer-loss':
    return guardExit === 137 && observerExit === -9 && !result.observerReceiptPresent &&
      result.observerFixtureStop === 'OBSERVED' && result.adoptedWorker;
  default:
    return false;
  }
}

export function replayStudy(core, evidence, options) {
  const plan = readInventory(evidence, 'study-plan.json');
  const completion = readInventory(evidence, 'study.json');
  const planned = plan?.trials;
  const completed = completion?.trials;
  const problems = [];
  if (planned && completed && (planned.size !== completed.size || [...planned.keys()].some((name) => !completed.has(name)))) {
    problems.push('planned and completed trial inventories disagree');
  }
  if (planned && completed && [...planned].some(([name, {trialId}]) => completed.has(name) && trialId !== completed.get(name).trialId)) {
    problems.push('planned and completed guard trial IDs disagree');
  }
  if (plan && completion && (plan.versioned !== completion.versioned || !isDeepStrictEqual(plan.revision, completion.revision))) {
    problems.push('planned and completed revisions or schemas disagree');
  }
  if (plan && completion && !plan.versioned && !completion.versioned && problems.length) {
    throw new Error(problems[0]);
  }
  const found = fs.readdirSync(evidence, {withFileTypes: true})
    .filter((entry) => entry.isDirectory() && ['guard.jsonl', 'guard-receipt.json', 'trial'].some((marker) =>
      fs.existsSync(path.join(evidence, entry.name, marker))))
    .map((entry) => entry.name).sort();
  const names = [...new Set([...(planned?.keys() ?? []), ...(completed?.keys() ?? []), ...found])].sort();
  if (names.length === 0) throw new Error('no guarded trials found');
  let seenVersioned = false;
  const trials = names.map((name) => {
    const directory = path.join(evidence, name);
    const listed = planned?.get(name) ?? completed?.get(name);
    try {
      if (!fs.lstatSync(directory).isDirectory()) throw new Error('trial directory is unavailable');
      // Inspect schema markers before the full replay so incomplete new trials
      // cannot fall back to a legacy batch merely because validation threw.
      if (!plan?.versioned && !completion?.versioned && !seenVersioned) {
        seenVersioned = fs.existsSync(path.join(directory, 'guard-receipt.json'));
        for (const [file, keys] of [['guard.jsonl', ['trialId', 'guardPid']],
          ['trial/events.jsonl', ['guardJournalSchema', 'guardPid']]]) {
          try { seenVersioned ||= readJournal(path.join(directory, file)).rows.some((row) => keys.some((key) => Object.hasOwn(row, key))); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
      }
      const result = replayGuardedTrial(core, directory, {...options, plannedRevision: plan?.revision});
      const errors = [];
      if ((planned || completed) && !listed) errors.push('TRIAL_ABSENT_FROM_INVENTORY');
      if (planned && !planned.has(name)) errors.push('TRIAL_ABSENT_FROM_PLAN');
      for (const [label, inventory, item] of [['PLAN', plan, planned?.get(name)], ['COMPLETION', completion, completed?.get(name)]]) {
        if (!item) continue;
        if (inventory.versioned && !validConditions(item)) errors.push(`${label}_INCOMPLETE_TRIAL_CONDITIONS`);
        if (plannedKeys.some((key) => Object.hasOwn(item, key) && item[key] !== result[key])) {
          errors.push(`${label}_TRIAL_CONDITIONS_MISMATCH`);
        }
        if (inventory.versioned && item.trialId !== result.identity.executionId) errors.push(`${label}_EXECUTION_ID_MISMATCH`);
        if (label === 'COMPLETION' && inventory.versioned && compareCompletion(item, result).length) {
          errors.push('COMPLETION_OUTCOME_MISMATCH');
        }
      }
      if ((plan?.versioned || completion?.versioned) && result.format === 'LEGACY_UNVERIFIED') errors.push('MIXED_TRIAL_FORMAT');
      if (result.format !== 'LEGACY_UNVERIFIED' && result.evidenceIntegrity === 'PASS' && !matchesMode(result)) {
        errors.push('PLANNED_OPERATION_NOT_OBSERVED');
      }
      if (result.format === 'LEGACY_UNVERIFIED' && !plan?.versioned && !completion?.versioned && errors.length) {
        throw new Error('trial metadata disagrees with inventory');
      }
      return {...result, inventoryErrors: errors};
    } catch (error) {
      return {name, observerStorage: 'PATH_ERROR', guardStorage: 'UNKNOWN',
        evidenceIntegrity: 'PARTIAL', browserExit: 'UNKNOWN', cause: 'UNKNOWN', errors: [error.message], inventoryErrors: []};
    }
  });
  const versioned = Boolean(plan?.versioned || completion?.versioned || seenVersioned);
  if (versioned && !plan?.versioned) problems.push('PRELAUNCH_PLAN_UNAVAILABLE');
  if (versioned && !completion?.versioned) problems.push('COMPLETED_INVENTORY_UNAVAILABLE');
  if (versioned && !executionSource.isRevision(plan?.revision)) problems.push('PLANNED_REVISION_UNAVAILABLE');
  const runCounts = new Map();
  for (const trial of trials) {
    const id = trial.identity?.executionId;
    if (id) runCounts.set(id, (runCounts.get(id) ?? 0) + 1);
  }
  for (const trial of trials) {
    if (runCounts.get(trial.identity?.executionId) > 1) {
      trial.inventoryErrors.push('DUPLICATE_TRIAL_RUN_ID');
      if (!versioned) {
        trial.evidenceIntegrity = 'PARTIAL';
        trial.errors.push('DUPLICATE_TRIAL_RUN_ID');
      }
    }
    if (versioned && trial.identity && trial.provenance.status !== 'PASS') {
      trial.inventoryErrors.push(`ACQUISITION_PROVENANCE_${trial.provenance.status}`);
    }
  }
  const missing = planned ? [...planned.keys()].filter((name) => !found.includes(name)) : [];
  const unexpected = planned ? found.filter((name) => !planned.has(name)) : [];
  const verified = trials.filter((trial) => trial.evidenceIntegrity === 'PASS').map(({name}) => name);
  const coverage = !plan?.versioned ? (versioned ? 'UNKNOWN' : 'LEGACY_UNVERIFIED') :
    missing.length || unexpected.length || names.length !== planned.size || verified.length !== planned.size ? 'PARTIAL' : 'PASS';
  const partial = problems.length || trials.some((trial) => trial.errors.length || trial.inventoryErrors.length ||
    trial.evidenceIntegrity === 'PARTIAL' || (versioned && trial.evidenceIntegrity !== 'PASS'));
  return {batch: {status: partial ? 'PARTIAL' : versioned ? 'PASS' : 'LEGACY_UNVERIFIED',
    coverage, planned: planned ? [...planned.keys()].sort() : null, acquired: found, verified, output: names,
    missing, unexpected, errors: problems}, trials};
}

async function main(corePath, evidence, commit, tree, ...args) {
  if (!corePath || !evidence) {
    throw new Error('usage: common-replay.mjs R6_CORE EVIDENCE_DIRECTORY COMMIT TREE [DEADLINE_MS] [--summary]');
  }
  const summary = args.includes('--summary');
  const values = args.filter((value) => value !== '--summary');
  const deadlineMs = Number(values[0] ?? '250');
  if (values.length > 1 || !isSha(commit, 40) || !isSha(tree, 40) || !Number.isSafeInteger(deadlineMs) || deadlineMs < 1) {
    throw new Error('commit, tree and positive whole-millisecond deadline required');
  }
  const coreUrl = pathToFileURL(path.resolve(corePath));
  const replayer = {adapter: contract.describe(fs.readFileSync(new URL(import.meta.url))),
    core: contract.describe(fs.readFileSync(coreUrl))};
  const result = replayStudy(await import(coreUrl), evidence, {commit, tree, deadlineMs, replayer});
  console.log(JSON.stringify(summary ? result : result.trials, null, 2));
  if (result.batch.status === 'PARTIAL') {
    for (const problem of result.batch.errors) console.error(problem);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(...process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
