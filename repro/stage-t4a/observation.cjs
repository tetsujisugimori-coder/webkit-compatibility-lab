'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');

const schema = 1;
const windowMs = 250;
const limit = 64;
const controls = {page: 'page.close', context: 'context.close', browser: 'browser.disconnected'};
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
  try {
    const lines = new TextDecoder('utf-8', {fatal: true}).decode(bytes).split('\n');
    return lines.pop() === '' ? lines.map(JSON.parse) : null;
  } catch {
    return null;
  }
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
        (i === 0 || BigInt(row.seenNs) >= BigInt(rows[i - 1].seenNs)))) errors.push('JOURNAL_BOUNDARY');
  const gaps = [];
  for (const [name, list] of [['emission', emitted], ['receipt', received]]) {
    if (!list?.length || !list.every((row, i) => row && row.targetId === targetId && clock(row.emittedNs) &&
      row.sequence === i + 1 && typeof row.event === 'string' &&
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
  let notification = !received ? 'UNAVAILABLE' : gaps.includes('receipt') || observations.length > 1 || requests.length > 1
    ? 'UNKNOWN' : notice ? 'OBSERVED' : 'NOT_OBSERVED';
  let timing = 'UNKNOWN';
  let deadlineNs = null;
  if (requests.length === 1 && !gaps.includes('receipt')) {
    deadlineNs = (BigInt(request.receivedNs) + BigInt(windowMs) * 1_000_000n).toString();
    if (notification === 'OBSERVED') {
      timing = notice.sequence < request.sequence ? 'REVERSED' :
        BigInt(notice.receivedNs) > BigInt(deadlineNs) ? 'AFTER_DEADLINE' : 'WITHIN_WINDOW';
    } else if (notification === 'NOT_OBSERVED' && clock(terminal?.seenNs) && BigInt(terminal.seenNs) >= BigInt(deadlineNs)) {
      timing = 'WINDOW_ELAPSED';
    }
  }
  const abnormal = (rows ?? []).some((row) => ['page.crash', 'runner.error', 'deadline', 'input.loss', 'child.error',
    'observer.channel_lost', 'external.cancel', 'stream.truncated'].includes(row?.event));
  const finished = primary.filter((row) => row.event === 'runner.finished');
  const completions = primary.filter((row) => row.event === 'close.done');
  const [done] = completions;
  if (terminal?.code === 0 && (requests.length !== 1 || completions.length !== 1 || finished.length !== 1 ||
      primary.at(-1) !== finished[0] || request.sequence >= done.sequence)) {
    errors.push('WORKER_COMPLETION_UNCONFIRMED');
  }
  const sourceOrder = observationOrder(request, notice, done);
  const complete = errors.length === 0 && !abnormal && terminal.code === 0;
  return {notification, timing, deadlineNs, windowMs, sourceOrder, browserEmission: 'UNKNOWN',
    observation: complete ? 'COMPLETE' : 'PARTIAL', errors};
}

function stage(directory) {
  const buffers = Object.fromEntries(files.map((name) => {
    try {
      const filename = path.join(directory, name);
      if (fs.statSync(filename).size > 2 * 1024 * 1024) return [name, null];
      return [name, fs.readFileSync(filename)];
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'EPERM', 'EIO'].includes(error.code)) throw error;
      return [name, null];
    }
  }));
  const manifest = Object.fromEntries(files.map((name) => [name, buffers[name] && {
    bytes: buffers[name].length, sha256: createHash('sha256').update(buffers[name]).digest('hex'),
  }]));
  const rows = journal(buffers['events.jsonl']);
  const result = analyze(rows, journal(buffers['emitted.jsonl']), journal(buffers['received.jsonl']));
  const streamMismatch = ['stdout', 'stderr'].some((name) =>
    rows?.find((row) => row?.source === 'supervisor' && row.event === 'stream.end' && row.name === name)?.bytes !== manifest[name + '.log']?.bytes);
  const truncated = rows?.some((row) => row?.source === 'supervisor' && row.event === 'stream.truncated');
  const storage = Object.values(manifest).every(Boolean) && !streamMismatch && !truncated &&
    result.errors.length === 0 ? 'COMPLETE' : 'PARTIAL';
  return {schema, storage, ...result, manifest};
}

function verifyStage(directory, begin, receipt) {
  if (begin.observationSchema === undefined && receipt?.capture === undefined) return null;
  const capture = stage(directory);
  const falseNormal = receipt?.verdict?.status === 'ON_TIME' &&
    (capture.observation !== 'COMPLETE' || capture.timing !== 'WITHIN_WINDOW' ||
      capture.sourceOrder !== 'BETWEEN_REQUEST_AND_DONE');
  if (begin.observationSchema !== schema || falseNormal || !isDeepStrictEqual(capture, receipt?.capture)) {
    return {...capture, storage: 'PARTIAL'};
  }
  return capture;
}

module.exports = {analyze, limit, openJournal, schema, stage, verifyStage};
