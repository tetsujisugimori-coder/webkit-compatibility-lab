// Separate synthetic loopback experiment; never runs Calculator Memo or changes its oracle.
// Every condition uses a fresh browser context. No production storage, network or CI.
import { createServer } from 'node:http';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { release, arch } from 'node:os';
import { immediateObservation, observeReflection, PROBE_CASES } from './storage-visibility-observation.mjs';
import { MODES, REPEATS, classifyPhase2 } from './notification-contract.mjs';
const require=createRequire(import.meta.url);
const {chromium,webkit}=require('playwright');
const version=require('playwright/package.json').version;
const root=process.argv[2];
if(!root)throw new Error('Specify a new evidence directory');
await mkdir(root,{recursive:false});
const save=(name,data)=>writeFile(join(root,name),JSON.stringify(data,null,2)+'\n',{flag:'wx'});
const protocolHash=createHash('sha256').update(await readFile(new URL('./run-notification.mjs',import.meta.url))).digest('hex');
const oracleHash=createHash('sha256').update(await readFile(new URL('./storage-visibility-observation.mjs',import.meta.url))).digest('hex');
const server=createServer((req,res)=>{
  const url=new URL(req.url,'http://127.0.0.1');
  res.setHeader('Cache-Control','no-store');
  if(req.method!=='GET'||url.pathname!=='/'||!['writer','receiver'].includes(url.searchParams.get('role'))){res.writeHead(404).end();return;}
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.end('<!doctype html><meta charset=utf-8><title>Isolated WebKit visibility diagnosis</title>');
});
await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
const origin='http://127.0.0.1:'+server.address().port;
const now=()=>performance.now();
const rows=[], engines=[];
async function probe(browser,engine,name,mode,iteration) {
  const contextId=randomUUID(),key='synthetic-notification-'+contextId;
  const row={engine,version:browser.version(),name,mode:mode.id,iteration,contextId,key,clockPolicy:'host-and-per-page-distinct',pageErrors:[],writerReceipts:mode.writerRead?[]:null,notifications:null,precursor:null,precursorHost:null,precursorRead:null,lateReads:[],HOLD:true,executionAllowed:false};
  const file=engine+'-'+name+'-'+mode.id+'-'+iteration;
  let ctx;
  try{
    ctx=await browser.newContext();
    ctx.setDefaultTimeout(5000);ctx.setDefaultNavigationTimeout(5000);
    await ctx.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
    const receiver=await ctx.newPage(),writer=await ctx.newPage();
    for(const [role,p] of [['receiver',receiver],['writer',writer]]){
      p.on('pageerror',e=>row.pageErrors.push({role,error:String(e.message)}));
    }
    await Promise.all([receiver.goto(origin+'/?role=receiver'),writer.goto(origin+'/?role=writer')]);
    if(mode.observeEvents)for(const [role,p] of [['receiver',receiver],['writer',writer]]){
      await p.evaluate(({key,clockDomain,mode,role})=>{
        window.diag={clockDomain,installedMs:performance.now(),events:[],applicationEvents:[]};
        window.diagSequence=0;
        window.addEventListener('storage',event=>{
          if(event.key!==key)return;
          // Observe only event payload. No getItem/setItem or waiting in event handler.
          window.diag.events.push({sequence:window.diag.events.length,order:++window.diagSequence,atMs:performance.now(),key:event.key,oldValue:event.oldValue,newValue:event.newValue,sourceRole:new URL(event.url).searchParams.get('role'),trusted:event.isTrusted});
          if(role==='receiver'&&mode==='blocked-app')event.stopImmediatePropagation();
        }, {capture:true});
        if(role==='receiver')window.addEventListener('storage',event=>{
          if(event.key!==key)return;
          const order=++window.diagSequence, atMs=performance.now();
          let read=null;
          if(mode==='event-read'||mode==='blocked-app'){
            const startOrder=++window.diagSequence, startMs=performance.now(), actual=localStorage.getItem(key), returnMs=performance.now(), returnOrder=++window.diagSequence;
            read={startOrder,startMs,actual,returnMs,returnOrder};
          }
          window.diag.applicationEvents.push({eventSequence:window.diag.events.length-1,order,atMs,read});
        });
      },{key,clockDomain:contextId+':'+role,mode:mode.id,role});
    }
    await receiver.evaluate(key=>{
      localStorage.setItem(key,'A');window.held=false;
      window.lock=navigator.locks.request('isolated-'+key,async()=>{window.held=true;await new Promise(r=>window.release=r);});
    },key);
    await receiver.waitForFunction(()=>window.held===true);
    let operationIndex=0;
    const timedRead=(p,role)=>p.evaluate(({key,clockDomain})=>{
      window.diagSequence??=0;
      const startOrder=++window.diagSequence,readStartMs=performance.now(),actual=localStorage.getItem(key),readReturnMs=performance.now(),returnOrder=++window.diagSequence;
      return {clockDomain,readStartMs,readReturnMs,actual,startOrder,returnOrder};
    },{key,clockDomain:contextId+':'+role});
    async function writeAndRead(values,caseName){
      const writerDispatchMs=now();
      let details;
      if(mode.writerRead){
        details=await writer.evaluate(({key,values,contextId,index})=>{
          const out=[];
          for(const [i,requested] of values.entries()){
            const before=localStorage.getItem(key),beforeMs=performance.now(),setStartMs=performance.now();
            localStorage.setItem(key,requested);
            const setReturnMs=performance.now(),after=localStorage.getItem(key),afterMs=performance.now();
            out.push({operationId:contextId+':'+(index+i),clockDomain:contextId+':writer',requested,before,beforeMs,setStartMs,setReturned:true,setReturnMs,after,afterMs});
          }
          return out;
        },{key,values,contextId,index:operationIndex});
      }else{
        await writer.evaluate(({key,values})=>{for(const raw of values)localStorage.setItem(key,raw);},{key,values});
      }
      const writerReturnMs=now();
      const receiverDispatchMs=now();
      const read=await timedRead(receiver,'receiver'),actual=read.actual;
      const receiverReturnMs=now();
      const obs=immediateObservation(caseName,actual,receiverReturnMs-writerReturnMs);
      if(details)row.writerReceipts.push(...details);
      operationIndex+=values.length;
      return {obs,read,host:{writerDispatchMs,writerReturnMs,receiverDispatchMs,receiverReturnMs}};
    }
    const first=await writeAndRead(['B'],PROBE_CASES[0]);
    // Preserve exact raw before any follow-up browser calls. The checkpoint itself has observer effect.
    if(name===PROBE_CASES[0]){row.immediate=first.obs;row.host=first.host;row.receiverRead=first.read;}
    else{row.precursor=first.obs;row.precursorHost=first.host;row.precursorRead=first.read;}
    await save(file+'-first-immediate.json',{contextId,mode:mode.id,name,raw:first.obs,host:first.host,receiverRead:first.read,writerReceipts:row.writerReceipts,HOLD:true,executionAllowed:false});
    if(name===PROBE_CASES[1]){
      await receiver.evaluate(async()=>{window.release();await window.lock;});
      await receiver.evaluate(k=>{localStorage.setItem(k,'A');window.legacyExpected='A';},key);
      const aba=await writeAndRead(['B','A'],name);
      row.immediate=aba.obs;row.host=aba.host;row.receiverRead=aba.read;
      await save(file+'-aba-immediate.json',{contextId,mode:mode.id,name,raw:aba.obs,host:aba.host,receiverRead:aba.read,writerReceipts:row.writerReceipts,HOLD:true,executionAllowed:false});
    }
    row.late=await observeReflection(row.immediate,async()=>{
      const [r,w]=await Promise.all([timedRead(receiver,'receiver'),timedRead(writer,'writer')]);
      row.lateReads.push({receiver:r,writer:w});
      return {receiver:r.actual,writer:w.actual};
    });
    // Snapshot notifications only after fixed later sampling; never gate raw status on notification arrival.
    if(mode.observeEvents){
      const [r,w]=await Promise.all([receiver,writer].map(p=>p.evaluate(()=>({...window.diag,snapshotMs:performance.now()}))));
      row.notifications={receiver:r,writer:w};
    }
    if(name===PROBE_CASES[0])await receiver.evaluate(async()=>{window.release();await window.lock;});
  }catch(e){row.error=String(e.message||e);}
  finally{
    try{await ctx?.close();}catch(e){row.error??='context close: '+String(e.message||e);}
    row.classification=classifyPhase2(row);await save(file+'.json',row);
  }
  return row;
}
try {
  for(const [engine,type] of Object.entries({chromium,webkit})){
    const info={engine,playwright:version,executablePresent:false,planned:PROBE_CASES.length*MODES.length*REPEATS,status:'NOT_TESTED',reason:null,version:null,actual:0};engines.push(info);
    let browser;
    try{
      const {access}=await import('node:fs/promises');
      try{await access(type.executablePath());info.executablePresent=true;}catch{}
      if(!info.executablePresent){info.reason='Playwright bundled browser executable absent';continue;}
      browser=await type.launch({headless:true,timeout:15000});info.version=browser.version();
      for(let i=0;i<REPEATS;i++)for(const name of PROBE_CASES){
        // Rotate instrumentation order to avoid all of one mode always running first.
        const order=MODES.slice(i).concat(MODES.slice(0,i));
        for(const mode of order){const row=await probe(browser,engine,name,mode,i);rows.push(row);info.actual++;}
      }
      info.status=rows.filter(x=>x.engine===engine).every(x=>x.classification.shape==='VALID')?'OBSERVED':'PARTIAL';
    }catch(e){info.reason=String(e.message||e);info.status=info.actual?'PARTIAL':'NOT_TESTED';}
    finally{await browser?.close();}
  }
}finally{
  await new Promise(resolve=>server.close(resolve));
  await save('summary.json',{protocol:'synthetic notification delivery intervention, not formal CI',platform:process.platform,architecture:arch(),kernel:release(),node:process.version,playwright:version,protocolHash,oracleHash,origin:'loopback only',HOLD:true,executionAllowed:false,productionChanged:false,planned:80,engines,rows,root:'UNKNOWN',formalAcceptance:'NOT_EVALUATED'});
}
const rawFailures=rows.length?rows.filter(r=>r.classification.raw==='FAIL').length:null;
const writerMismatches=rows.length?rows.filter(r=>r.classification.writer==='MISMATCH_SAME_TASK').length:null;
const notificationAnomalies=rows.length?rows.filter(r=>['NONE_OBSERVED_IN_WINDOW','DIFFERENT_FROM_NOMINAL_SEQUENCE','UNEXPECTED_SOURCE_OR_UNTRUSTED'].includes(r.classification.notification)).length:null;
const incomplete=rows.length!==80||engines.some(e=>e.status!=='OBSERVED')||rows.some(r=>r.classification.shape!=='VALID'||r.classification.raw==='UNKNOWN');
console.log(JSON.stringify({planned:80,engines,actual:rows.length,rawFailures,writerMismatches,notificationAnomalies,incomplete,root:'UNKNOWN',formalAcceptance:'NOT_EVALUATED'}));
process.exitCode=incomplete?2:rawFailures||writerMismatches?1:0;
