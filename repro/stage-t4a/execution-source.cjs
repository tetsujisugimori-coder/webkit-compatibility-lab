'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {isDeepStrictEqual} = require('node:util');
const {describe} = require('./evidence-contract.cjs');

const issuer = 'webkit-t4a-study-launcher';
const sources = ['control-study.cjs', 'environment-fingerprint.cjs', 'environment.cjs',
  'evidence-contract.cjs', 'execution-source.cjs', 'guard.c', 'observation.cjs', 'trial.cjs', 'worker.cjs'];
const git = (...args) => execFileSync('git', ['--no-replace-objects', '-C', __dirname, ...args]);
const hex = (value, width) => typeof value === 'string' && value.length === width && /^[0-9a-f]+$/.test(value);
const isRevision = (value) => hex(value?.head, 40) && hex(value?.tree, 40);
const isDigest = (value) => Number.isSafeInteger(value?.bytes) && value.bytes > 0 && hex(value.sha256, 64);

function checkoutRevision() {
  const head = git('rev-parse', '--verify', 'HEAD').toString().trim();
  return {head, tree: git('rev-parse', '--verify', `${head}^{tree}`).toString().trim()};
}

function captureSnapshot(guard) {
  const revision = checkoutRevision();
  const prefix = git('rev-parse', '--show-prefix').toString().trimEnd();
  const workspace = Object.fromEntries(sources.map((name) => [name, describe(fs.readFileSync(path.join(__dirname, name)))]));
  const indexed = Object.fromEntries(sources.map((name) => [name, describe(git('show', `${revision.tree}:${prefix}${name}`))]));
  return {revision, workspace, indexed, guardBinary: describe(fs.readFileSync(guard))};
}

const validSnapshot = (value) => isRevision(value?.revision) && isDigest(value.guardBinary) &&
  ['workspace', 'indexed'].every((key) => value[key] && Object.keys(value[key]).length === sources.length &&
    sources.every((name) => isDigest(value[key][name])));

function reviewAcquisition(acquisition, {id, planned, requested}) {
  const basis = {acquiredRevision: null, observerRecorder: null, actualLoadedSource: 'UNKNOWN', status: 'UNKNOWN'};
  const incomplete = {...basis, reason: 'ACQUISITION_FIELDS_UNAVAILABLE'};
  if (acquisition === undefined) return incomplete;
  if (!acquisition || typeof acquisition !== 'object' || Array.isArray(acquisition)) {
    return {...basis, status: 'FAIL', reason: 'ACQUISITION_RECORD_INVALID'};
  }
  const fields = ['schema', 'issuer', 'executionId', 'before', 'after', 'observerRecorder'];
  if (fields.some((field) => !Object.hasOwn(acquisition, field))) return incomplete;
  const {schema, executionId, before, after, observerRecorder} = acquisition;
  if (schema !== 1) return {...basis, status: 'FAIL', reason: 'ACQUISITION_SCHEMA_UNSUPPORTED'};
  if (acquisition.issuer !== issuer) return {...basis, status: 'FAIL', reason: 'ACQUISITION_ISSUER_MISMATCH'};
  if (executionId !== id) return {...basis, status: 'FAIL', reason: 'ACQUISITION_EXECUTION_ID_MISMATCH'};
  if (!validSnapshot(before) || !validSnapshot(after) ||
      !isDeepStrictEqual(observerRecorder, {observationSchema: 1, guardJournalSchema: 1,
        observer: before.workspace['trial.cjs'], recorder: before.workspace['observation.cjs']})) {
    return {...basis, status: 'FAIL', reason: 'ACQUISITION_RECORD_INVALID'};
  }
  const sourceSnapshotMatches = isDeepStrictEqual(before.workspace, before.indexed) && isDeepStrictEqual(before, after);
  const compare = (other) => Object.fromEntries(['head', 'tree'].map((key) => [key,
    !isRevision(other) ? 'UNKNOWN' : other[key] === before.revision[key] ? 'PASS' : 'FAIL']));
  const aggregate = (parts) => Object.values(parts).includes('FAIL') ? 'FAIL' : parts.head;
  const plannedComparison = compare(planned);
  const requestedComparison = compare(requested);
  const plannedMatches = aggregate(plannedComparison);
  const requestedMatches = aggregate(requestedComparison);
  const status = !sourceSnapshotMatches || plannedMatches === 'FAIL' || requestedMatches === 'FAIL' ? 'FAIL' :
    plannedMatches === 'PASS' ? 'PASS' : 'UNKNOWN';
  return {...basis, acquiredRevision: before.revision, issuer, observerRecorder, guardBinary: before.guardBinary,
    sourceSnapshot: sourceSnapshotMatches ? 'PASS' : 'FAIL', plannedMatches, requestedMatches,
    plannedComparison, requestedComparison, status,
    basis: 'LAUNCHER_SNAPSHOTS'};
}

module.exports = {captureSnapshot, checkoutRevision, isRevision, issuer, reviewAcquisition};
