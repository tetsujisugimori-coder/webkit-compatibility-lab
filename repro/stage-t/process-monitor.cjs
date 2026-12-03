'use strict';
const {ChildProcess} = require('node:child_process');
const {performance} = require('node:perf_hooks');
// Adapted from PR #26 at 270201ad (repro/stage4b-synthetic/process-monitor.cjs).
const MAX_OBSERVATION_MS = 5000;

const STREAM_LIMIT = 65536;

// Attach immediately after the caller's spawn. A deadline ends collection.
// The owner retains responsibility for any teardown and descendant inventory.
function monitorChild(child, timeoutMs = 2000, onObservation = () => {}) {
  if (!(child instanceof ChildProcess)) throw new TypeError('expected an owned ChildProcess');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_OBSERVATION_MS)
    throw new RangeError('invalid process observation timeout');
  if (child.exitCode !== null || child.signalCode !== null)
    throw new Error('process observation must attach before exit');
  const started = performance.now();
  const record = {pid: child.pid ?? null, spawnObserved: false, exit: null, close: null, error: null,
    stop: 'UNOBSERVED', streamsEncoding: 'base64', stdout: null, stderr: null, streamsTruncated: false};

  return new Promise(resolve => {
    const buffers = {stdout: Buffer.alloc(0), stderr: Buffer.alloc(0)};
    function capture(name) {
      return data => {
        const bytes = Buffer.from(data);
        const available = STREAM_LIMIT - buffers[name].length;
        if (bytes.length > available) record.streamsTruncated = true;
        if (available > 0) buffers[name] = Buffer.concat([buffers[name], bytes.subarray(0, available)]);
      };
    }
    const stdout = capture('stdout'), stderr = capture('stderr');
    const outcome = (code, signal) => ({code, signal, elapsedMs: performance.now() - started});
    const onSpawn = () => {
      record.spawnObserved = true;
      record.pid = child.pid;
      notify('start', {});
    };
    const onError = error => { record.error = {code: error.code ?? null, message: error.message}; };
    const onExit = (code, signal) => {
      record.exit = outcome(code, signal);
      notify('exit', {code, signal});
    };
    function notify(type, payload) {
      try { onObservation(type, {pid: record.pid, ...payload}); } catch { record.observationFailed = true; }
    }
    const onClose = (code, signal) => {
      record.close = outcome(code, signal);
      finish('STDIO_CLOSED');
    };
    const timer = setTimeout(() => finish('OBSERVATION_DEADLINE'), timeoutMs);
    function finish(reason) {
      clearTimeout(timer);
      child.off('spawn', onSpawn);
      child.off('error', onError);
      child.off('exit', onExit);
      child.off('close', onClose);
      child.stdout?.off('data', stdout);
      child.stderr?.off('data', stderr);
      record.stop = reason;
      if (child.stdout) record.stdout = buffers.stdout.toString('base64');
      if (child.stderr) record.stderr = buffers.stderr.toString('base64');
      resolve(record);
    }
    child.once('spawn', onSpawn);
    child.once('error', onError);
    // Keep a harmless guard through close if the collection deadline happens first.
    const guard = () => {};
    child.on('error', guard);
    child.once('close', () => child.off('error', guard));
    child.once('exit', onExit);
    child.once('close', onClose);
    child.stdout?.on('data', stdout);
    child.stderr?.on('data', stderr);
  });
}

async function observeChild(observer, sourceId, targetId, child, {startId, role, timeoutMs} = {}) {
  const identity = {start_id: startId ?? null, role: role ?? null, owned: true, parent_pid: process.pid};
  const record = await monitorChild(child, timeoutMs, (type, payload) => {
    observer.ingest(sourceId, {event_type: 'process.' + type, target_id: targetId,
      phase: 'supervisor', payload: {...payload, ...identity}});
  });
  observer.ingest(sourceId, {event_type: 'process.capture', target_id: targetId, phase: 'supervisor',
    payload: {stop: record.stop, stdio_closed: record.close !== null, streams_truncated: record.streamsTruncated}});
  if (record.stop !== 'STDIO_CLOSED' || record.error || record.observationFailed || record.streamsTruncated ||
      !record.spawnObserved || !record.exit) {
    observer.coverage(sourceId, 'coverage.gap', {phase: 'supervisor', payload: {
      reason: record.stop === 'OBSERVATION_DEADLINE' ? record.stop : 'PROCESS_CAPTURE_INCOMPLETE',
    }});
  }
  return record;
}

module.exports = {observeChild};
