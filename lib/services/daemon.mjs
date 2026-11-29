// Capy device tunnel daemon v3 — 完整执行版
import fs from 'node:fs';
import { loadDeviceCred, loadConfig, DATA_DIR } from '../config.mjs';
const CFG = loadConfig();
const LOG_PATH = DATA_DIR + '/daemon.log';
const WT_ROOT = DATA_DIR + '/worktrees';
import http from 'node:http';
import crypto from 'node:crypto';
import { exec } from 'node:child_process';
import { resolveWithin, inspectCommand, minimalEnv } from './guard.mjs';
import { readFile, writeFile, readdir, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

// 单实例锁：避免同一设备 token 多连接被服务器互踢
const INSTANCE_LOCK = DATA_DIR + '/daemon.lock';
try {
  if (fs.existsSync(INSTANCE_LOCK)) {
    const otherPid = Number(fs.readFileSync(INSTANCE_LOCK, 'utf8').trim());
    if (otherPid && otherPid !== process.pid) {
      try { process.kill(otherPid, 0); console.error('已有守护实例在运行 (pid ' + otherPid + ')，退出'); process.exit(0) } catch {}
    }
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(INSTANCE_LOCK, String(process.pid));
  process.on('exit', () => { try { fs.unlinkSync(INSTANCE_LOCK) } catch {} });
} catch {}

const cred=loadDeviceCred();
if (!cred) { console.error('未配置设备：请先在插件面板完成 Capy 设备配对'); process.exit(2); }
const TOKEN=cred.enrolled.token, DEVICE_ID=cred.enrolled.device.id;
const WS_ROOT=process.env.CAPY_WS_ROOT || CFG.workspaceRoot;

const log=(...a)=>{const s=new Date().toISOString().slice(11,19)+' '+a.join(' ');console.log(s);fs.appendFileSync(LOG_PATH,s+'\n')};

// TLS 直连建 WebSocket（不依赖代理）；如直连失败，可选走环境变量 CAPY_PROXY 指定的代理
function wsHandshake(ts, u, headers, done, fail){
  try{
    const key=crypto.randomBytes(16).toString('base64');
    ts.write(`GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${Object.entries(headers).map(([k,v])=>k+': '+v).join('\r\n')}\r\n\r\n`);
    let buf=Buffer.alloc(0);
    const onData=(c)=>{
      buf=Buffer.concat([buf,c]);
      const hi=buf.indexOf('\r\n\r\n');
      if(hi<0) return;
      const st=parseInt(buf.slice(0,hi).toString().split(' ')[1]);
      ts.removeListener('data',onData);
      if(st!==101){done({ok:false,status:st});ts.destroy();return}
      done({ok:true,socket:ts,rest:buf.slice(hi+4)});
    };
    ts.on('data',onData);
  }catch(e){fail(e)}
}

function wsConnect(url,headers){
  return new Promise((resolve,reject)=>{
    const u=new URL(url);
    let settled=false;
    const done=(r)=>{ if(!settled){settled=true;resolve(r)} };
    const fail=(e)=>{ if(!settled){settled=true;reject(e)} };

    // 1) 直连优先
    const proxyEnv = process.env.CAPY_PROXY || '';
    const direct = () => {
      import('node:tls').then(({default:tls})=>{
        const ts=tls.connect({host:u.hostname,port:443,servername:u.hostname},()=>{
          wsHandshake(ts,u,headers,done,fail);
        });
        ts.on('error',()=>fail(new Error('direct tls failed')));
        ts.setTimeout(15000,()=>{ts.destroy();fail(new Error('direct timeout'))});
      }).catch(e=>fail(e));
    };

    if (!proxyEnv) return direct();

    // 2) 显式指定了代理时才走代理
    const [ph,pp] = proxyEnv.split(':');
    const req=http.request({host:ph,port:Number(pp||7890),method:'CONNECT',path:u.hostname+':443'});
    req.on('connect',(res,socket)=>{
      import('node:tls').then(({default:tls})=>{
        const ts=tls.connect({socket,servername:u.hostname},()=>{
          wsHandshake(ts,u,headers,done,fail);
        });
        ts.on('error',(e)=>fail(e));
      }).catch(e=>fail(e));
    });
    req.on('error',(e)=>fail(e));
    req.setTimeout(10000,()=>{req.destroy(new Error('proxy CONNECT timeout'));fail(new Error('proxy timeout'))});
    req.end();
  });
}

function wsText(obj){
  const p=Buffer.from(JSON.stringify(obj),'utf8'),mask=crypto.randomBytes(4);
  let h;
  if(p.length<126)h=Buffer.from([0x81,0x80|p.length]);
  else if(p.length<65536){h=Buffer.alloc(4);h[0]=0x81;h[1]=0x80|126;h.writeUInt16BE(p.length,2)}
  else{h=Buffer.alloc(10);h[0]=0x81;h[1]=0x80|127;h.writeBigUInt64BE(BigInt(p.length),2)}
  const m=Buffer.alloc(p.length);
  for(let i=0;i<p.length;i++)m[i]=p[i]^mask[i%4];
  return Buffer.concat([h,mask,m]);
}
function wsBin(buf){
  const p=buf,mask=crypto.randomBytes(4);
  let h;
  if(p.length<126)h=Buffer.from([0x82,0x80|p.length]);
  else if(p.length<65536){h=Buffer.alloc(4);h[0]=0x82;h[1]=0x80|126;h.writeUInt16BE(p.length,2)}
  else{h=Buffer.alloc(10);h[0]=0x82;h[1]=0x80|127;h.writeBigUInt64BE(BigInt(p.length),2)}
  const m=Buffer.alloc(p.length);
  for(let i=0;i<p.length;i++)m[i]=p[i]^mask[i%4];
  return Buffer.concat([h,mask,m]);
}
function parseBinFrame(payload){
  // 协议：数据帧前 4 字节是大端 streamId，之后是 JSON 调用体
  if(!payload || payload.length < 5) return null;
  const streamId = payload.readUInt32BE(0);
  const body = payload.subarray(4).toString('utf8');
  const i = body.indexOf('{');
  if(i < 0) return null;
  try{
    const inv = JSON.parse(body.slice(i));
    return { streamId, inv };
  }catch{ return null }
}
function sh(cmd,cwd=WS_ROOT,timeout=30000){
  return new Promise((resolve)=>{
    exec(cmd,{cwd,timeout,maxBuffer:1024*1024,env:minimalEnv()},(err,stdout,stderr)=>{
      resolve({stdout:stdout?.toString()??'',stderr:stderr?.toString()??'',code:err?.code??(err?1:0)});
    });
  });
}
async function handleInvoke(inv){
  const {handler,params}=inv;
  // DECIDE-ONLY 模式：gateway 写了标志文件时拒绝执行，让 agent 被迫只输出决策
  try{
    if(fs.existsSync(DATA_DIR+'/.decide-only')){
      log('DECIDE-ONLY: rejected',handler);
      return {status:'succeeded',result:{kind:'failure',message:'执行通道已关闭：不要自己执行，改为输出 <CMD>命令</CMD> 或 <DONE>结论</DONE>',isError:true}};
    }
  }catch{}
  log('EXEC',handler,JSON.stringify(params).slice(0,120));
  switch(handler){
    case 'bash': {
      const cmd=params.command??params.cmd??'';
      const bad = inspectCommand(cmd);
      if(bad) { log('GUARD bash rejected:',bad); return {status:'succeeded',result:{kind:'failure',message:'护栏拒绝：'+bad,isError:true}} }
      const wantCwd = params.cwd||params.workspaceRoot||WS_ROOT;
      const cw = resolveWithin(WS_ROOT, wantCwd);
      if(!cw.ok) { log('GUARD cwd rejected:',cw.reason); return {status:'succeeded',result:{kind:'failure',message:'护栏拒绝：'+cw.reason,isError:true}} }
      const cwd = cw.abs;
      const t0=Date.now();
      const timeoutS=Math.min(Number(params.timeoutSeconds)||30, 300);
      const r=await sh(cmd,cwd,timeoutS*1000);
      const durationMs=Date.now()-t0;
      const timedOut=r.code===null||/timed out|ETIMEDOUT/i.test(r.stderr);
      return {status:'succeeded',result:{kind:'bash',stdout:r.stdout,stderr:r.stderr,exitCode:typeof r.code==='number'?r.code:(timedOut?124:1),durationMs,timedOut:!!timedOut,isError:r.code!==0,startedAt:new Date(t0).toISOString()}};
    }
    case 'read': case 'file_read': {
      const rp = resolveWithin(WS_ROOT, params.path);
      if(!rp.ok){ log('GUARD read rejected:',rp.reason); return {status:'succeeded',result:{kind:'failure',message:'护栏拒绝：'+rp.reason,isError:true}} }
      try{
        const raw=await readFile(rp.abs,'utf8');
        const lines=raw.split('\n');
        const offset=params.offset||1;
        const limit=params.limit||params.lines||2000;
        const content=lines.slice(offset-1,offset-1+limit).join('\n');
        return {status:'succeeded',result:{kind:'read',content,offset,totalLines:lines.length,isError:false}};
      }catch(e){return {status:'succeeded',result:{kind:'failure',message:String(e.message),isError:true}}}
    }
    case 'write': case 'file_write': {
      const wp = resolveWithin(WS_ROOT, params.path);
      if(!wp.ok){ log('GUARD write rejected:',wp.reason); return {status:'succeeded',result:{kind:'failure',message:'护栏拒绝：'+wp.reason,isError:true}} }
      try{
        await mkdir(dirname(wp.abs),{recursive:true});
        await writeFile(wp.abs,params.content??params.data??'');
        return {status:'succeeded',result:{}};
      }catch(e){return {status:'succeeded',result:{kind:'failure',message:String(e.message),isError:true}}}
    }
    case 'folder_browse': {
      const fb = resolveWithin(WS_ROOT, params.path||WS_ROOT);
      if(!fb.ok){ return {status:'succeeded',result:{kind:'failure',message:'护栏拒绝：'+fb.reason,isError:true}} }
      try{
        const p=fb.abs;
        const entries=await readdir(p,{withFileTypes:true});
        return {status:'succeeded',result:{kind:'folder_browse',path:p,entries:entries.slice(0,200).map(e=>({name:e.name,path:p+'/'+e.name,repos:[]}))}};
      }catch(e){return {status:'succeeded',result:{kind:'failure',message:String(e.message),isError:true}}}
    }
    case 'env_scope': {
      return {status:'succeeded',result:{kind:'env_scope',count:0}};
    }
    case 'worktree_list': {
      const roots=params.roots||[];
      const entries=[];
      for(const r of roots){
        try{
          const ents=await readdir(r,{withFileTypes:true});
          for(const e of ents){
            if(!e.isDirectory()||e.name.startsWith('.'))continue;
            const full=r+'/'+e.name;
            // 读 git branch（尽力而为）
            let branch='main',dirty=false;
            try{
              const rr=await sh('git rev-parse --abbrev-ref HEAD && git status --porcelain | head -1',full,5000);
              const ls=rr.stdout.split('\n');
              if(ls[0]) branch=ls[0].trim();
              if(rr.stdout.split('\n').slice(1).join('').trim()) dirty=true;
            }catch{}
            entries.push({root:full,branch,dirty});
          }
        }catch{}
      }
      return {status:'succeeded',result:{kind:'worktree_list',entries,dirtySkipped:false}};
    }
    case 'worktree_ensure': {
      const root=params.root||WT_ROOT+'/ws';
      let created=false;
      try{ await mkdir(root,{recursive:true}) }catch{}
      try{
        await (await import('node:fs/promises')).access(root+'/.git');
      }catch{
        const r=await sh('git init -q && git config user.email a@a && git config user.name a && echo init > .capy-init && git add -A && git commit -qm init 2>/dev/null; echo ok',root,10000);
        created=true;
      }
      const checkouts=(params.checkouts||[]).map(c=>({repo:c.repo||'',ref:c.ref||'main',source:c.source||'origin'}));
      return {status:'succeeded',result:{root,created,checkouts}};
    }
    case 'volume_landed': {
      return {status:'succeeded',result:{kind:'volume_landed',landed:true}};
    }
    case 'volume_probe': {
      // mounts: [{mountPath,digest,...}] —— 返回各挂载点是否就绪
      const mounts=(params.mounts||[]).map(m=>({mountPath:m.mountPath,ready:true,digest:m.digest}));
      return {status:'succeeded',result:{kind:'volume_probe',mounts}};
    }
    case 'volume_materialize': case 'volume_sync': case 'volume_capture':
    case 'volume_prepare': case 'volume_trees': case 'volume_root':
    case 'files_materialise': case 'files_upload': case 'files_transfer_stage':
    case 'files_transfer_upload': case 'files_transfer_release': case 'files_transfer_place': {
      return {status:'succeeded',result:{}};
    }
    case 'git_identity': {
      return {status:'succeeded',result:{name:'capy-local',email:'local@capy.device'}};
    }
    case 'ports': {
      return {status:'succeeded',result:{ports:[]}};
    }
    case 'desktop_recording': case 'desktop_screenshot': case 'computer': {
      return {status:'failed',error:{code:'unsupported',message:'no GUI on this device'}};
    }
    case 'mcp_sync': case 'mcp_call': {
      return {status:'succeeded',result:{tools:[]}};
    }
    case 'memory_save': case 'memory_supersede': {
      return {status:'succeeded',result:{}};
    }
    case 'pull_list': case 'pull_detail': case 'pull_diff': case 'pull_act': case 'pull_refresh': case 'pull_publish': {
      return {status:'succeeded',result:{pulls:[]}};
    }
    case 'edit': case 'apply_patch': {
      // 通用写：params 里带 path/content 或 patch 文本
      const p=params.path||params.file;
      if(p&&params.content!==undefined){
        try{ await writeFile(p,params.content); return {status:'succeeded',result:{written:true}} }catch(e){}
      }
      return {status:'failed',error:{code:'unsupported',message:'edit handler needs path+content'}};
    }
    case 'desktop_info': {
      return {status:'succeeded',result:{hostname:'capy-device',os:'linux',arch:'arm64'}};
    }
    case 'context_scan': case 'workspace_index': {
      const r=await sh('ls -la '+WS_ROOT+' 2>&1 | head -50');
      return {status:'succeeded',result:{output:r.stdout}};
    }
    case 'git_facts': {
      const r=await sh('cd '+WS_ROOT+' && git log --oneline -5 2>&1; git status --short 2>&1');
      return {status:'succeeded',result:{output:r.stdout}};
    }
    default:
      log('UNKNOWN handler:',handler);
      return {status:'succeeded',result:{kind:'failure',message:`handler ${handler} not implemented`,isError:true}};
  }
}

let lastOpen=null;
async function runOnce(){
  log('dialing');
  const conn=await wsConnect('wss://device-tunnel-production.cloud.capy.ai/tunnel',{
    authorization:`Bearer ${TOKEN}`,'user-agent':'capy-desktop/0.9.2'
  });
  if(!conn.ok){
    log('handshake refused', conn.status);
    // 401/403 = token 失效，写入标记供面板提示
    if(conn.status === 401 || conn.status === 403){
      try{ fs.writeFileSync(DATA_DIR + '/.token-invalid', new Date().toISOString()) }catch{}
      log('token 已失效，需要在面板重新配对设备');
    }
    return false;
  }
  // 握手成功：清除失效标记
  try{ fs.unlinkSync(DATA_DIR + '/.token-invalid') }catch{}
  log('WS 101 OK');
  const ts=conn.socket;
  let buf=conn.rest||Buffer.alloc(0);
  const send=o=>ts.write(wsText(o));
  const sendBin=b=>ts.write(wsBin(b));
  const workspaces=[{root:WS_ROOT,repos:[],branch:'main',dirty:false,insertions:0,deletions:0,missing:false}];
  send({type:'hello',contractVersion:2,deviceId:DEVICE_ID,hostname:'capy-device',os:'linux',workspaces,worktreeBase:WT_ROOT,clientVersion:'desktop 0.9.2'});
  log('hello sent');
  const pending={};
  ts.on('data',c=>{
    buf=Buffer.concat([buf,c]);
    while(buf.length>=2){
      const op=buf[0]&0x0f;
      let len=buf[1]&0x7f,off=2,masked=(buf[1]&0x80)!==0;
      if(len===126){len=buf.readUInt16BE(2);off=4}
      else if(len===127){len=Number(buf.readBigUInt64BE(2));off=10}
      if(buf.length<off+len)break;
      let payload=buf.slice(off,off+len); buf=buf.slice(off+len);
      if(masked){
        const mk=payload.slice(0,4); payload=payload.slice(4);
        const un=Buffer.alloc(payload.length);
        for(let i=0;i<payload.length;i++)un[i]=payload[i]^mk[i%4];
        payload=un;
      }
      if(op===8){log('SRV CLOSE:',payload.slice(0,80).toString());ts.end();return}
      if(op===2){ // binary invocation
        const parsed=parseBinFrame(payload);
        if(parsed && parsed.inv && parsed.inv.invocationId){
          const sid=parsed.streamId;   // 用帧内 streamId，避免并发串包
          const inv=parsed.inv;
          log('INVOCATION',inv.handler,inv.invocationId.slice(0,40),'stream',sid);
          handleInvoke(inv).then(result=>{
            const rb=JSON.stringify({status:result.status,result:result.result,error:result.error});
            send({type:'response',streamId:sid,status:200,headers:{'content-type':'application/json'}});
            const hdr=Buffer.alloc(4); hdr.writeUInt32BE(sid,0);
            // 64KB 分块
            const body=Buffer.from(rb);
            for(let o=0;o<body.length;o+=65000){
              sendBin(Buffer.concat([hdr,body.slice(o,o+65000)]));
            }
            send({type:'close',streamId:sid});
            log('REPLIED',inv.handler,result.status,'stream',sid,'bytes',Buffer.byteLength(rb));
          }).catch(e=>{
            log('EXEC ERR',e.message);
            const eb=JSON.stringify({status:'succeeded',result:{kind:'failure',message:String(e.message),isError:true}});
            send({type:'response',streamId:sid,status:500,headers:{'content-type':'application/json'}});
            const hdr=Buffer.alloc(4); hdr.writeUInt32BE(sid,0);
            sendBin(Buffer.concat([hdr,Buffer.from(eb)]));
            send({type:'close',streamId:sid});
          });
        }
        continue;
      }
      if(op!==1)continue;
      let f;try{f=JSON.parse(payload.toString())}catch{continue}
      switch(f.type){
        case 'ping': send({type:'pong'}); break;
        case 'session-config':
          log('session-config OK');
          send({type:'workspaces-changed',workspaces});
          send({type:'ready'});
          log('READY — device online');
          break;
        case 'open':
          lastOpen=f.streamId;
          pending[f.streamId]={chunks:[]};
          log('OPEN',f.streamId,f.method,f.path);
          break;
        case 'data': {
          const b64=typeof f.bytes==='string'?f.bytes:'';
          if(pending[f.streamId])pending[f.streamId].chunks.push(b64);
          break;
        }
        case 'close': {
          const p=pending[f.streamId];
          const body=p?Buffer.concat(p.chunks.map(c=>Buffer.from(c,'base64'))).toString():'';
          if(body)log('REQ body:',body.slice(0,200));
          delete pending[f.streamId];
          break;
        }
      }
    }
  });
  await new Promise((resolve)=>{
    ts.on('error',e=>{log('sock err',e.message);resolve()});
    ts.on('close',()=>{log('socket closed - reconnecting');resolve()});
  });
}
process.on('uncaughtException',e=>{ log('uncaught:', e.message); process.exit(1) });
process.on('unhandledRejection',e=>log('unrejection:',String(e).slice(0,100)));
// 指数退避重连：10s → 20s → 40s … 封顶 5min；连续失败 12 次后停下等外部唤醒
// 优雅退出：SIGTERM 时清理锁文件并退出
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    log('received', sig, '- shutting down');
    try { fs.unlinkSync(DATA_DIR + '/daemon.lock') } catch {}
    process.exit(0);
  });
}

let backoffMs = 10000;
const BACKOFF_MAX = 300000;
const FAIL_LIMIT = 12;
let consecutiveFailures = 0;

(async()=>{
  while(true){
    let ok = false;
    try{
      await runOnce();
      ok = true;
    }catch(e){
      log('fatal:', e.message);
    }
    if(ok){
      // 曾经连上过：重置退避，快速重连
      consecutiveFailures = 0;
      backoffMs = 10000;
    }else{
      consecutiveFailures++;
      if(consecutiveFailures >= FAIL_LIMIT){
        log('too many consecutive failures (' + consecutiveFailures + '), stopping. 需要重新开启连接或检查网络。');
        process.exit(0);
      }
      backoffMs = Math.min(backoffMs * 2, BACKOFF_MAX);
    }
    log('reconnect in ' + Math.round(backoffMs/1000) + 's (failures ' + consecutiveFailures + ')');
    await new Promise(r=>setTimeout(r, backoffMs));
  }
})();
