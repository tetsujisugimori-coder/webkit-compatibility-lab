'use strict';

const {setTimeout: delay} = require('node:timers/promises');
const [mode, variant, target] = process.argv.slice(2);
const expected = {page: 'page.close', context: 'context.close', browser: 'browser.disconnected'}[target];

let sequence = 0;
function record(event) {
  process.send({sequence: ++sequence, tick: Number(process.hrtime.bigint() / 1_000n), event});
}

async function synthetic() {
  if (variant === 'reversed') { record(expected); await delay(5); }
  record('close.request');
  if (variant === 'interrupted') return 3;
  await delay(5);
  if (variant === 'normal') { record(expected); await delay(5); }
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
        process.send({sequence: ++sequence, tick: Number(process.hrtime.bigint() / 1_000n), event: 'runner.finished'},
          (error) => error ? reject(error) : resolve());
      });
    }
  } catch {
    record('runner.error');
    process.exitCode = 4;
  } finally { process.disconnect(); }
})();
