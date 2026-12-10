'use strict';

const {setTimeout: delay} = require('node:timers/promises');
const fs = require('node:fs');
const path = require('node:path');
const [mode, variant, target, output, runId] = process.argv.slice(2);
const expected = {page: 'page.close', context: 'context.close', browser: 'browser.disconnected'}[target];

const {openJournal} = require('./observation.cjs');
const emission = openJournal(path.join(output, 'emitted.jsonl'));
let sequence = 0;
function record(event, callback) {
  const emitted = process.hrtime.bigint();
  const row = {sequence: ++sequence, event, emittedNs: emitted.toString(), targetId: runId + ':' + target};
  emission.append(row);
  process.send({...row, tick: Number(emitted / 1_000n)}, callback);
}

async function synthetic() {
  if (variant === 'reversed') { record(expected); await delay(5); }
  record('close.request');
  if (variant === 'interrupted') return 3;
  await delay(5);
  if (variant === 'streams') {
    process.stdout.write('synthetic stdout\n');
    process.stderr.write('synthetic stderr\n');
  }
  if (variant === 'normal' || variant === 'streams') { record(expected); await delay(5); }
  record('close.done');
  if (variant === 'late') { await delay(5); record(expected); }
  return 0;
}

async function control() {
  const engines = require('playwright-core');
  const browser = await engines[variant].launch({headless: true});
  let context;
  let page;
  const pageClose = () => record('page.close');
  const pageCrash = () => record('page.crash');
  const contextClose = () => record('context.close');
  const browserDisconnect = () => record('browser.disconnected');
  try {
    context = await browser.newContext();
    page = await context.newPage();
    await page.goto('about:blank');
    page.on('close', pageClose);
    page.on('crash', pageCrash);
    context.on('close', contextClose);
    browser.on('disconnected', browserDisconnect);
    const {captureRuntime, ownedDescendants, verifyRuntime} = require('./environment.cjs');
    const inventory = captureRuntime(ownedDescendants(process.pid), {engine: variant});
    const evidence = {inventory, localReferenceSha256: null};
    let mismatch;
    if (mode !== 'calibration') {
      try { evidence.localReferenceSha256 = verifyRuntime(inventory, process.env.T4A_RUNTIME_REFERENCE); }
      catch (error) {
        mismatch = error;
        evidence.referenceError = error.message;
      }
    }
    const fd = fs.openSync(path.join(output, 'runtime.json'), 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(evidence, null, 2) + '\n');
      fs.fdatasyncSync(fd);
    } finally { fs.closeSync(fd); }
    const directory = fs.openSync(output, 'r');
    try { fs.fsyncSync(directory); }
    finally { fs.closeSync(directory); }
    if (mismatch) throw mismatch;

    const saved = new Promise((resolve, reject) => {
      process.once('message', (message) => {
        if (message === 'ready.saved') resolve();
        else reject(new Error('unexpected readiness response'));
      });
    });
    record('observation.ready');
    await saved;
    if (mode === 'channel-loss') process.disconnect();
    if (['cancel', 'observer-loss', 'channel-loss'].includes(mode)) {
      // The external guard owns cancellation and cleanup for these controls.
      await delay(60_000);
      throw new Error('external control was not delivered');
    }
    record('close.request');
    await {page, context, browser}[target].close();
    record('close.done');
    await delay(250);
  } finally {
    page?.off('close', pageClose);
    page?.off('crash', pageCrash);
    context?.off('close', contextClose);
    browser.off('disconnected', browserDisconnect);
    await browser.close();
  }
  return 0;
}

(async () => {
  try {
    process.exitCode = await (mode === 'synthetic' ? synthetic() : control());
    if (process.exitCode === 0) {
      await new Promise((resolve, reject) => {
        record('runner.finished',
          (error) => error ? reject(error) : resolve());
      });
    }
  } catch (error) {
    console.error(error.stack ?? error);
    if (process.connected) record('runner.error');
    process.exitCode = 4;
  } finally {
    emission.close();
    if (process.connected) process.disconnect();
  }
})();
