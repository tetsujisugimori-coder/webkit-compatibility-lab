'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {describe, evaluateWindow, parseJournal} = require('./evidence-contract.cjs');
const {deriveReceiptFields, stage, verifyReceipt} = require('./observation.cjs');

function fixture(t, mutation = () => {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 't4ab-'));
  t.after(() => fs.rmSync(folder, {recursive: true, force: true}));
  const id = {runId: 'run-1', target: 'browser', mode: 'synthetic', engineOrScenario: 'normal'};
  const begin = {...id, observationSchema: 1, source: 'supervisor', event: 'trial.begin', pid: 5, seenNs: '0'};
  const events = ['close.request', 'browser.disconnected', 'close.done', 'runner.finished'];
  const emitted = events.map((event, i) => ({sequence: i+1, event, emittedNs: String((i+1)*10_000_000), targetId: 'run-1:browser'}));
  const received = emitted.map((row, i) => ({...row, receivedNs: String((i+1)*11_000_000)}));
  const inputs = {begin, emitted, received, abnormal: false};
  mutation(inputs);
  const rows = [begin, ...(inputs.abnormal ? [{source: 'supervisor', event: 'external.cancel', seenNs: '0'}] : []),
    ...received.map((r) => ({source: 'runner', event: r.event, runnerSequence: r.sequence,
      receivedNs: r.receivedNs, targetId: r.targetId, emittedNs: r.emittedNs, tick: Number(BigInt(r.emittedNs)/1000n), seenNs: r.receivedNs})),
    ...['stdout','stderr'].map((name) => ({source:'supervisor', event:'stream.end', seenNs:'1000000000', name, bytes: 0})),
    {source:'supervisor', event:'child.close', seenNs:'1000000000', code:0, signal:null}];
  rows.forEach((r,i)=>Object.assign(r,{runId:id.runId,sequence:i+1}));
  const write = (name, rows) => fs.writeFileSync(path.join(folder,name),rows.map(r=>JSON.stringify(r)+'\n').join(''));
  write('events.jsonl',rows);
  write('emitted.jsonl',emitted);
  write('received.jsonl',received);
  for (const n of ['stdout','stderr']) fs.writeFileSync(path.join(folder,n+'.log'),'');
  const receipt = {...id, ...describe(fs.readFileSync(path.join(folder,'events.jsonl'))), rows:rows.length};
  receipt.capture=stage(folder);
  Object.assign(receipt,deriveReceiptFields(rows, begin, receipt.capture));
  return {folder, begin, receipt};
}

test('01 valid receipt is anchored to its five files and derived outcome', (t) => {
  const x=fixture(t);
  const r=verifyReceipt(x.folder,x.begin,x.receipt);
  assert.equal(r.byteIntegrity,'PASS');
  assert.equal(r.evidenceIntegrity,'PASS');
  assert.equal(r.derived.verdict.status,'ON_TIME');
});

const malformedReceipts = [
  ['02 contradicted verdict',(r)=>{r.verdict.status='MISSING';},'PASS','RECEIPT_VERDICT_MISMATCH'],
  ['03 size mismatch',(r)=>{r.bytes++;},'FAIL','RECEIPT_BYTES_MISMATCH'],
  ['04 hash mismatch',(r)=>{r.sha256='f'.repeat(64);},'FAIL','RECEIPT_BYTES_MISMATCH'],
  ['06 target mismatch',(r)=>{r.target='page';},'PASS','RECEIPT_IDENTITY_MISMATCH'],
  ['07 correlation mismatch',(r)=>{r.runId='foreign';},'PASS','RECEIPT_IDENTITY_MISMATCH'],
  ['21 elapsed claim mismatch',(r)=>{r.closeReceiveNs='0';},'PASS','RECEIPT_VERDICT_MISMATCH'],
  ['22 cause claim mismatch',(r)=>{r.verdict.cause='PROVEN';},'PASS','RECEIPT_VERDICT_MISMATCH'],
];
for(const [name, mutate, byteIntegrity, code] of malformedReceipts) test(name,(t)=>{
  const x=fixture(t);
  mutate(x.receipt);
  const r=verifyReceipt(x.folder,x.begin,x.receipt);
  assert.equal(r.byteIntegrity,byteIntegrity);
  assert.equal(r.evidenceIntegrity,'PARTIAL');
  assert.ok(r.errors.includes(code));
});
test('05 missing journal and 17 missing final receipt cannot pass', (t)=>{
  const x=fixture(t);
  assert.equal(verifyReceipt(x.folder,x.begin,null).evidenceIntegrity,'PARTIAL');
  fs.unlinkSync(path.join(x.folder,'received.jsonl'));
  assert.equal(verifyReceipt(x.folder,x.begin,x.receipt).evidenceIntegrity,'PARTIAL');
});
for(const [name,mutate] of [
  ['08 sequence gap',x=>{x.received[1].sequence=9;}],
  ['09 duplicate notification',x=>{x.received[2].event=x.emitted[2].event='browser.disconnected';}],
  ['10 receiver clock order reversed',x=>{x.received[1].receivedNs='1';}],
]) test(name,(t)=>{
  const x=fixture(t,mutate);
  assert.equal(verifyReceipt(x.folder,x.begin,x.receipt).evidenceIntegrity,'PARTIAL');
});
const point=(ms,clock='receiver')=>({ns:String(ms*1_000_000),clock});
const base={request:point(0),end:point(300),boundary:'CLEAN',deadlineMs:250};
for(const [name,change,expect] of [
  ['11 within inclusive deadline',{receive:point(250)},'WITHIN'],
  ['12 after deadline',{receive:point(251)},'AFTER'],
  ['13 unobserved through completed window',{},'NOT_OBSERVED_BY_END'],
  ['14 window above observation horizon',{deadlineMs:500},'UNKNOWN'],
  ['15 observation interruption',{boundary:'INTERRUPTED'},'INTERRUPTED'],
  ['16 foreign clock',{receive:point(5,'source')},'UNKNOWN'],
  ['23 event beyond terminal',{receive:point(310)},'UNKNOWN'],
]) test(name,()=>assert.equal(evaluateWindow({...base,...change}),expect));

test('18 legacy data carries no staged integrity claim', (t)=>{
  const x=fixture(t);
  assert.equal(verifyReceipt(x.folder,{...x.begin,observationSchema:undefined},{verdict:{status:'ON_TIME'}}),null);
});
test('19 valid notice after a recorded abnormality remains partial', (t)=>{
  const x=fixture(t,input=>{input.abnormal=true;});
  const r=verifyReceipt(x.folder,x.begin,x.receipt);
  assert.equal(r.derived.verdict.status,'PARTIAL');
  assert.equal(r.capture.notification,'OBSERVED');
  assert.equal(r.capture.observation,'PARTIAL');
});
test('20 malformed rows and missing essential fields', (t)=>{
  assert.throws(()=>parseJournal(Buffer.from('null\n')),/invalid journal row/);
  assert.throws(()=>parseJournal(Buffer.from('{}')),/unfinished line/);
  const x=fixture(t,input=>{delete input.received[1].targetId;});
  assert.equal(verifyReceipt(x.folder,x.begin,x.receipt).evidenceIntegrity,'PARTIAL');
});
