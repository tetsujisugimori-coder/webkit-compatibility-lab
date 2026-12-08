"use strict";
const el=document.querySelector("#status");
const dbName=id=>"memo-da-synthetic-"+id;
function open(id,o,emit) {
 return new Promise((resolve,reject)=>{
   if(o) emit("open-request");
   const r=indexedDB.open(dbName(id),1);
   r.onupgradeneeded=()=>{r.result.createObjectStore("files");r.result.createObjectStore("notes");};
   r.onsuccess=()=>{if(o)emit("open-success");resolve(r.result);};
   r.onerror=()=>{if(o)emit("open-error",r.error?.name);reject(r.error);};
   r.onblocked=()=>{if(o)emit("open-blocked");};
 });
}
function bytes(n) {return Uint8Array.from({length:n},(_,i)=>(i*17+3)&255);}
function value(c) {
 const b=bytes(c.size), name='synthetic.bin';
 let data;
 switch(c.kind) {
  case 'string': data='x'.repeat(c.size);break;
  case 'arraybuffer':data=b.buffer;break;
  case 'uint8array':data=b;break;
  case 'blob':data=new Blob([b],{type:c.mime});break;
  case 'file':data=new File([b],name,{type:c.mime,lastModified:0});break;
  default:throw Error("unknown format");
 }
 return {data,name,mime:c.mime,noteId:'note-1'};
}
async function run(id,c,observer,emit) {
 el.textContent='PENDING'; emit('state-pending');
 const db=await open(id,observer,emit);
 const v=value(c);
 try {
  const write=(seq,pairs)=>new Promise((resolve,reject)=>{
    const scopes=[...new Set(pairs.map(x=>x[0]))];
    const tx=db.transaction(scopes,'readwrite');
    const log=(stage,detail)=>emit(stage,detail,seq);
    if(observer)log('transaction-start',scopes);
    tx.oncomplete=()=>{if(observer)log('transaction-complete');resolve('complete');};
    tx.onabort=()=>{if(observer)log('transaction-abort',tx.error?.name);resolve('abort');};
    tx.onerror=event=>{if(observer)log('transaction-error',event.target.error?.name);};
    pairs.forEach(([store,key,rec],i)=>{
      const s=tx.objectStore(store);
      if(c.fault==='quota-sim' && i===pairs.length-1) {
        try {throw new DOMException('synthetic quota signal','QuotaExceededError');}
        catch(e){if(observer){log('fault-injected',e.name);log('abort-call');}tx.abort();}
        return;
      }
      const req=s.add(rec,key);
      if(observer) {
        log('request-added',key);
        req.addEventListener('success',()=>log('request-success',key));
        req.addEventListener('error',()=>log('request-error',[key,req.error?.name]));
      }
      if(i===pairs.length-1 && c.fault==='abort') {
        req.addEventListener('success',()=>{if(observer)log('abort-call');tx.abort();});
      }
    });
    if(observer)log('commit-policy',c.commit?'explicit':'implicit');
    if(c.commit && c.fault==='none') tx.commit();
  });
  const pairs=[];
  if(c.note)pairs.push(['notes','note-1',{id:'note-1',text:'Synthetic memo'}]);
  for(let i=0;i<c.count;i++)pairs.push(['files','file-'+i,v]);
  const outcomes=[];
  if(c.split && c.note) {
    outcomes.push(await write('note',pairs.splice(0,1)));
    outcomes.push(await write('files',pairs));
  } else outcomes.push(await write('combined',pairs));
  el.textContent=outcomes.every(x=>x==='complete')?'COMPLETE':'ABORTED';
  emit('state-terminal',el.textContent);
  return {outcomes,ui:el.textContent};
 } catch(e) {
  el.textContent='EXCEPTION'; emit('state-terminal',el.textContent);
  return {error:e.name,ui:el.textContent};
 } finally {if(observer)emit('close-call');db.close();}
}
async function readClean(id) {
 const db=await open(id,false,()=>{});
 const all=store=>new Promise((resolve,reject)=>{
   const tx=db.transaction(store,'readonly'), s=tx.objectStore(store), r=s.getAll(), k=s.getAllKeys();
   tx.oncomplete=()=>resolve(r.result.map((v,i)=>[k.result[i],v]));
   tx.onabort=()=>reject(tx.error);
 });
 try {
  const notes=await all('notes'), files=[];
  for (const [id,row] of await all('files')) {
   const v=row.data;
   const b=typeof v==='string'?new TextEncoder().encode(v):v instanceof Blob?new Uint8Array(await v.arrayBuffer()):v instanceof ArrayBuffer?new Uint8Array(v):v;
   const sha=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),x=>x.toString(16).padStart(2,'0')).join('');
   files.push({id,kind:v.constructor.name,actualName:v instanceof File?v.name:null,actualMime:v instanceof Blob?v.type:null,metaName:row.name,metaMime:row.mime,noteId:row.noteId,size:b.byteLength,sha});
  }
  return {notes,files};
 } finally { db.close(); }
}
window.runProbe=run; window.readProbe=readClean;
