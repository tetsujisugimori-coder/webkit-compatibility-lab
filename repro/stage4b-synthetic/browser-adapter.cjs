'use strict';
const {performance} = require('node:perf_hooks');
const {CAPS} = require('./coordinator.cjs');

const MARKER = 'stage4b-browser-check';
const HTML = '<!doctype html><meta charset="utf-8"><title>Stage 4-B</title>' +
  '<p id="stage4b-marker">' + MARKER + '</p>';

// The caller owns the already-open blank page and its teardown. This module
// performs one fixed, network-free observation and never launches a browser.
async function observeBlankPage(page, timeoutMs = 2000) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > CAPS.variantMs)
    throw new RangeError('invalid browser observation timeout');
  const started = performance.now();
  const report = {status: 'INCOMPLETE', stop: 'UNOBSERVED', marker: null, events: []};
  if (page.isClosed() || page.url() !== 'about:blank') {
    report.stop = 'BLANK_PAGE_REQUIRED';
    return report;
  }

  let finish, timer;
  let active = true;
  const settled = new Promise(resolve => { finish = resolve; });
  function stop(reason) {
    if (!active || report.stop !== 'UNOBSERVED') return;
    report.stop = reason;
    finish();
  }
  function record(kind) {
    report.events.push({kind, elapsedMs: performance.now() - started});
  }
  const crash = () => { record('PAGE_CRASH_NOTIFICATION'); stop('PAGE_CRASH_NOTIFICATION'); };
  const closed = () => { record('PAGE_CLOSED'); stop('PAGE_CLOSED'); };
  const remaining = () => Math.max(1, Math.ceil(timeoutMs - (performance.now() - started)));

  page.on('crash', crash);
  page.on('close', closed);
  timer = setTimeout(() => stop('OBSERVATION_DEADLINE'), remaining());
  try {
    void (async () => {
      await page.setContent(HTML, {waitUntil: 'domcontentloaded', timeout: remaining()});
      if (report.stop !== 'UNOBSERVED') return;
      if (performance.now() - started >= timeoutMs) return stop('OBSERVATION_DEADLINE');
      record('DOM_CONTENT_LOADED');
      const marker = await page.locator('#stage4b-marker').textContent({timeout: remaining()});
      if (report.stop !== 'UNOBSERVED') return;
      if (performance.now() - started >= timeoutMs) return stop('OBSERVATION_DEADLINE');
      report.marker = marker;
      if (marker === MARKER) {
        report.status = 'COMPLETE';
        stop('MARKER_READ');
      } else {
        stop('MARKER_MISMATCH');
      }
    })().catch(error => {
      stop(performance.now() - started >= timeoutMs || error?.name === 'TimeoutError'
        ? 'OBSERVATION_DEADLINE' : 'PAGE_OPERATION_ERROR');
    });
    await settled;
    return report;
  } finally {
    active = false;
    clearTimeout(timer);
    page.off('crash', crash);
    page.off('close', closed);
  }
}

module.exports = {observeBlankPage};
