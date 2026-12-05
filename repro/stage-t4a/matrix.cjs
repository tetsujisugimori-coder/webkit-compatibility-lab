'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {run} = require('./trial.cjs');

const cases = [];
for (const engine of ['chromium', 'webkit']) {
  for (const revision of ['main', 'pr']) {
    for (const history of ['single', 'preceding']) {
      cases.push({id: 'M' + (cases.length + 1).toString().padStart(2, '0'), engine, revision, history});
    }
  }
}

async function runMatrix(output) {
  if (!output) throw new TypeError('specify a new matrix directory');
  fs.mkdirSync(output, {mode: 0o700});
  fs.writeFileSync(path.join(output, 'cases.json'), JSON.stringify(cases, null, 2) + '\n', {flag: 'wx', mode: 0o600});
  const results = [];
  for (const entry of cases) {
    const receipt = await run('synthetic', 'normal', 'page', path.join(output, entry.id));
    results.push({...entry, execution: 'SYNTHETIC', runId: receipt.runId, status: receipt.verdict.status});
  }
  return results;
}

if (require.main === module) {
  runMatrix(process.argv[2]).then((results) => {
    console.log(JSON.stringify(results));
    if (results.some(({status}) => status !== 'ON_TIME')) process.exitCode = 1;
  }, (error) => { console.error(error.message); process.exitCode = 2; });
}
module.exports = {cases, runMatrix};
