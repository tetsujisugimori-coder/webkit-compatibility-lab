import { classify } from './diagnostic-contract.mjs';
export const MODES=Object.freeze([
 {id:'control-no-writer-no-listener',writerRead:false,observeEvents:false,base:'control-no-writer-no-listener'},
 {id:'writer-only',writerRead:true,observeEvents:false,base:'writer-only'},
 {id:'combined',writerRead:true,observeEvents:true,base:'combined'},
 {id:'event-read',writerRead:true,observeEvents:true,base:'combined'},
 {id:'blocked-app',writerRead:true,observeEvents:true,base:'combined'}
].map(Object.freeze));
export const REPEATS=4;
const int=n=>Number.isSafeInteger(n)&&n>0;
const time=n=>typeof n==='number'&&Number.isFinite(n)&&n>=0;
const val=v=>v===null||typeof v==='string';
export function classifyPhase2(row) {
 const mode=MODES.find(m=>m.id===row?.mode);
 const base=classify({...row,mode:mode?.base});
 const errors=[...base.errors];
 const reads=[...(row?.precursorRead?[row.precursorRead]:[]),row?.receiverRead,...(row?.lateReads??[]).map(p=>p.receiver)];
 const orders=[];
 const push=(order,atMs)=>{if(!int(order)||!time(atMs))errors.push('order/time shape');else orders.push({order,atMs});};
 for(const read of reads){
  if(!read||!int(read.startOrder)||!int(read.returnOrder)||read.returnOrder!==read.startOrder+1){errors.push('receiver read order');continue;}
  push(read.startOrder,read.readStartMs);push(read.returnOrder,read.readReturnMs);
 }
 const events=row?.notifications?.receiver?.events??[], apps=row?.notifications?.receiver?.applicationEvents;
 let compared=[];
 if(mode?.observeEvents){
  if(!Array.isArray(events)||!Array.isArray(apps)){errors.push('capture/application envelope');}
  else{
   for(const e of events){if(!e){errors.push('capture event missing');continue;}push(e.order,e.atMs);}
   const blocked=mode.id==='blocked-app';
   if(apps.length!==(blocked?0:events.length))errors.push('application delivery count');
   for(let i=0;i<apps.length;i++){
    const a=apps[i],e=events[i];
    if(!e||!a||a.eventSequence!==i||a.order!==e.order+1||a.atMs<e.atMs){errors.push('capture/application order');continue;}
    push(a.order,a.atMs);
    if(mode.id==='event-read'){
      const r=a.read;
      if(!r||r.startOrder!==a.order+1||r.returnOrder!==r.startOrder+1||r.startMs<a.atMs||r.returnMs<r.startMs||!val(r.actual)){errors.push('event read order/value');continue;}
      push(r.startOrder,r.startMs);push(r.returnOrder,r.returnMs);
      compared.push({eventSequence:i,payload:e.newValue,actual:r.actual,matchesPayload:r.actual===e.newValue});
    }else if(a.read!==null)errors.push('unexpected app read');
   }
   if(row.notifications.writer.applicationEvents?.length!==0)errors.push('writer application events');
  }
 }else if(events.length||apps!==undefined)errors.push('unexpected listener receipt');
 orders.sort((a,b)=>a.order-b.order);
 if(orders.some((x,i)=>x.order!==i+1||(i&&x.atMs<orders[i-1].atMs)))errors.push('receiver sequence gap/duplicate/time inversion');
 let single=null;
 if(row?.name==='web-lock-ignored-by-old-tab'&&mode?.observeEvents&&events.length===1&&events[0]?.newValue==='B'){
  const e=events[0],r=row.receiverRead;
  single={eventOrder:e.order,immediateOrder:r?.startOrder??null,immediateValue:r?.actual??null,eventBeforeImmediate:e.order<(r?.startOrder??0),notificationRead:compared[0]??null,
   firstLaterB:(row.lateReads??[]).map(x=>x.receiver).find(x=>x.actual==='B')?.startOrder??null};
 }
 return {...base,shape:errors.length?'UNKNOWN':'VALID',errors,root:'UNKNOWN',applicationDelivery:!mode?.observeEvents?'NOT_INSTRUMENTED':errors.length?'UNKNOWN':!events.length?'NONE_OBSERVED':mode.id==='blocked-app'?'CAPTURE_ONLY_APP_BLOCKED':'APPLICATION_CALLBACK_OBSERVED',eventReads:compared,singleTransition:single};
}
