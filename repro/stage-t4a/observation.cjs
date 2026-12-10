'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {checkReceipt, describe, evaluateWindow, parseJournal, readEvidenceFile} = require('./evidence-contract.cjs');
const {isDeepStrictEqual} = require('node:util');

const schema = 1;
const windowMs = 250;
const limit = 64;
const controls = {page: 'page.close', context: 'context.close', browser: 'browser.disconnected'};
const runnerEvents = new Set(['close.request', 'close.done', 'page.crash', 'runner.error',
  'runner.finished', 'observation.ready', ...Object.values(controls)]);
const supervisorEvents = new Set(['trial.begin', 'environment.checked', 'child.spawn', 'stream.end',
  'stream.truncated', 'deadline', 'input.loss', 'observer.channel_lost', 'external.cancel', 'child.error', 'child.close']);
const files = ['events.jsonl', 'emitted.jsonl', 'received.jsonl', 'stdout.log', 'stderr.log'];
const clock = (value) => typeof value === 'string' && /^(0|[1-9]\d{0,23})$/.test(value);

function openJournal(filename) {
  const fd = fs.openSync(filename, 'wx', 0o600);
  return {
    append(row) {
      const bytes = Buffer.from(JSON.stringify(row) + '\n');
      if (bytes.length > 8192) throw new Error('oversized observation row');
      for (let offset = 0; offset < bytes.length;) {
        const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
        if (written <= 0) throw new Error('short observation write');
        offset += written;
      }
      fs.fdatasyncSync(fd);
    },
    close() { fs.closeSync(fd); },
  };
}

function journal(bytes) {
  if (!bytes) return null;
  if (bytes.length === 0) return [];
  try { return parseJournal(bytes); }
  catch { return null; }
}

function observationOrder(request, notice, done) {
  if (![request, notice, done].every((row) => clock(row?.emittedNs))) return 'UNKNOWN';
  const [start, middle, end] = [request, notice, done].map((row) => BigInt(row.emittedNs) / 1_000n);
  return start < middle && middle < end ? 'BETWEEN_REQUEST_AND_DONE' : 'UNKNOWN';
}

