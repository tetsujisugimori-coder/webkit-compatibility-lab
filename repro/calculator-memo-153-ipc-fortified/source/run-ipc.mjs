import {createServer} from 'node:http';
import {mkdir,writeFile,readFile,readdir,readlink,realpath,access} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {dirname,basename,join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {setTimeout as sleep} from 'node:timers/promises';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {immediateObservation,observeReflection,validateReflection} from './storage-visibility-observation.mjs';
import {CASES,MODES,REPEATS,expectations,verdict} from './causal-contract.mjs';
const require=createRequire(import.meta.url),{webkit}=require('playwright');
const root=resolve(process.argv[2]||'');
if(!process.argv[2]||!process.argv[3])throw Error('new evidence directory and observer path required');
const observer=await realpath(process.argv[3]);
await mkdir(root);
const save=(path,d)=>writeFile(path,JSON.stringify(d,null,2)+'\n',{flag:'wx'});
const clock=()=>({epochMs:Date.now(),monoMs:performance.now()});
const server=createServer((req,res)=>{
  const u=new URL(req.url,'http://127.0.0.1');
  if(req.method!=='GET'||u.pathname!=='/'||!['writer','receiver'].includes(u.searchParams.get('role'))){res.writeHead(404).end();return}
  res.setHeader('Cache-Control','no-store');res.end('<!doctype html><meta charset=utf-8><title>synthetic IPC diagnostic</title>');
});
await new Promise((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',r)});
const origin='http://127.0.0.1:'+server.address().port;
async function procStat(pid){
  const raw=await readFile('/proc/'+pid+'/stat','utf8'),a=raw.slice(raw.lastIndexOf(') ')+2).split(' ');
  return {pid:Number(pid),state:a[0],ppid:Number(a[1]),start:a[19]};
}
async function descendants(cache){
  const table=new Map();
  for(const x of await readdir('/proc'))if(/^\d+$/.test(x))try{const s=await procStat(x);table.set(s.pid,s)}catch{}
  function belongs(pid){const seen=new Set();while(pid>1&&!seen.has(pid)){if(pid===process.pid)return true;seen.add(pid);pid=table.get(pid)?.ppid||0;}return false}
  const found=[];
  for(const s of table.values())if(s.pid!==process.pid&&belongs(s.pid))try{
    const exe=await readlink('/proc/'+s.pid+'/exe'),threads=await readdir('/proc/'+s.pid+'/task');
    if(exe.startsWith(cache+'/'))found.push({...s,exe,threads:threads.map(Number)});
  }catch{}
  return found;
}
async function taskStates(pid){
  const tasks=await readdir('/proc/'+pid+'/task');
  return Promise.all(tasks.map(async t=>(await procStat(t)).state));
}
async function bounded(p,ms,label){
  let timer;try{return await Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' deadline')),ms)})]);}
  finally{clearTimeout(timer)}
}
async function awaitJson(path,ms){
  const end=performance.now()+ms;
  while(performance.now()<end){try{return JSON.parse(await readFile(path,'utf8'))}catch{await sleep(5)}}
  throw Error('missing guard readiness');
}
const cache=dirname(await realpath(webkit.executablePath()));
if(!cache.includes('webkit-2215'))throw Error('unexpected fixed WebKit cache: '+cache);
const rows=[];
async function run(name,mode,iteration){
  const caseInfo=expectations(name),{initial,target,oracleCase}=caseInfo;
  const key='ipc153-'+randomUUID(),dir=join(root,name+'-'+mode+'-'+iteration);
  await mkdir(dir);
  const row={name,mode,iteration,key,cache,clockDomain:'host monotonic; page-local sequence; epoch correlation only',HOLD:true,executionAllowed:false,pageErrors:[],start:clock()};
  let browser,ctx,guard,guardDone,writer,receiver;
  const guardDir=join(dir,'guard');
  try{
    const observerLog=join(dir,'native-observer.txt');
    await writeFile(observerLog,'',{flag:'wx',mode:0o600});
    const env={...process.env,LD_PRELOAD:observer,IPC153_KEY:key,IPC153_LOG_PATH:observerLog};
    browser=await webkit.launch({headless:true,timeout:15000,env});
    row.version=browser.version(); if(row.version!=='26.0')throw Error('unexpected engine version');
    ctx=await browser.newContext();ctx.setDefaultTimeout(5000);
    await ctx.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
    receiver=await ctx.newPage();writer=await ctx.newPage();
    for(const [role,p] of [['receiver',receiver],['writer',writer]])p.on('pageerror',e=>row.pageErrors.push({role,message:e.message}));
    await Promise.all([receiver.goto(origin+'/?role=receiver'),writer.goto(origin+'/?role=writer')]);
    await receiver.evaluate(k=>{
      window.obs={seq:0,events:[]};
      addEventListener('storage',e=>{if(e.key===k)window.obs.events.push({seq:++window.obs.seq,ms:performance.now(),old:e.oldValue,value:e.newValue,trusted:e.isTrusted});});
    },key);
    await receiver.evaluate(({key,initial})=>{
      localStorage.setItem(key,initial);window.held=false;
      window.lock=navigator.locks.request('isolated-'+key,async()=>{window.held=true;await new Promise(r=>window.unlock=r)});
    },{key,initial});
    await receiver.waitForFunction(()=>window.held===true,undefined,{timeout:5000});
    await writer.waitForFunction(({key,initial})=>localStorage.getItem(key)===initial,{key,initial},{timeout:5000});
    row.preWarm={receiver:await receiver.evaluate(k=>localStorage.getItem(k),key),writer:await writer.evaluate(k=>localStorage.getItem(k),key)};
    // Only precondition uses waiting; no waiting or callback gate between writer and immediate reader.
    if(row.preWarm.writer!==initial||row.preWarm.receiver!==initial)throw Error('precondition mismatch');
    row.processesBefore=await descendants(cache);
    const nets=row.processesBefore.filter(p=>['WebKitNetworkProcess','WPENetworkProcess'].includes(basename(p.exe)));
    if(nets.length!==1)throw Error('single exact descendant network process not confirmed: '+nets.length);
    row.network=nets[0];
    if(mode==='network-stop'){
      await mkdir(guardDir);
      guard=spawn('python3',[new URL('./process_guard.py',import.meta.url).pathname,String(row.network.pid),String(process.pid),row.network.start,cache,guardDir],{stdio:['ignore','ignore','pipe']});
      let stderr='';
      guard.stderr.on('data',b=>stderr+=b.toString());
      guardDone=once(guard,'exit').then(([code,signal])=>({code,signal,stderr}));
      row.guardReady=await awaitJson(join(guardDir,'ready.json'),1800);
      row.stopObserved=clock();
    }
    row.writerStart=clock();
    row.writer=await bounded(writer.evaluate(({key,target})=>{
      const before=localStorage.getItem(key),start=performance.now();
      localStorage.setItem(key,target);
      const returned=performance.now(),after=localStorage.getItem(key);
      return {requested:target,before,after,start,returned,afterMs:performance.now()};
    },{key,target}),1800,'write');
    row.writerReturn=clock();
    row.receiverDispatch=clock();
    row.receiver=await bounded(receiver.evaluate(k=>{
      const order=++window.obs.seq,start=performance.now(),actual=localStorage.getItem(k);
      return {order,start,actual,returned:performance.now(),returnOrder:++window.obs.seq};
    },key),1800,'immediate read');
    row.receiverReturn=clock();
    row.immediate=immediateObservation(oracleCase,row.receiver.actual,row.receiverReturn.monoMs-row.writerReturn.monoMs);
    await save(join(dir,'immediate.json'),{key,mode,name,writer:row.writer,receiver:row.receiver,immediate:row.immediate,writerStart:row.writerStart,writerReturn:row.writerReturn,receiverDispatch:row.receiverDispatch,receiverReturn:row.receiverReturn,HOLD:true,executionAllowed:false});
    if(mode==='network-stop'){
      row.frozenThreads=await taskStates(row.network.pid);
      row.releaseRequested=clock();
      await writeFile(join(guardDir,'release'),'release\n',{flag:'wx'});
      row.guardExit=await bounded(guardDone,2500,'guard exit');
      row.guard=JSON.parse(await readFile(join(guardDir,'guard-final.json'),'utf8'));
      if(row.guardExit.code!==0)throw Error('guard unsuccessful');
    }
    row.lateStart=clock();
    row.late=await observeReflection(row.immediate,async()=>{
      const [r,w]=await Promise.all([receiver.evaluate(k=>localStorage.getItem(k),key),writer.evaluate(k=>localStorage.getItem(k),key)]);
      return {receiver:r,writer:w};
    });
    if(validateReflection(row.late,oracleCase,false).length)throw Error('oracle integrity');
    row.events=await receiver.evaluate(()=>window.obs);
    row.processesAfter=await descendants(cache);
    await receiver.evaluate(async()=>{window.unlock();await window.lock});
    if(row.pageErrors.length)throw Error('page error');
  }catch(e){row.error=String(e.message||e)}
  finally{
    if(guard&&!row.guard){
      try{if(!(await access(join(guardDir,'release')).then(()=>true,()=>false)))await writeFile(join(guardDir,'release'),'cleanup\n',{flag:'wx'});}catch{}
      try{row.guardExit=await bounded(guardDone,6000,'cleanup guard');row.guard=JSON.parse(await readFile(join(guardDir,'guard-final.json'),'utf8'));}catch(e){row.cleanupError=String(e.message||e)}
    }
    try{await bounded(ctx?.close()??Promise.resolve(),4000,'context close')}catch(e){row.cleanupError=String(e.message||e)}
    try{await bounded(browser?.close()??Promise.resolve(),4000,'browser close')}catch(e){row.cleanupError=String(e.message||e)}
    if(row.cleanupError)row.error??=row.cleanupError;
    row.end=clock();row.verdict=verdict(row);
    await save(join(dir,'row.json'),row);rows.push(row);
  }
}
try{
  matrix: for(let i=0;i<REPEATS;i++)for(const name of CASES)for(const mode of (i%2?MODES.slice().reverse():MODES)){
    await run(name,mode,i);
    if(rows.at(-1).verdict==='UNKNOWN')break matrix;
  }
}finally{
  await new Promise(r=>server.close(r));
  await save(join(root,'summary.json'),{planned:12,actual:rows.length,node:process.version,playwright:require('playwright/package.json').version,cache,process:process.pid,rows,HOLD:true,executionAllowed:false,formalAcceptance:'NOT_EVALUATED',pastIndividualRoot:'UNKNOWN'});
}
console.log(JSON.stringify({rows:rows.map(r=>({name:r.name,mode:r.mode,iteration:r.iteration,verdict:r.verdict,error:r.error,raw:r.immediate?.status}))}));
process.exitCode=rows.length===12&&rows.every(r=>['NORMAL_MATCH','CONTROLLED_STALE_THEN_MATCH'].includes(r.verdict))?0:1;
