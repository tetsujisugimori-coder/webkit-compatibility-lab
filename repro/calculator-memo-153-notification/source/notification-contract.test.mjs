import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectedWrites, MODES } from './diagnostic-contract.mjs';
import { classifyPhase2 } from './notification-contract.mjs';
import { immediateObservation, PROBE_CASES, SAMPLE_OFFSETS_MS } from './storage-visibility-observation.mjs';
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

function observed(mode='event-read',actual='A',eventFirst=false){
 const base=mode==='writer-only'?'writer-only':mode==='control-no-writer-no-listener'?mode:'combined';
 const r=fixture(PROBE_CASES[0],base,actual); r.mode=mode;
 let seq=0; const orderRead=(read)=>Object.assign(read,{startOrder:++seq,returnOrder:++seq});
 const recordEvent=()=>{
   if(!r.notifications)return;
   const e=r.notifications.receiver.events[0]; e.order=++seq;e.atMs=eventFirst?5:15;
   const a={eventSequence:0,order:seq+1,atMs:e.atMs+.1,read:null};
   if(mode!=='blocked-app'){++seq;
     if(mode==='event-read')a.read={startOrder:++seq,startMs:e.atMs+.2,actual:'B',returnMs:e.atMs+.3,returnOrder:++seq};
     r.notifications.receiver.applicationEvents.push(a);
   }
 };
 if(r.notifications){r.notifications.receiver.applicationEvents=[];r.notifications.writer.applicationEvents=[];}
 if(eventFirst)recordEvent();orderRead(r.receiverRead);
 if(!eventFirst)recordEvent();
 r.lateReads.forEach(x=>orderRead(x.receiver)); return r;
}
test('five modes preserve safety and raw failure',()=>{
 for(const mode of ['control-no-writer-no-listener','writer-only','combined','event-read','blocked-app']){
  const c=classifyPhase2(observed(mode)); assert.deepEqual(c.errors,[]);assert.equal(c.shape,'VALID');assert.equal(c.raw,'FAIL');assert.equal(c.root,'UNKNOWN');assert.equal(c.HOLD,true);assert.equal(c.executionAllowed,false);
 }
});
test('old read before event, later new read',()=>{const c=classifyPhase2(observed());assert.equal(c.singleTransition.eventBeforeImmediate,false);assert.equal(c.singleTransition.notificationRead.actual,'B');assert(c.singleTransition.firstLaterB>c.singleTransition.eventOrder);});
test('event before stale immediate read remains FAIL',()=>{const c=classifyPhase2(observed('event-read','A',true));assert.equal(c.shape,'VALID');assert.equal(c.raw,'FAIL');assert.equal(c.singleTransition.eventBeforeImmediate,true);});
test('blocked application callback still has raw independent read',()=>{const c=classifyPhase2(observed('blocked-app'));assert.equal(c.applicationDelivery,'CAPTURE_ONLY_APP_BLOCKED');assert.equal(c.eventReads.length,0);});
test('blocked callback execution rejected',()=>{let r=observed('blocked-app');r.notifications.receiver.applicationEvents=[{eventSequence:0,order:4,atMs:15.1,read:null}];assert.equal(classifyPhase2(r).shape,'UNKNOWN');});
test('missing application callback rejected',()=>{let r=observed();r.notifications.receiver.applicationEvents=[];assert.equal(classifyPhase2(r).shape,'UNKNOWN');});
test('sequence duplicate rejected and raw failure retained',()=>{let r=observed();r.receiverRead.startOrder=2;const c=classifyPhase2(r);assert.equal(c.shape,'UNKNOWN');assert.equal(c.raw,'FAIL');});
test('invalid event-read chronology rejected',()=>{let r=observed();r.notifications.receiver.applicationEvents[0].read.returnMs=0;assert.equal(classifyPhase2(r).shape,'UNKNOWN');});
test('no events observed is not callback delivered',()=>{let r=observed('event-read');r.notifications.receiver.events=[];r.notifications.receiver.applicationEvents=[];let n=2;for(const x of r.lateReads){x.receiver.startOrder=++n;x.receiver.returnOrder=++n}const c=classifyPhase2(r);assert.equal(c.shape,'VALID');assert.equal(c.applicationDelivery,'NONE_OBSERVED');assert.equal(c.raw,'FAIL');});
test('pass cannot be manufactured by later match',()=>{let r=observed();r.immediate={...r.immediate,status:'PASS'};assert.equal(classifyPhase2(r).raw,'UNKNOWN');});
