// Synthetic read-only observations. A later matching value cannot replace an immediate mismatch.
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

export const SAMPLE_OFFSETS_MS = Object.freeze([0, 10, 50, 100, 250]);
export const MAX_SAMPLE_MS = 2000;
export const PROBE_CASES = Object.freeze([
  'web-lock-ignored-by-old-tab', 'unobserved-notification-aba',
]);
export const PROBE_REPEATS = 3;
const EXPECTED = Object.freeze({
  'web-lock-ignored-by-old-tab': 'B',
  'unobserved-notification-aba': 'A',
});
const isValue = v => v === null || typeof v === 'string';
const finite = v => Number.isFinite(v) && v >= 0;

export function immediateObservation(name, actual, elapsedMs) {
  if (!Object.hasOwn(EXPECTED, name) || !isValue(actual) || !finite(elapsedMs))
    throw new TypeError('invalid immediate observation');
  const expected = EXPECTED[name];
  return Object.freeze({ name, expected, actual, elapsedMs, status: actual === expected ? 'PASS' : 'FAIL' });
}
function summarize(samples, expected, complete) {
  if (!complete) return { status: 'UNKNOWN', firstJointMatchMs: null, allSamplesMatch: false, lastTwoMatch: false };
  const matches = samples.map(s => s.receiver === expected && s.writer === expected);
  return { status: matches.slice(-2).every(Boolean) ? 'MATCHED_LAST_TWO' : 'NOT_MATCHED_LAST_TWO',
    firstJointMatchMs: samples.find((_, i) => matches[i])?.elapsedMs ?? null,
    allSamplesMatch: matches.every(Boolean), lastTwoMatch: matches.slice(-2).every(Boolean) };
}
async function boundedRead(read, budgetMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(read),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('visibility read deadline')), budgetMs); }),
    ]);
  } finally { clearTimeout(timer); }
}
// Scheduling is relative to sampling start, after the immediate receipt checkpoint.
// A finite sample is not a durability proof.
export async function observeReflection(immediate, readBoth, { now = () => performance.now(), sleep = delay } = {}) {
  if (validateImmediate(immediate, immediate?.name).length) throw new TypeError('invalid immediate receipt');
  const start = now(), samples = [];
  let error = null;
  try {
    for (const targetMs of SAMPLE_OFFSETS_MS) {
      for (let attempt = 0; now() - start < targetMs && attempt < 4; attempt++)
        await sleep(Math.ceil(targetMs - (now() - start)));
      if (now() - start < targetMs) throw new Error('visibility sample schedule did not advance');
      const remaining = MAX_SAMPLE_MS - (now() - start);
      if (remaining <= 0) throw new Error('visibility observation deadline');
      const pair = await boundedRead(readBoth, remaining);
      const elapsedMs = now() - start;
      if (!isValue(pair?.receiver) || !isValue(pair?.writer) || !finite(elapsedMs) || elapsedMs < targetMs || elapsedMs > MAX_SAMPLE_MS)
        throw new Error('invalid or late visibility sample');
      samples.push({ targetMs, elapsedMs, receiver: pair.receiver, writer: pair.writer });
    }
  } catch (e) { error = String(e.message || e); }
  const complete = error === null && samples.length === SAMPLE_OFFSETS_MS.length;
  return { immediate, samples, complete, error, reflection: summarize(samples, immediate.expected, complete),
    executionAllowed: false, HOLD: true };
}
export function validateImmediate(o, name, requirePass = false) {
  const errors = [];
  if (!Object.hasOwn(EXPECTED, name) || o?.name !== name || o.expected !== EXPECTED[name]
    || !isValue(o.actual) || !finite(o.elapsedMs)) return ['immediate shape'];
  const status = o.actual === o.expected ? 'PASS' : 'FAIL';
  if (o.status !== status) errors.push('immediate status mismatch');
  if (requirePass && status !== 'PASS') errors.push('immediate failure');
  return errors;
}
export function validateReflection(o, name, requirePass = false) {
  const errors = validateImmediate(o?.immediate, name, requirePass);
  if (o?.executionAllowed !== false || o?.HOLD !== true) errors.push('safety boundary');
  if (!Array.isArray(o?.samples)) return [...errors, 'samples missing'];
  const samples = o.samples;
  if (samples.length > SAMPLE_OFFSETS_MS.length || samples.some((s, i) =>
    s?.targetMs !== SAMPLE_OFFSETS_MS[i] || !finite(s.elapsedMs) || s.elapsedMs < s.targetMs || s.elapsedMs > MAX_SAMPLE_MS
    || (i > 0 && s.elapsedMs < samples[i-1].elapsedMs) || !isValue(s.receiver) || !isValue(s.writer))) return [...errors, 'sample shape/order/time'];
  const complete = samples.length === SAMPLE_OFFSETS_MS.length && o.error === null;
  if (o.complete !== complete || (!complete && (typeof o.error !== 'string' || !o.error))) errors.push('completion mismatch');
  if (!Object.hasOwn(EXPECTED, name)) return [...errors, 'unknown case'];
  const derived = summarize(samples, EXPECTED[name], complete);
  if (!o.reflection || Object.keys(derived).some(key => o.reflection[key] !== derived[key])) errors.push('reflection mismatch');
  if (requirePass && (!complete || !derived.allSamplesMatch)) errors.push('reflection not observed');
  return errors;
}
export function validateVisibilityProbes(rows, requirePass = true) {
  const errors = [];
  const identities = new Set();
  const expected = PROBE_CASES.flatMap(name => Array.from({length: PROBE_REPEATS}, (_, iteration) => [name, iteration]));
  if (!Array.isArray(rows) || rows.length !== expected.length) return ['probe count'];
  for (let i = 0; i < expected.length; i++) {
    const [name, iteration] = expected[i], row = rows[i];
    if (row?.name !== name || row?.iteration !== iteration || row.error !== undefined) { errors.push('probe identity/error ' + i); continue; }
    if (typeof row.contextId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(row.contextId) || identities.has(row.contextId)) errors.push(name + ' context identity');
    identities.add(row.contextId);
    if (!Array.isArray(row.pageerrors) || row.pageerrors.length) errors.push(name + ' page errors or missing receipt');
    if (name === PROBE_CASES[1]) errors.push(...validateImmediate(row.precursor, PROBE_CASES[0], requirePass).map(e => name + ' ' + iteration + ' precursor ' + e));
    else if (row.precursor !== undefined) errors.push(name + ' unexpected precursor');
    errors.push(...validateReflection(row.observation, name, requirePass).map(e => name + ' ' + iteration + ' ' + e));
  }
  return errors;
}
