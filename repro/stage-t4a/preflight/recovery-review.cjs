'use strict';

// Offline evaluation of submitted records. No host or storage access is used
// to infer recovery; an operational decision needs authenticated evidence.
const fs = require('node:fs');

const identityKeys = ['runId', 'trialId', 'environmentId', 'scopeId'];
const present = (value) => typeof value === 'string' && value.trim().length > 0;
const hasIdentity = (value) => identityKeys.every((key) => present(value?.[key]) && value[key] === value[key].trim());
const sameIdentity = (plan, row) => hasIdentity(row) && identityKeys.every((key) => plan[key] === row[key]);
const conflictingIdentity = (plan, row) => identityKeys.some((key) => present(row?.[key]) && plan[key] !== row[key]);
const assessment = (value) => ['PASS', 'FAIL'].includes(value) ? value : 'UNKNOWN';

function recovery(plan, record) {
  const {manager, confirmation} = record;
  if ([manager, confirmation].some((value) => conflictingIdentity(plan, value))) {
    return {state: 'FAIL', reason: 'SCOPE_MISMATCH'};
  }
  if (!present(plan.environmentManager)) return {state: 'UNKNOWN', reason: 'MANAGER_UNASSIGNED'};
  if (!sameIdentity(plan, manager) || !present(manager.actor) || !present(manager.evidenceRef)) {
    return {state: 'UNKNOWN', reason: record.environmentState !== 'OBSERVED'
      ? 'ENVIRONMENT_UNCONFIRMED' : 'MANAGER_RECORD_MISSING'};
  }
  if (manager.actor.trim() !== plan.environmentManager.trim()) return {state: 'FAIL', reason: 'MANAGER_MISMATCH'};
  if (manager.result === 'FAIL') return {state: 'FAIL', reason: 'RECOVERY_REPORTED_FAILED'};
  if (record.environmentState !== 'OBSERVED') return {state: 'UNKNOWN', reason: 'ENVIRONMENT_UNCONFIRMED'};
  if (manager.result !== 'PASS') return {state: 'UNKNOWN', reason: 'MANAGER_OUTCOME_UNCONFIRMED'};
  if (!sameIdentity(plan, confirmation) || !present(confirmation.actor) || !present(confirmation.evidenceRef) ||
      !Number.isSafeInteger(confirmation.remaining) || confirmation.remaining < 0) {
    return {state: 'UNKNOWN', reason: 'RESIDUAL_CHECK_MISSING'};
  }
  if (confirmation.remaining > 0) return {state: 'FAIL', reason: 'RESIDUALS_PRESENT'};
  if (confirmation.actor.trim() === manager.actor.trim() || confirmation.evidenceRef.trim() === manager.evidenceRef.trim()) {
    return {state: 'UNKNOWN', reason: 'INDEPENDENT_CONFIRMATION_UNESTABLISHED'};
  }
  return {state: 'PASS', reason: 'SYNTHETIC_RECORDS_AGREE'};
}

function evaluate(plan, record) {
  if (!hasIdentity(plan)) throw new TypeError('plan identity is incomplete');
  const input = record ?? {};
  const scopeMatches = !record || sameIdentity(plan, input);
  return {
    trialId: plan.trialId,
    recovery: scopeMatches ? recovery(plan, input) : {state: 'FAIL', reason: 'SCOPE_MISMATCH'},
    observation: scopeMatches ? assessment(input.observation) : 'UNKNOWN',
    preservation: scopeMatches ? assessment(input.preservation) : 'UNKNOWN',
    operation: scopeMatches ? assessment(input.operation) : 'UNKNOWN',
  };
}

function evaluateBatch({planned, acquired} = {}) {
  if (!Array.isArray(planned) || planned.length === 0 || !Array.isArray(acquired) ||
      !planned.every(hasIdentity) || !acquired.every(hasIdentity)) {
    throw new TypeError('nonempty planned and acquired array with complete identities required');
  }
  const byTrialId = new Map(acquired.map((row) => [row.trialId, row]));
  const expected = new Set(planned.map((item) => item.trialId));
  if (byTrialId.size !== acquired.length || expected.size !== planned.length) {
    throw new TypeError('duplicate trial ID');
  }
  const missing = planned.filter(({trialId}) => !byTrialId.has(trialId)).map(({trialId}) => trialId);
  const unexpected = acquired.filter(({trialId}) => !expected.has(trialId)).map(({trialId}) => trialId);
  const trials = planned.map((item) => evaluate(item, byTrialId.get(item.trialId)));
  const complete = missing.length === 0 && unexpected.length === 0 &&
    planned.every((item) => sameIdentity(item, byTrialId.get(item.trialId)));
  return {scope: 'SYNTHETIC_ONLY', coverage: complete ? 'PASS' : 'PARTIAL',
    missing, unexpected, trials, permission: 'NOT_ISSUED'};
}

module.exports = {evaluateBatch};

if (require.main === module) {
  try {
    const result = evaluateBatch(JSON.parse(fs.readFileSync(0, 'utf8')));
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    if (result.coverage !== 'PASS' || result.trials.some((row) =>
      [row.recovery.state, row.observation, row.preservation, row.operation].some((state) => state !== 'PASS'))) {
      process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 2;
  }
}