function analyze(rows, emitted, received) {
  const errors = [];
  const [begin] = rows ?? [];
  const target = begin?.target;
  const targetId = typeof begin?.runId === 'string' && begin.runId && Object.hasOwn(controls, target)
    ? begin.runId + ':' + target : null;
  const terminal = rows?.at(-1);
  const ended = terminal?.source === 'supervisor' && terminal.event === 'child.close' && ((Number.isInteger(terminal.code) && terminal.signal === null) ||
    (terminal.code === null && typeof terminal.signal === 'string'));
  const fullStreams = (rows ?? []).filter((row) => row?.source === 'supervisor' && row.event === 'stream.end');
  const validStreams = fullStreams.length === 2 && ['stdout', 'stderr'].every((name) =>
    fullStreams.filter((row) => row.name === name && Number.isSafeInteger(row.bytes) && row.bytes >= 0).length === 1);
  if (begin?.observationSchema !== schema || begin.event !== 'trial.begin' || begin.source !== 'supervisor' ||
      !targetId || !ended || !validStreams ||
      rows.filter((row) => row?.event === 'trial.begin').length !== 1 ||
      rows.filter((row) => row?.event === 'child.close').length !== 1 ||
      !rows.every((row, i) => row?.runId === begin.runId && row.sequence === i + 1 && clock(row.seenNs) &&
        (row.source === 'runner' ? runnerEvents.has(row.event) : row.source === 'supervisor' && supervisorEvents.has(row.event)) &&
        (i === 0 || BigInt(row.seenNs) >= BigInt(rows[i - 1].seenNs)))) errors.push('JOURNAL_BOUNDARY');
  const gaps = [];
  for (const [name, list] of [['emission', emitted], ['receipt', received]]) {
    if (!list?.length || !list.every((row, i) => row && row.targetId === targetId && clock(row.emittedNs) &&
      row.sequence === i + 1 && runnerEvents.has(row.event) &&
      (i === 0 || BigInt(row.emittedNs) >= BigInt(list[i - 1].emittedNs)) &&
      (name !== 'receipt' || (clock(row.receivedNs) &&
        (i === 0 || BigInt(row.receivedNs) >= BigInt(list[i - 1].receivedNs)))))) gaps.push(name);
  }
  if (gaps.length) errors.push('SOURCE_SEQUENCE_OR_CLOCK');
  const primary = (rows ?? []).filter((row) => row?.source === 'runner').map((row) =>
    ({sequence: row.runnerSequence, event: row.event, emittedNs: row.emittedNs, targetId: row.targetId, receivedNs: row.receivedNs}));
  const strip = (row) => row && Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'receivedNs'));
  if (!received || !emitted || !isDeepStrictEqual(emitted, received.map(strip))) errors.push('EMISSION_RECEIPT_DIFFER');
  if (!received || !isDeepStrictEqual(received, primary)) errors.push('RECEIPT_JOURNAL_DIFFER');
  if ((rows ?? []).some((row) => row?.source === 'runner' && (!clock(row.receivedNs) || !clock(row.seenNs) ||
      BigInt(row.receivedNs) > BigInt(row.seenNs) ||
      (clock(begin?.seenNs) && BigInt(row.receivedNs) < BigInt(begin.seenNs))))) errors.push('RECEIPT_TIME_CONTRADICTION');
  const runnerRows = (rows ?? []).filter((row) => row?.source === 'runner');
  if (runnerRows.some((row) => !clock(row.emittedNs) || !Number.isSafeInteger(row.tick) ||
      BigInt(row.tick) !== BigInt(row.emittedNs) / 1_000n)) errors.push('EMISSION_TICK_CONTRADICTION');
  const observations = (received ?? []).filter((row) => row?.event === controls[target]);
  const requests = (received ?? []).filter((row) => row?.event === 'close.request');
  if (observations.length > 1 || requests.length > 1) errors.push('DUPLICATE_NOTIFICATION_OR_REQUEST');
  const [notice] = observations;
  const [request] = requests;
  const abnormal = (rows ?? []).some((row) => ['page.crash', 'runner.error', 'deadline', 'input.loss', 'child.error',
    'observer.channel_lost', 'external.cancel', 'stream.truncated'].includes(row?.event));
  const finished = primary.filter((row) => row.event === 'runner.finished');
  const completions = primary.filter((row) => row.event === 'close.done');
  const [done] = completions;
  if (terminal?.code === 0 && (requests.length !== 1 || completions.length !== 1 || finished.length !== 1 ||
      primary.at(-1) !== finished[0] || request.sequence >= done.sequence)) {
    errors.push('WORKER_COMPLETION_UNCONFIRMED');
  }
  const complete = errors.length === 0 && !abnormal && terminal.code === 0;
  let notification = !received ? 'UNAVAILABLE' : gaps.includes('receipt') || observations.length > 1 || requests.length > 1
    ? 'UNKNOWN' : notice ? 'OBSERVED' : 'NOT_OBSERVED';
  let timing = 'UNKNOWN';
  let deadlineNs = null;
  if (requests.length === 1 && !gaps.includes('receipt')) {
    deadlineNs = (BigInt(request.receivedNs) + BigInt(windowMs) * 1_000_000n).toString();
    if (notification === 'OBSERVED') {
      const point = (ns) => ({clock: 'observer-receiver', ns});
      const state = evaluateWindow({request: point(request.receivedNs), receive: point(notice.receivedNs),
        end: point(terminal?.seenNs), boundary: 'CLEAN', deadlineMs: windowMs});
      timing = notice.sequence < request.sequence ? 'REVERSED' :
        ({AFTER: 'AFTER_DEADLINE', WITHIN: 'WITHIN_WINDOW'}[state] ?? 'UNKNOWN');
    } else if (notification === 'NOT_OBSERVED' && complete &&
        evaluateWindow({request: {clock: 'receiver', ns: request.receivedNs},
          end: {clock: 'receiver', ns: terminal.seenNs}, boundary: 'CLEAN', deadlineMs: windowMs}) === 'NOT_OBSERVED_BY_END') {
      timing = 'WINDOW_ELAPSED';
    }
  }
  const sourceOrder = observationOrder(request, notice, done);
  return {notification, timing, deadlineNs, windowMs, sourceOrder, browserEmission: 'UNKNOWN',
    observation: complete ? 'COMPLETE' : 'PARTIAL', errors};
}

function captureSnapshot(directory) {
  const buffers = Object.fromEntries(files.map((name) => {
    try {
      const filename = path.join(directory, name);
      return [name, readEvidenceFile(filename)];
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'EPERM', 'EIO'].includes(error.code)) throw error;
      return [name, null];
    }
  }));
  const manifest = Object.fromEntries(files.map((name) => [name, buffers[name] && describe(buffers[name])]));
  const rows = journal(buffers['events.jsonl']);
  const result = analyze(rows, journal(buffers['emitted.jsonl']), journal(buffers['received.jsonl']));
  const streamMismatch = ['stdout', 'stderr'].some((name) =>
    rows?.find((row) => row?.source === 'supervisor' && row.event === 'stream.end' && row.name === name)?.bytes !== manifest[name + '.log']?.bytes);
  const truncated = rows?.some((row) => row?.source === 'supervisor' && row.event === 'stream.truncated');
  const storage = Object.values(manifest).every(Boolean) && !streamMismatch && !truncated &&
    result.errors.length === 0 ? 'COMPLETE' : 'PARTIAL';
  return {rows, capture: {schema, storage, ...result, manifest}};
}

function stage(directory) {
  return captureSnapshot(directory).capture;
}

