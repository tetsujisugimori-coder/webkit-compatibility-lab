import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, MODES, expectedWrites } from './diagnostic-contract.mjs';
import { immediateObservation, PROBE_CASES, SAMPLE_OFFSETS_MS } from './storage-visibility-observation.mjs';
const clone=structuredClone;
function fixture(name=PROBE_CASES[0],mode='combined',actual=name===PROBE_CASES[0]?'B':'A'){
  const ctx='test-context',key='test-key',m=MODES.find(x=>x.id===mode);
  const immediate=immediateObservation(name,actual,2);
  const writes=expectedWrites(name);
  const sampleValues=SAMPLE_OFFSETS_MS.map((targetMs,i)=>({targetMs,elapsedMs:targetMs+2,receiver:immediate.expected,writer:immediate.expected}));
  const read=(role,actual,ms)=>({clockDomain:ctx+':'+role,actual,readStartMs:ms,readReturnMs:ms+.1});
  const host={writerDispatchMs:10,writerReturnMs:11,receiverDispatchMs:12,receiverReturnMs:13};
  return {
    name,mode,contextId:ctx,key,HOLD:true,executionAllowed:false,clockPolicy:'host-and-per-page-distinct',pageErrors:[],
    immediate,host,receiverRead:read('receiver',actual,10),precursor:name===PROBE_CASES[1]?immediateObservation(PROBE_CASES[0],'B',2):null,
    precursorHost:name===PROBE_CASES[1]?{writerDispatchMs:2,writerReturnMs:3,receiverDispatchMs:4,receiverReturnMs:5}:null,
    precursorRead:name===PROBE_CASES[1]?read('receiver','B',2):null,
    writerReceipts:m.writerRead?writes.map((requested,i)=>({operationId:ctx+':'+i,clockDomain:ctx+':writer',requested,before:requested==='B'?'A':'B',after:requested,beforeMs:i*5,setStartMs:i*5+1,setReturned:true,setReturnMs:i*5+2,afterMs:i*5+3})):null,
    late:{immediate,samples:sampleValues,complete:true,error:null,reflection:{status:'MATCHED_LAST_TWO',firstJointMatchMs:2,allSamplesMatch:true,lastTwoMatch:true},HOLD:true,executionAllowed:false},
    lateReads:sampleValues.map((x,i)=>({receiver:read('receiver',x.receiver,20+i*20),writer:read('writer',x.writer,100+i*20)})),
    notifications:m.observeEvents?{receiver:{clockDomain:ctx+':receiver',installedMs:0,snapshotMs:400,events:writes.map((v,i)=>({sequence:i,key,oldValue:v==='B'?'A':'B',newValue:v,sourceRole:'writer',trusted:true,atMs:i+20}))},writer:{clockDomain:ctx+':writer',installedMs:0,snapshotMs:400,events:[]}}:null
  };
}
const valid=(row,raw,writer,notification)=>{let c=classify(row);assert.equal(c.shape,'VALID');assert.equal(c.raw,raw);assert.equal(c.writer,writer);assert.equal(c.notification,notification);assert.equal(c.root,'UNKNOWN');assert.equal(c.HOLD,true);assert.equal(c.executionAllowed,false);return c};
test('all four instrument combinations x both cases',()=>{
  for(const name of PROBE_CASES)for(const m of MODES)
    valid(fixture(name,m.id),'PASS',m.writerRead?'MATCHED_SAME_TASK':'NOT_INSTRUMENTED',m.observeEvents?'NOMINAL_SEQUENCE_OBSERVED':'NOT_INSTRUMENTED');
});
test('stale A then later B, writer B and notifications matched still raw FAIL',()=>valid(fixture(PROBE_CASES[0],'combined','A'),'FAIL','MATCHED_SAME_TASK','NOMINAL_SEQUENCE_OBSERVED'));
test('ABA stale B then later A stays raw FAIL',()=>valid(fixture(PROBE_CASES[1],'combined','B'),'FAIL','MATCHED_SAME_TASK','NOMINAL_SEQUENCE_OBSERVED'));
test('ABA precursor failure persists despite final immediate success',()=>{let r=fixture(PROBE_CASES[1]);r.precursor=immediateObservation(PROBE_CASES[0],'A',2);r.precursorRead.actual='A';valid(r,'FAIL','MATCHED_SAME_TASK','NOMINAL_SEQUENCE_OBSERVED');});
test('raw PASS but writer self-read mismatch is separate',()=>{let r=fixture();r.writerReceipts[0].after='A';valid(r,'PASS','MISMATCH_SAME_TASK','NOMINAL_SEQUENCE_OBSERVED');});
test('raw PASS without notification is not proof of delivery or loss',()=>{let r=fixture();r.notifications.receiver.events=[];valid(r,'PASS','MATCHED_SAME_TASK','NONE_OBSERVED_IN_WINDOW');});
test('duplicate/reordered notifications are observed sequence mismatch',()=>{let r=fixture(PROBE_CASES[1]);r.notifications.receiver.events[0].newValue='A';valid(r,'PASS','MATCHED_SAME_TASK','DIFFERENT_FROM_NOMINAL_SEQUENCE');});
test('untrusted/self-source event classified separately',()=>{let r=fixture();r.notifications.receiver.events[0].sourceRole='receiver';valid(r,'PASS','MATCHED_SAME_TASK','UNEXPECTED_SOURCE_OR_UNTRUSTED');});
test('missing later samples keep valid immediate FAIL',()=>{let r=fixture(PROBE_CASES[0],'combined','A');delete r.late;delete r.lateReads;let c=classify(r);assert.equal(c.raw,'FAIL');assert.equal(c.late,'UNKNOWN');assert.equal(c.shape,'UNKNOWN');});
test('page error after immediate preserves raw FAIL',()=>{let r=fixture(PROBE_CASES[0],'combined','A');r.error='context closed';let c=classify(r);assert.equal(c.raw,'FAIL');assert.equal(c.shape,'UNKNOWN');});
test('forged raw PASS rejected',()=>{let r=fixture(PROBE_CASES[0],'combined','A');r.immediate={...r.immediate,status:'PASS'};assert.equal(classify(r).raw,'UNKNOWN');});
test('wrong case expectation rejected',()=>{let r=fixture();r.immediate={...r.immediate,expected:'A'};assert.equal(classify(r).raw,'UNKNOWN');});
test('wrong immediate host time rejected',()=>{let r=fixture();r.host.receiverReturnMs=13.5;assert.equal(classify(r).raw,'UNKNOWN');});
test('wrong receiver read binding rejected',()=>{let r=fixture();r.receiverRead.clockDomain='wrong';assert.equal(classify(r).raw,'UNKNOWN');});
test('writer operation collision rejected',()=>{let r=fixture(PROBE_CASES[1]);r.writerReceipts[1].operationId=r.writerReceipts[0].operationId;assert.equal(classify(r).writer,'UNKNOWN');});
test('writer clock reversal rejected',()=>{let r=fixture();r.writerReceipts[0].afterMs=0;assert.equal(classify(r).writer,'UNKNOWN');});
test('notification clock reversal and malformed event rejected',()=>{let r=fixture();r.notifications.receiver.events[0].atMs=-1;assert.equal(classify(r).notification,'UNKNOWN');r.notifications.receiver.events=[null];assert.equal(classify(r).notification,'UNKNOWN');});
test('missing notification snapshot rejected',()=>{let r=fixture();r.notifications=null;assert.equal(classify(r).notification,'UNKNOWN');assert.equal(classify(r).shape,'UNKNOWN');});
test('unexpected observer equipment rejected',()=>{let r=fixture(PROBE_CASES[0],'notification-only');r.writerReceipts=fixture().writerReceipts;assert.equal(classify(r).writer,'UNKNOWN');});
test('late sample receipt cannot be rebound to a different actual',()=>{let r=fixture();r.lateReads[0].receiver.actual='A';assert.equal(classify(r).late,'UNKNOWN');});
test('later checkpoint from different immediate rejected',()=>{let r=fixture();r.late={...r.late,immediate:immediateObservation(PROBE_CASES[0],'A',2)};assert.equal(classify(r).late,'UNKNOWN');});
test('unsafe scope rejected',()=>{let r=fixture();r.executionAllowed=true;let c=classify(r);assert.equal(c.raw,'UNKNOWN');assert.equal(c.executionAllowed,false);assert.equal(c.HOLD,true);});
test('separate clock domains not compared numerically',()=>{let r=fixture();r.notifications.writer.snapshotMs=1e6;r.notifications.receiver.snapshotMs=40;valid(r,'PASS','MATCHED_SAME_TASK','NOMINAL_SEQUENCE_OBSERVED');});
test('original oracle still rejects the same two failure signatures',()=>{
  for(const [name,actual] of [[PROBE_CASES[0],'A'],[PROBE_CASES[1],'B']])assert.equal(immediateObservation(name,actual,.5).status,'FAIL');
});
