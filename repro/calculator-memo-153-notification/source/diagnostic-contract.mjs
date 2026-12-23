import { validateImmediate, validateReflection, PROBE_CASES } from './storage-visibility-observation.mjs';

export const MODES = Object.freeze([
  { id:'control-no-writer-no-listener', writerRead:false, observeEvents:false },
  { id:'writer-only', writerRead:true, observeEvents:false },
  { id:'notification-only', writerRead:false, observeEvents:true },
  { id:'combined', writerRead:true, observeEvents:true }
].map(Object.freeze));
export const REPEATS=3;
const finite = x => typeof x==='number' && Number.isFinite(x) && x>=0;
const value = x => x===null||typeof x==='string';
const ordered = xs => xs.every((x,i)=>finite(x)&&(!i||x>=xs[i-1]));
const knownCase = n=>PROBE_CASES.includes(n);
export function expectedWrites(name) {
  if(!knownCase(name))throw new Error('unknown case');
  return name===PROBE_CASES[0]?['B']:['B','B','A'];
}
function modeOf(id){return MODES.find(m=>m.id===id)}
function hostValid(h){return h && ordered([h.writerDispatchMs,h.writerReturnMs,h.receiverDispatchMs,h.receiverReturnMs]);}
function writerStatus(row, mode, errors){
  if(!mode.writerRead){
    if(row.writerReceipts!==null){errors.push('unexpected writer instrumentation');return 'UNKNOWN';}
    return 'NOT_INSTRUMENTED';
  }
  const writes=expectedWrites(row.name);
  if(!Array.isArray(row.writerReceipts)||row.writerReceipts.length!==writes.length){errors.push('writer receipt count');return 'UNKNOWN';}
  for(let i=0;i<writes.length;i++){
    const x=row.writerReceipts[i];
    if(x?.operationId!==row.contextId+':'+i||x.requested!==writes[i]||x.clockDomain!==row.contextId+':writer'||!value(x.before)||!value(x.after)||!ordered([x.beforeMs,x.setStartMs,x.setReturnMs,x.afterMs])||x.setReturned!==true||
      (i&&x.beforeMs<row.writerReceipts[i-1].afterMs)){
      errors.push('writer receipt identity/shape/order '+i);return 'UNKNOWN';
    }
  }
  return row.writerReceipts.every(x=>x.after===x.requested)?'MATCHED_SAME_TASK':'MISMATCH_SAME_TASK';
}
function eventStatus(row,mode,errors){
  if(!mode.observeEvents){
    if(row.notifications!==null){errors.push('unexpected notification instrumentation');return 'UNKNOWN';}
    return 'NOT_INSTRUMENTED';
  }
  if(!row.notifications){errors.push('notification snapshot absent');return 'UNKNOWN';}
  const channels=['receiver','writer'];
  for(const role of channels){
    const x=row.notifications[role];
    if(!x||x.clockDomain!==row.contextId+':'+role||!finite(x.installedMs)||!finite(x.snapshotMs)||x.snapshotMs<x.installedMs||!Array.isArray(x.events)){errors.push('notification envelope '+role);return 'UNKNOWN';}
    if(!ordered(x.events.map(e=>e?.atMs))||x.events.some((e,i)=>!e||e.sequence!==i||e.key!==row.key||!value(e.oldValue)||!value(e.newValue)||!['writer','receiver'].includes(e.sourceRole)||typeof e.trusted!=='boolean'||e.atMs<x.installedMs||e.atMs>x.snapshotMs)){
      errors.push('notification shape/order '+role);return 'UNKNOWN';
    }
  }
  const rec=row.notifications.receiver.events;
  if(channels.some(role=>row.notifications[role].events.some(e=>!e.trusted||e.sourceRole===role)))return 'UNEXPECTED_SOURCE_OR_UNTRUSTED';
  if(!rec.length)return 'NONE_OBSERVED_IN_WINDOW';
  const nominal=expectedWrites(row.name);
  // This is a comparison with the nominal requested writes, NOT proof of notification loss:
  // setting an unchanged value does not necessarily generate a storage event.
  return rec.length===nominal.length&&rec.every((e,i)=>e.newValue===nominal[i]&&e.oldValue===(nominal[i]==='B'?'A':'B'))?'NOMINAL_SEQUENCE_OBSERVED':'DIFFERENT_FROM_NOMINAL_SEQUENCE';
}
function readValid(r,role,contextId,valueExpected){
  return r?.clockDomain===contextId+':'+role&&ordered([r.readStartMs,r.readReturnMs])&&value(r.actual)&&r.actual===valueExpected;
}
export function classify(row) {
  const errors=[];
  const mode=modeOf(row?.mode);
  if(!mode||!knownCase(row?.name)||typeof row.contextId!=='string'||row.clockPolicy!=='host-and-per-page-distinct'||row.HOLD!==true||row.executionAllowed!==false){
    return {shape:'UNKNOWN',errors:['row boundary/identity'],raw:'UNKNOWN',writer:'UNKNOWN',late:'UNKNOWN',notification:'UNKNOWN',root:'UNKNOWN',HOLD:true,executionAllowed:false};
  }
  if(row.error||!Array.isArray(row.pageErrors)||row.pageErrors.length)errors.push('execution/page error');
  const rawErrors=validateImmediate(row.immediate,row.name);
  const precursorErrors=row.name===PROBE_CASES[1]?validateImmediate(row.precursor,PROBE_CASES[0]):row.precursor===null?[]:['unexpected precursor'];
  if(!hostValid(row.host)||Math.abs((row.host.receiverReturnMs-row.host.writerReturnMs)-row.immediate?.elapsedMs)>1e-7)rawErrors.push('host call order/duration');
  if(!readValid(row.receiverRead,'receiver',row.contextId,row.immediate?.actual))rawErrors.push('receiver immediate receipt');
  if(row.name===PROBE_CASES[1]){
    if(!hostValid(row.precursorHost)||Math.abs((row.precursorHost.receiverReturnMs-row.precursorHost.writerReturnMs)-row.precursor?.elapsedMs)>1e-7)precursorErrors.push('precursor host call order/duration');
    if(!readValid(row.precursorRead,'receiver',row.contextId,row.precursor?.actual))precursorErrors.push('precursor receipt');
  }
  // An observed, valid raw FAIL survives incomplete later or precursor observations.
  const raw=(!rawErrors.length&&row.immediate?.status==='FAIL')||(!precursorErrors.length&&row.precursor?.status==='FAIL')?'FAIL':rawErrors.length||precursorErrors.length?'UNKNOWN':'PASS';
  errors.push(...rawErrors,...precursorErrors);
  const writer=writerStatus(row,mode,errors);
  const later=validateReflection(row.late,row.name);
  if(!later.length&&JSON.stringify(row.late.immediate)!==JSON.stringify(row.immediate))later.push('different immediate receipt');
  if(!Array.isArray(row.lateReads)||row.lateReads.length!==row.late?.samples?.length||row.lateReads?.some((p,i)=>!readValid(p?.receiver,'receiver',row.contextId,row.late.samples[i].receiver)||!readValid(p?.writer,'writer',row.contextId,row.late.samples[i].writer)||(i>0&&(p.receiver.readStartMs<row.lateReads[i-1].receiver.readReturnMs||p.writer.readStartMs<row.lateReads[i-1].writer.readReturnMs))))later.push('late read receipt binding/order');
  errors.push(...later);
  const late=later.length||!row.late?.complete?'UNKNOWN':row.late.reflection.status;
  const notification=eventStatus(row,mode,errors);
  // No common absolute clock between pages, and no root cause assignment.
  return {shape:errors.length?'UNKNOWN':'VALID',errors,raw,writer,late,notification,root:'UNKNOWN',HOLD:true,executionAllowed:false};
}