function classify(rows, expected) {
  const find = (event) => rows.filter((row) => row.source === 'runner' && row.event === event);
  const [request] = find('close.request');
  const [delivered] = find(expected);
  const [done] = find('close.done');
  const [finished] = find('runner.finished');
  const failures = find('runner.error');
  const losses = rows.filter((row) => row.source === 'supervisor' && ['deadline', 'input.loss', 'child.error', 'observer.channel_lost', 'external.cancel'].includes(row.event));
  const exits = rows.filter((row) => row.source === 'supervisor' && row.event === 'child.close');
  const [exited] = exits;
  const runnerRows = rows.filter((row) => row.source === 'runner');
  const monotonic = runnerRows.every((row, index) => Number.isSafeInteger(row.tick) && row.tick >= 0 &&
    (index === 0 || row.tick >= runnerRows[index - 1].tick));
  const cleanExit = exits.length === 1 && rows.at(-1) === exited && exited.code === 0 && exited.signal === null;
  const unique = [find('close.request'), find('close.done'), find(expected), find('runner.finished')].every((hits) => hits.length <= 1);
  let status;
  if (!cleanExit || !monotonic || (failures.length || find('page.crash').length) || losses.length || !unique || !request || !done || !finished || finished.tick < done.tick || rows.findLast((row) => row.source === 'runner') !== finished) status = 'PARTIAL';
  else if (done.tick <= request.tick) status = 'UNKNOWN';
  else if (!delivered) status = 'MISSING';
  else if (delivered.tick < request.tick) status = 'REVERSED';
  else if (delivered.tick === request.tick || delivered.tick === done.tick) status = 'UNKNOWN';
  else if (delivered.tick > done.tick) status = 'LATE';
  else status = 'ON_TIME';
  return {status, cause: 'UNKNOWN'};
}

function deriveReceiptFields(rows, begin, capture) {
  const verdict = classify(rows, controls[begin.target]);
  if (verdict.status === 'ON_TIME' && (capture.storage !== 'COMPLETE' || capture.observation !== 'COMPLETE' ||
      capture.timing !== 'WITHIN_WINDOW' || capture.sourceOrder !== 'BETWEEN_REQUEST_AND_DONE')) verdict.status = 'PARTIAL';
  if (begin.mode !== 'synthetic' && verdict.status === 'MISSING') {
    verdict.status = capture.storage === 'COMPLETE' && capture.observation === 'COMPLETE' && capture.timing === 'WINDOW_ELAPSED'
      ? 'NOT_OBSERVED_WITHIN_WINDOW' : 'UNKNOWN';
  }
  const request = rows.find((row) => row.source === 'runner' && row.event === 'close.request');
  const receive = rows.find((row) => row.source === 'runner' && row.event === controls[begin.target]);
  const closeReceiveNs = clock(request?.receivedNs) && clock(receive?.receivedNs) && receive.sequence > request.sequence &&
    BigInt(receive.receivedNs) >= BigInt(request.receivedNs)
    ? (BigInt(receive.receivedNs) - BigInt(request.receivedNs)).toString() : null;
  return {verdict, closeReceiveNs};
}

function verifyReceipt(directory, begin, receipt, original) {
  if (begin?.observationSchema === undefined && receipt?.capture === undefined) return null;
  const {capture, rows} = captureSnapshot(directory);
  const primary = capture.manifest['events.jsonl'];
  const identity = Object.fromEntries(['runId', 'target', 'mode', 'engineOrScenario'].map((key) =>
    [key, rows?.[0]?.[key]]));
  const check = checkReceipt(receipt, {manifest: capture.manifest, identity, primary, rows: rows?.length});
  const errors = [...check.errors, ...capture.errors];
  if (begin?.observationSchema !== schema || !isDeepStrictEqual(begin, rows?.[0]) ||
      (original && !isDeepStrictEqual(describe(original), primary))) errors.push('PRIMARY_SNAPSHOT_MISMATCH');
  const derived = rows?.length && Object.hasOwn(controls, rows[0].target)
    ? deriveReceiptFields(rows, rows[0], capture) : null;
  if (receipt && (!derived || !isDeepStrictEqual(receipt.verdict, derived.verdict) ||
      receipt.closeReceiveNs !== derived.closeReceiveNs)) errors.push('RECEIPT_VERDICT_MISMATCH');
  if (receipt && !isDeepStrictEqual(receipt.capture, capture)) errors.push('RECEIPT_CAPTURE_MISMATCH');
  const evidenceIntegrity = errors.length === 0 && capture.storage === 'COMPLETE' ? 'PASS' : 'PARTIAL';
  return {capture: evidenceIntegrity === 'PASS' ? capture : {...capture, storage: 'PARTIAL'},
    byteIntegrity: check.bytes, evidenceIntegrity, errors, derived};
}

function verifyStage(directory, begin, receipt) {
  return verifyReceipt(directory, begin, receipt)?.capture ?? null;
}

module.exports = {analyze, classify, deriveReceiptFields, limit, openJournal, schema, stage, verifyReceipt, verifyStage};
