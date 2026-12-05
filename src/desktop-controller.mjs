import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ControlGate } from './leases.mjs';
import { NoVncProbeGateway } from './novnc-probe.mjs';
import { CdpConnection, validateCdpUrl } from './cdp.mjs';
import { DesktopRpcServer } from './desktop-rpc.mjs';
import { readFocus as readBrowserFocus } from './focus-state.mjs';
import { controlRefusal } from './window-manager.mjs';

const receiptFlags=['vncProcessesExited','xClientsAbsent','heldInputCleared','xSyncComplete'];
const recoveryMessage='Browser input outcome uncertain; operator recovery is required';
const recoveryCodes=new Set(['input_fence_admission','input_fence_rpc','input_fence_receipt','browser_observation','journal_persistence']);
const validateActor=(actor,id,role)=>{if(actor?.leaseId!==id||actor.role!==role||!Number.isSafeInteger(actor.epoch)||actor.epoch<1||typeof actor.displayGeneration!=='string'||!actor.displayGeneration||typeof actor.browserGeneration!=='string'||!actor.browserGeneration)throw new Error('Viewer authority identity is invalid');};
const inputFenced=receipt=>receipt?.vncProcessesExited===true&&receipt?.xClientsAbsent===true&&((receipt.readOnly===true&&receipt.inputResetRequired===false)||receiptFlags.every(key=>receipt[key]===true));
export const safeCompletion=row=>inputFenced(row.receipt)&&((row.mayBeWritable===false&&row.receipt.readOnly===true)||row.receipt.snapshotObserved===true);
const terminal=row=>row.state==='ended'||row.state==='recovery_required';
const bootOf=generation=>typeof generation==='string'&&generation?generation.split(':')[0]:undefined;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// A fence a restarted supervisor proved for a lease of its earlier boot. Generations and epochs restart with
// the boot, so only this receipt may differ from the lease in them, and only when it names the lease's own.
const supervisorRestarted=(row,receipt)=>receipt?.retirementReason==='supervisor_restarted'&&typeof row.displayGeneration==='string'&&receipt.previousGeneration===row.displayGeneration&&!!bootOf(receipt.displayGeneration)&&bootOf(receipt.displayGeneration)!==bootOf(row.displayGeneration);
// The pid and start time of a process of this user, or null when there is no such pid.
export async function readProcessInfo(pid){
  let stat,status;
  try{[stat,status]=await Promise.all([readFile('/proc/'+pid+'/stat','utf8'),readFile('/proc/'+pid+'/status','utf8')]);}
  catch(error){if(error.code==='ENOENT'||error.code==='ESRCH')return null;throw error;}
  return{startTicks:stat.slice(stat.lastIndexOf(')')+2).trim().split(/\s+/)[19],uid:Number(/^Uid:\s+(\d+)/m.exec(status)?.[1])};
}
const ownerParts=value=>{let parts;try{parts=JSON.parse(value);}catch{}if(!Array.isArray(parts)||parts.length!==2||parts.some(x=>typeof x!=='string'||!x||x.length>1000))throw new Error('Invalid owner session');return parts;};
const checkedKey=value=>{if(typeof value!=='string'||!value||value.length>4096)throw new Error('Invalid browser call key');return value;};
const targetIdentity=tab=>typeof (tab.id||tab.targetId)==='string'&&/^[A-Za-z0-9_-]{1,256}$/.test(tab.id||tab.targetId)?tab.id||tab.targetId:undefined;
const browserPage=tab=>tab?.type==='page'&&targetIdentity(tab)&&!String(tab.url||'').startsWith('chrome://omnibox-popup');
const observedContext=observation=>typeof observation.observedTargetId==='string'&&/^[A-Za-z0-9_-]{1,256}$/.test(observation.observedTargetId)?{observedTargetId:observation.observedTargetId,targetChanged:observation.targetChanged===true}:{targetChanged:false};

// Focus is a service-owned UI action. The caller reserves the automation gate
// through viewer startup so the initial watch stream shows this exact task.
export async function activateDesktopTarget(runtime,targetId){
  const origin=validateCdpUrl(runtime.cdpUrl).origin;
  const tabs=await runtime.tabs();
  if(!Array.isArray(tabs)||tabs.length>1000)throw new Error('Requested browser target is unavailable');
  const target=tabs.find(tab=>browserPage(tab)&&targetIdentity(tab)===targetId);
  if(!target)throw new Error('Requested browser target is unavailable');
  const endpoint=new URL(target.webSocketDebuggerUrl);
  if(endpoint.protocol!=='ws:'||endpoint.host!==new URL(origin).host||endpoint.username||endpoint.password)throw new Error('Requested browser target has an invalid local endpoint');
  const page=await new CdpConnection({commandTimeoutMs:3000}).connect(endpoint.href);
  try{
    const window=await page.send('Browser.getWindowForTarget',{targetId});
    if(!Number.isInteger(window?.windowId))throw new Error('Requested browser target window is unavailable');
    if(window.bounds?.windowState==='minimized')await page.send('Browser.setWindowBounds',{windowId:window.windowId,bounds:{windowState:'normal'}});
    await page.send('Page.bringToFront');
  }finally{page.close();}
  return{targetId};
}

// A person in control may Alt-drag or resize the browser window; the agent gets it back maximized. Only the window
// of the page the handback observed, which is the one the person left in front, so no other window is raised and
// the human-selected context stays. Best effort: only window bounds change, never a page.
export async function maximizeObservedWindow(runtime,targetId){
  if(typeof targetId!=='string'||!/^[A-Za-z0-9_-]{1,256}$/.test(targetId))return false;
  const origin=validateCdpUrl(runtime.cdpUrl).origin;
  const response=await fetch(origin + '/json/version',{redirect:'error',signal:AbortSignal.timeout(5000)});
  if(!response.ok)throw new Error('Browser unavailable');
  const endpoint=new URL((await response.json()).webSocketDebuggerUrl);
  if(endpoint.protocol!=='ws:'||endpoint.host!==new URL(origin).host||endpoint.username||endpoint.password)throw new Error('Invalid local CDP endpoint');
  const browser=await new CdpConnection({commandTimeoutMs:3000}).connect(endpoint.href);
  try{
    const window=await browser.send('Browser.getWindowForTarget',{targetId});
    if(!Number.isInteger(window?.windowId))return false;
    const state=window.bounds?.windowState;
    if(state==='maximized'||state==='fullscreen')return false;
    // Chrome draws its own minimize button; a minimized window comes back first, as when a link is created.
    // Chrome refuses to maximize a window it still reports minimized, and the restore finishes only when the window
    // manager has mapped it again, so wait for that (2 seconds at most) before asking for maximized.
    if(state==='minimized'){
      await browser.send('Browser.setWindowBounds',{windowId:window.windowId,bounds:{windowState:'normal'}});
      for(let n=0;n<20&&(await browser.send('Browser.getWindowForTarget',{targetId})).bounds?.windowState==='minimized';n++)await new Promise(resolve=>setTimeout(resolve,100));
    }
    await browser.send('Browser.setWindowBounds',{windowId:window.windowId,bounds:{windowState:'maximized'}});
    return true;
  }finally{browser.close();}
}

// This connection observes state only. The resumed agent still needs a normal
// browser snapshot and task-specific success check before issuing more input.
export async function observeDesktop(runtime, row) {
  const status=await runtime.status();
  if(status.ready!==true||!status.displayGeneration)throw new Error('Browser observation unavailable');
  const origin=validateCdpUrl(runtime.cdpUrl).origin;
  const versionResponse=await fetch(origin + '/json/version',{redirect:'error',signal:AbortSignal.timeout(5000)});
  if(!versionResponse.ok)throw new Error('Browser observation unavailable');
  const version=await versionResponse.json();
  const connect=async url=>{
    const endpoint=new URL(url);
    if(endpoint.protocol!=='ws:'||endpoint.host!==new URL(origin).host||endpoint.username||endpoint.password)throw new Error('Invalid local CDP endpoint');
    return new CdpConnection().connect(endpoint.href);
  };
  const browser=await connect(version.webSocketDebuggerUrl);
  try{await browser.send('Browser.getVersion');}finally{browser.close();}
  const tabs=await runtime.tabs();
  if(!Array.isArray(tabs)||tabs.length>1000)throw new Error('Browser observation unavailable');
  const pages=tabs.filter(browserPage);
  const original=pages.find(tab=>targetIdentity(tab)===row.targetId);
  const candidates=original?[original,...pages.filter(tab=>tab!==original)]:pages;
  for(const target of candidates){
    let page;
    try{
      page=await connect(target.webSocketDebuggerUrl);
      const tree=await page.send('Page.getFrameTree');
      if(!tree?.frameTree?.frame?.id)continue;
      const observedTargetId=targetIdentity(target);
      return{snapshotObserved:true,displayGeneration:status.displayGeneration,browserGeneration:status.browserGeneration||status.displayGeneration,observedTargetId,targetChanged:!!row.targetId&&observedTargetId!==row.targetId};
    }catch{}finally{page?.close();}
  }
  throw new Error('No browser page can be freshly observed');
}

export class DesktopController {
  gate=new ControlGate();
  ledger={version:1,calls:{},leases:{}};
  actors=new Map();
  heartbeatWork=new Map();
  createGeneration=0;
  writes=Promise.resolve();
  runtimeQueue=Promise.resolve();
  constructor({stateDir,profile,runtime,transport,port=19420,socketPath,noVncAssetsDir,supervisorHeartbeatMs=5000,supervisorWaitMs=45_000,processInfo=readProcessInfo,windowManager,transportRewarmMs=5000,transportMode='always',transportIdleMs=600_000,leaseRetentionMs=7*86_400_000,acknowledgedRetentionMs=3_600_000,observe=observeDesktop,activateTarget=activateDesktopTarget,maximize,readFocus=readBrowserFocus,gatewayFactory=options=>new NoVncProbeGateway(options),...gatewayOptions}={}) {
    if(!stateDir||!profile||!runtime||!transport)throw new Error('Desktop controller requires stateDir, profile, runtime and transport');
    if(!Number.isInteger(supervisorHeartbeatMs)||supervisorHeartbeatMs<1||supervisorHeartbeatMs>5000)throw new Error('Invalid supervisor heartbeat interval');
    if(!Number.isInteger(transportRewarmMs)||transportRewarmMs<0||transportRewarmMs>600_000)throw new Error('Invalid tunnel restart delay');
    if(!['on-demand','always'].includes(transportMode))throw new Error('Invalid tunnel mode');
    if(!Number.isInteger(transportIdleMs)||transportIdleMs<0||transportIdleMs>86_400_000)throw new Error('Invalid tunnel idle period');
    for(const value of [leaseRetentionMs,acknowledgedRetentionMs])if(!Number.isInteger(value)||value<0)throw new Error('Invalid lease retention');
    if(!Number.isInteger(supervisorWaitMs)||supervisorWaitMs<0||supervisorWaitMs>300_000)throw new Error('Invalid supervisor wait');
    Object.assign(this,{supervisorWaitMs,processInfo,windowManager,maximize,stateDir:resolve(stateDir),profile,runtime,transport,port,observe,activateTarget,readFocus,supervisorHeartbeatMs,transportRewarmMs,transportMode,transportIdleMs,leaseRetentionMs,acknowledgedRetentionMs});
    this.socketPath=socketPath||join(this.stateDir,'desktop.sock');
    // The outage ends every handoff first. Rewarming only afterwards finds the idle grace already running; a timer
    // set at once could fire after a lease ended but before its grace began, and leave the tunnel down.
    this.transport.on?.('failure',()=>{void this.transportFailed().finally(()=>this.scheduleTransportWarm());});
    this.supervisor={create:params=>this.createActor(params),read:async id=>({state:this.actors.has(id)?'running':'stopped'}),register:params=>this.registration(params.ownedId),promote:params=>this.promote(params),cancelPromotion:id=>this.cancelPromotion(id),demote:params=>this.demote(params),destroy:(id,options)=>this.retire(id,options),verifyExited:async id=>this.ledger.leases[id]?.state==='ended'&&safeCompletion(this.ledger.leases[id]),clipboardRead:id=>this.clipboard(id),clipboardWrite:(id,text)=>this.clipboard(id,text),focusRead:id=>this.focus(id)};
    // The viewer gateway is closed whenever no link is open or being created (see NoVncProbeGateway.gateOpen), in
    // every tunnel mode, so a tunnel that stays up between handoffs leads nowhere while idle.
    this.gateway=gatewayFactory({...gatewayOptions,supervisor:this.supervisor,noVncAssetsDir,prefix:'/browser/',completionDisposition:'retained',capabilities:{clipboard:'utf8'},maxProbes:1,promotionMs:120_000,onEnded:(session,status)=>this.ended(session,status),closedWhenIdle:true,openWhile:()=>!!this.creating});
    this.rpc=new DesktopRpcServer({socketPath:this.socketPath,handler:(method,params,context)=>this.request(method,params,context),onDisconnect:keys=>this.disconnected(keys),onLockLost:()=>{this.poison(true);this.ready=false;void this.gateway.close();}});
  }
  // A poison that the ledger explains (an uncertain call, a recovery_required lease) lifts once that state is
  // provably gone. One from a lost lock or a failed write is latched until the controller restarts.
  poison(latched=false){this.gate.poison();this.gate.poisonReason=recoveryMessage;if(latched)this.poisonLatched=true;}
  reconsiderPoison(){
    if(!this.gate.poisonReason||this.poisonLatched)return false;
    if(Object.keys(this.ledger.calls).length||Object.values(this.ledger.leases).some(row=>row.state==='recovery_required'))return false;
    this.gate.poisonReason=null;return true;
  }
  // A browser call carries the identity of the Gateway process that admitted it, recorded only after it was
  // checked against a live process of this user. That process exiting proves the call can no longer act, so
  // its admission, uncertain or not, is cleared. Calls with no verified identity are never cleared here.
  async callOwner(identity){
    if(!Number.isSafeInteger(identity?.pid)||identity.pid<1||typeof identity.startTicks!=='string'||!/^\d{1,20}$/.test(identity.startTicks))return{};
    const key=identity.pid+':'+identity.startTicks;
    if(!this.verifiedOwners?.has(key)){
      const info=await this.processInfo(identity.pid).catch(()=>undefined);
      if(!info||info.startTicks!==identity.startTicks||info.uid!==process.getuid())return{};
      if((this.verifiedOwners??=new Set()).size>=16)this.verifiedOwners.clear();
      this.verifiedOwners.add(key);
    }
    return{ownerPid:identity.pid,ownerStartTicks:identity.startTicks};
  }
  async resolveStaleCalls({persist=true}={}){
    const stale=[];
    for(const [key,call] of Object.entries(this.ledger.calls)){
      if(!Number.isSafeInteger(call?.ownerPid)||typeof call.ownerStartTicks!=='string')continue;
      let info;try{info=await this.processInfo(call.ownerPid);}catch{continue;}
      if(!info||info.startTicks!==call.ownerStartTicks)stale.push(key);
    }
    if(!stale.length)return 0;
    for(const key of stale){delete this.ledger.calls[key];this.gate.leave(key);}
    process.stderr.write('Browser Handoff controller: cleared '+stale.length+' browser call admission(s) whose Gateway process has exited\n');
    this.reconsiderPoison();
    if(persist)await this.persist();
    return stale.length;
  }
  // A restarting supervisor is unreachable for a few seconds (its unit restarts after 3 s; at boot it first waits
  // for the display), so the fence is retried for supervisorWaitMs before the lease counts as unproven.
  async settleViewer(leaseId,mayBeWritable,displayGeneration){
    const deadline=Date.now()+this.supervisorWaitMs;
    for(;;){
      try{return await this.runtimeOperation(()=>this.runtime.stopViewerAndSettle({leaseId,mayBeWritable,...(displayGeneration?{displayGeneration}:{})}));}
      catch(error){if(!['ENOENT','ECONNREFUSED'].includes(error?.code)||Date.now()>=deadline||this.closePromise)throw error;await sleep(500);}
    }
  }
  async supervisorBoot(){
    for(const deadline=Date.now()+this.supervisorWaitMs;;){
      const boot=bootOf((await this.runtime.status().catch(()=>undefined))?.displayGeneration);
      if(boot||Date.now()>=deadline||this.closePromise)return boot;
      await sleep(500);
    }
  }
  // transportMode 'always', the default, starts the tunnel with the controller and keeps it, so links neither wait
  // for a tunnel nor create one. Cloudflare limits how often quick tunnels can be created, and a cold one takes up to
  // a minute. The gateway stays closed while no link is open or being created, so the tunnel exposes nothing then.
  // 'on-demand' also stops the tunnel itself: a link starts it, and it stops transportIdleMs after the last handoff
  // ends, which keeps back-to-back links quick. After a drop it is started again only while it is wanted: always,
  // during a handoff, or in the idle grace. A failed start is not retried here: the next create starts it and
  // reports the error. A warm-up has no link, so the gateway is closed and the tunnel counts as ready once registered
  // and resolvable; a create opens the gateway and checks the tunnel over HTTPS before handing out a link.
  transportWanted(){return !!this.creating||Object.values(this.ledger.leases).some(row=>!terminal(row));}
  warmTransport(){
    if(!this.ready||this.closePromise||typeof this.transport.ensure!=='function')return;
    if(this.transportMode!=='always'&&!this.transportWanted()&&!this.transportIdleTimer)return;
    void this.transport.ensure(new URL(this.gateway.localUrl).port*1,{verify:'dns'}).catch(()=>{});
  }
  scheduleTransportIdle(){
    if(this.transportMode==='always'||this.closePromise||typeof this.transport.stop!=='function'||this.transportWanted())return;
    clearTimeout(this.transportIdleTimer);
    this.transportIdleTimer=setTimeout(()=>{
      this.transportIdleTimer=undefined;
      if(this.transportWanted()||this.closePromise)return;
      clearTimeout(this.transportWarmTimer);
      void this.transport.stop().catch(()=>{});
    },this.transportIdleMs);
    this.transportIdleTimer.unref?.();
  }
  scheduleTransportWarm(){
    clearTimeout(this.transportWarmTimer);
    this.transportWarmTimer=setTimeout(()=>this.warmTransport(),this.transportRewarmMs);
    this.transportWarmTimer.unref?.();
  }
  // The whole ledger is rewritten and fsynced on every change, and completions must fit one RPC frame, so ended
  // leases do not stay forever. A lease goes once it has ended with a proven fence and its viewer session is gone:
  // an hour after the plugin acknowledged its completion (however late that was), or a week after it ended if
  // nothing ever did. A
  // recovery_required lease is the durable record of a poisoned gate and is never pruned.
  pruneLeases(now=Date.now()){
    let pruned=0;
    for(const [id,row] of Object.entries(this.ledger.leases)){
      if(row?.state!=='ended'||!safeCompletion(row)||row.retirement)continue;
      const session=this.gateway.sessions.get(id);
      if(session&&session.mode!=='ended')continue;
      const age=now-(row.completedAt??row.createdAt??0);
      // A row acknowledged before acknowledgedAt existed counts from its completion.
      const sinceAcknowledged=row.acknowledged===true?now-(row.acknowledgedAt??row.completedAt??row.createdAt??0):-1;
      if(sinceAcknowledged>=this.acknowledgedRetentionMs||age>=this.leaseRetentionMs){delete this.ledger.leases[id];pruned++;}
    }
    return pruned;
  }
  runtimeOperation(operation){const next=this.runtimeQueue.then(operation);this.runtimeQueue=next.catch(()=>{});return next;}
  async persist(){
    if(!this.rpc?.lockHolder||this.rpc.lockHolder.lost){this.poison(true);throw new Error('Controller authority lock is unavailable; persistence denied');}
    const contents=JSON.stringify(this.ledger)+'\n';
    const next=this.writes.then(async()=>{
      const temporary=join(this.stateDir,'ledger.' + process.pid + '.' + randomBytes(8).toString('hex') + '.tmp');
      const file=await open(temporary,'wx',0o600);
      try{await file.writeFile(contents);await file.sync();}finally{await file.close();}
      await rename(temporary,join(this.stateDir,'ledger.json'));
      const directory=await open(this.stateDir,'r');try{await directory.sync();}finally{await directory.close();}
    });
    this.writes=next.catch(()=>{this.poison(true);});
    try{await next;}catch{this.poison(true);throw new Error('Could not persist browser authority; operator recovery is required');}
  }
  async start(){
    await mkdir(this.stateDir,{recursive:true,mode:0o700});
    await this.rpc.start(); // Claims singleton socket before touching durable authority.
    try{
      try{const saved=JSON.parse(await readFile(join(this.stateDir,'ledger.json'),'utf8'));if(saved.version!==1||!saved.calls||!saved.leases)throw new Error('Invalid authority ledger');this.ledger=saved;}catch(error){if(error.code!=='ENOENT')throw error;}
      this.gate.holder='startup_reconciliation';
      await this.resolveStaleCalls({persist:false});
      const uncertain=Object.keys(this.ledger.calls).length>0;
      for(const row of Object.values(this.ledger.leases))if(!terminal(row)){
        row.reason='controller_restart';
        await this.retire(row.id,{reconcile:true}).catch(()=>{});
      }
      // A recovery_required lease from an earlier supervisor boot is checked again: that supervisor and its
      // actors are gone, and the current one proves a fresh fence (and a writable lease a fresh observation)
      // before the lease may end. A read-only lease gets the same second chance on any boot. A writable lease
      // that failed on this boot is left to the offline reconcile helper.
      const healable=Object.values(this.ledger.leases).filter(row=>row.state==='recovery_required');
      const boot=healable.some(row=>row.mayBeWritable!==false)?await this.supervisorBoot():undefined;
      for(const row of healable)if(row.mayBeWritable===false||(boot&&bootOf(row.displayGeneration)&&bootOf(row.displayGeneration)!==boot)){
        await this.retire(row.id,{reconcile:true}).catch(()=>{});
      }
      this.gate.holder=null;
      this.pruneLeases();
      if(uncertain||Object.values(this.ledger.leases).some(row=>row.state==='recovery_required'))this.poison();
      await this.persist();
      await this.gateway.start({port:this.port});
      // A cloudflared that a killed controller left running still forwards an old public address here.
      void this.transport.reapOrphans?.().catch(()=>{});
      this.ready=true;
      if(this.transportMode==='always')this.warmTransport();
      this.supervisorHeartbeatTimer=setInterval(()=>{void this.heartbeatViewers();},this.supervisorHeartbeatMs);
      this.supervisorHeartbeatTimer.unref();
      return this;
    }catch(error){this.poison(true);await this.rpc.close();throw error;}
  }
  async ensure(params={},context={}){
    const callKey=params.callKey===undefined?undefined:checkedKey(params.callKey);
    const assertAdmission=()=>{
      if(this.gate.poisonReason)throw new Error(recoveryMessage);
      const call=callKey===undefined?undefined:this.ledger.calls[callKey];
      if(callKey!==undefined&&(!call||call.state!=='active'||call.connectionId!==(context.connectionId||'direct')||!this.gate.active.has(callKey)))throw new Error('Runtime ensure requires an active browser admission from this connection');
      if(this.gate.holder!==null&&!call)throw new Error('Browser is under human control; runtime ensure requires a prior browser admission');
    };
    assertAdmission();
    return this.runtimeOperation(async()=>{
      assertAdmission();
      await this.runtime.ensure();
      const deadline=Date.now()+60_000;
      let status;
      do{status=await this.runtime.status();if(status.ready===true&&status.browserReady===true)break;if(status.tainted||Date.now()>=deadline)throw new Error('Dedicated browser is not ready');await new Promise(resolve=>setTimeout(resolve,100));}while(true);
      return{ready:true,profile:this.profile,cdpUrl:this.runtime.cdpUrl,browserGeneration:status.browserGeneration||status.displayGeneration,displayGeneration:status.displayGeneration,recoveryRequired:false};
    });
  }
  health(){return{ready:this.ready===true&&!this.gate.poisonReason,profile:this.profile,cdpUrl:this.runtime.cdpUrl,recoveryRequired:!!this.gate.poisonReason,publicTransport:this.transportMode==='always'?'always-on':'on-demand'};}
  heartbeatCurrent(id,actor){
    const row=this.ledger.leases[id],session=this.gateway.sessions.get(id);
    return this.ready===true&&!this.gateway.closed&&this.actors.get(id)===actor&&
      row?.epoch===actor.epoch&&row.displayGeneration===actor.displayGeneration&&row.browserGeneration===actor.browserGeneration&&
      ((row.state==='watch'&&actor.role==='watch')||(row.state==='control'&&actor.role==='control'))&&
      !!session&&!session.endingReason&&!['ending','ended','cleanup_failed'].includes(session.mode);
  }
  async heartbeatViewers(){
    const work=[];
    for(const [id,actor] of this.actors){
      if(!this.heartbeatCurrent(id,actor))continue;
      const key=`${id}:${actor.epoch}`;
      if(this.heartbeatWork.has(key))continue;
      // Heartbeats carry no input and bypass the runtime operation queue: a
      // pending takeover must never prevent the independent watchdog refresh.
      const heartbeat=Promise.resolve().then(async()=>{
        if(!this.heartbeatCurrent(id,actor))return;
        try{
          const receipt=await this.runtime.heartbeatViewer({leaseId:id,epoch:actor.epoch});
          if(receipt?.ok!==true||receipt.leaseId!==id||receipt.epoch!==actor.epoch)throw new Error('Invalid viewer heartbeat receipt');
        }catch{
          if(this.heartbeatCurrent(id,actor))await this.gateway.end(this.gateway.sessions.get(id),'supervisor_unavailable');
        }
      });
      this.heartbeatWork.set(key,heartbeat);work.push(heartbeat);
      heartbeat.finally(()=>{if(this.heartbeatWork.get(key)===heartbeat)this.heartbeatWork.delete(key);}).catch(()=>{});
    }
    await Promise.allSettled(work);
  }
  async createActor({probeId,expiresAt}){
    if(!this.creating)throw new Error('Missing owner admission');
    const row={id:probeId,owner:this.creating.owner,profile:this.profile,permission:this.creating.permission,targetId:this.creating.targetId,expiresAt,mayBeWritable:false,state:'starting',createdAt:Date.now()};
    this.ledger.leases[probeId]=row;await this.persist();
    try{
      const actor=await this.runtimeOperation(()=>this.runtime.startViewer({leaseId:probeId,role:'watch',expiresAt}));
      validateActor(actor,probeId,'watch');
      this.actors.set(probeId,actor);row.epoch=actor.epoch;row.displayGeneration=actor.displayGeneration;row.browserGeneration=actor.browserGeneration||actor.displayGeneration;row.state='watch';await this.persist();
      return{ownedId:probeId};
    }catch(error){await this.retire(probeId).catch(()=>{});throw new Error('Dedicated viewer could not start');}
  }
  registration(id){const actor=this.actors.get(id);if(!actor)throw new Error('Viewer is unavailable');return{endpoint:{path:actor.socketPath},credentials:actor.role==='control'?{watch:randomBytes(32).toString('base64url'),control:actor.password}:{watch:actor.password,control:randomBytes(32).toString('base64url')}};}
  async cancelPromotion(id){const row=this.ledger.leases[id];if(!row||row.mayBeWritable===true)return;row.acquisitionCancelled=true;row.reason ||= this.gateway.sessions.get(id)?.reason;this.gate.release(id);await this.persist();}
  async promote({ownedId,probeId}){
    const row=this.ledger.leases[ownedId];
    if(!row||probeId!==ownedId||row.permission!=='control'||row.state!=='watch')throw new Error('Control is unavailable');
    row.state='acquiring';await this.persist();
    try{
      // acquire waits only for paired leaves; it never owns the runtime queue.
      if(row.acquisitionCancelled||row.state!=='acquiring')throw new Error('Control acquisition cancelled');
      await this.gate.acquire(ownedId);
      if(row.acquisitionCancelled||row.state!=='acquiring')throw new Error('Control acquisition cancelled');
      row.state='promoting';row.mayBeWritable=true;await this.persist();
      const actor=await this.runtimeOperation(()=>this.runtime.promoteViewer({leaseId:ownedId}));
      validateActor(actor,ownedId,'control');
      if(actor.epoch<=row.epoch||actor.displayGeneration!==row.displayGeneration||actor.browserGeneration!==row.browserGeneration)throw new Error('Viewer authority generation changed');
      this.actors.set(ownedId,actor);row.epoch=actor.epoch;row.state='control';row.displayGeneration=actor.displayGeneration;row.browserGeneration=actor.browserGeneration||actor.displayGeneration;await this.persist();
      return this.registration(ownedId);
    }catch(error){row.reason ||= this.gateway.sessions.get(ownedId)?.reason||'promotion_failed';await this.retire(ownedId).catch(()=>{});throw new Error(this.gate.poisonReason||'Control acquisition failed');}
  }
  async demote({ownedId,probeId,reason}){
    const row=this.ledger.leases[ownedId];
    if(!row||probeId!==ownedId||!['watch','control'].includes(row.state))throw new Error('Viewer is unavailable');
    await this.retire(ownedId,{resume:true});
    try{
      if(row.state!=='settled'||this.gateway.sessions.get(ownedId)?.mode!=='demoting')throw new Error('Viewer access ended');
      row.state='starting';await this.persist();
      const actor=await this.runtimeOperation(()=>this.runtime.startViewer({leaseId:ownedId,role:'watch',expiresAt:row.expiresAt}));
      validateActor(actor,ownedId,'watch');
      if(actor.epoch<=row.receipt.epoch||actor.displayGeneration!==row.displayGeneration||(actor.browserGeneration||actor.displayGeneration)!==row.browserGeneration)throw new Error('Viewer authority generation changed');
      this.actors.set(ownedId,actor);row.epoch=actor.epoch;row.state='watch';row.mayBeWritable=false;await this.persist();
      this.gate.release(ownedId);
      return this.registration(ownedId);
    }catch(error){row.reason ||= this.gateway.sessions.get(ownedId)?.reason||reason||'unexpected_disconnect';await this.retire(ownedId).catch(()=>{});throw new Error(this.gate.poisonReason||'Viewer could not return to watch');}
  }
  async retire(id,{reconcile=false,reason,resume=false}={}){
    const row=this.ledger.leases[id];if(!row)throw new Error('Unknown browser lease');
    if(row.state==='ended')return;
    if(reason)row.reason ||= reason;
    if(row.retirement)return row.retirement;
    const retirement=(async()=>{
      let recoveryCode='input_fence_admission';
      try{
        const readOnly=row.mayBeWritable===false;
        if(readOnly)this.gate.release(id); // Cancels only this lease's pending acquisition.
        if(!readOnly&&!reconcile&&this.gate.holder!==id){if(this.gate.poisonReason&&this.gate.holder===null)this.gate.holder=id;else await this.gate.acquire(id);}
        row.state='retiring';row.recoveryStage='input_fence';recoveryCode='journal_persistence';await this.persist();
        recoveryCode='input_fence_rpc';
        const receipt=await this.settleViewer(id,!readOnly,row.displayGeneration);
        recoveryCode='input_fence_receipt';
        const restarted=supervisorRestarted(row,receipt);
        if(!Number.isSafeInteger(receipt.epoch)||receipt.epoch<1||(!restarted&&Number.isSafeInteger(row.epoch)&&receipt.epoch<=row.epoch)||receipt.leaseId!==id||receipt.vncProcessesExited!==true||receipt.xClientsAbsent!==true||(readOnly?(receipt.readOnly!==true||receipt.inputResetRequired!==false):receiptFlags.some(key=>receipt[key]!==true))||!receipt.displayGeneration||(!restarted&&row.displayGeneration&&row.displayGeneration!==receipt.displayGeneration)||(!restarted&&row.browserGeneration&&receipt.browserGeneration&&row.browserGeneration!==receipt.browserGeneration))throw new Error('Input retirement was not proven');
        if(restarted&&[undefined,'controller_restart','supervisor_unavailable','retirement_failed'].includes(row.reason))row.reason='supervisor_restarted';
        row.receipt={leaseId:id,...Object.fromEntries(receiptFlags.map(key=>[key,receipt[key]===true])),readOnly,inputResetRequired:!readOnly,displayGeneration:receipt.displayGeneration,browserGeneration:receipt.browserGeneration,epoch:receipt.epoch,snapshotObserved:false};
        if(!readOnly){row.recoveryStage='browser_observation';recoveryCode='journal_persistence';await this.persist();
        recoveryCode='browser_observation';
        // After a restart the browser may still be starting too, and no person can be waiting on this lease.
        let observation;
        for(const deadline=Date.now()+(restarted?this.supervisorWaitMs:0);;){
          try{observation=await this.runtimeOperation(()=>this.observe(this.runtime,row));break;}
          catch(error){if(Date.now()>=deadline||this.closePromise)throw error;await sleep(500);}
        }
        if(observation?.snapshotObserved!==true||observation.displayGeneration!==receipt.displayGeneration||(receipt.browserGeneration&&observation.browserGeneration!==receipt.browserGeneration))throw new Error('Fresh browser observation was not proven');
        // Copy only nonsecret fence fields into the journal.
        row.receipt={leaseId:id,...Object.fromEntries(receiptFlags.map(key=>[key,true])),displayGeneration:receipt.displayGeneration,browserGeneration:observation.browserGeneration||receipt.displayGeneration,epoch:receipt.epoch,readOnly:false,inputResetRequired:true,snapshotObserved:true,...observedContext(observation)};}
        if(resume){row.state='settled';delete row.recoveryStage;delete row.recoveryCode;recoveryCode='journal_persistence';await this.persist();this.actors.delete(id);return;}
        row.state='ended';delete row.recoveryStage;delete row.recoveryCode;row.completedAt=Date.now();row.reason||='ended';
        recoveryCode='journal_persistence';await this.persist();this.actors.delete(id);
        // Control has ended and is fenced; give the agent its window back the way setup made it.
        if(!readOnly&&typeof this.maximize==='function'&&row.receipt?.observedTargetId)void this.runtimeOperation(()=>this.maximize(this.runtime,row.receipt.observedTargetId)).catch(()=>{});
        if(!reconcile)this.gate.release(id);
      }catch(error){row.state='recovery_required';row.recoveryCode=recoveryCode;row.reason||='retirement_failed';row.completedAt=Date.now();this.poison();await this.persist().catch(()=>{});throw new Error(recoveryMessage);}
    })();
    // A promise is process-local and must never enter the durable JSON journal.
    Object.defineProperty(row,'retirement',{value:retirement,writable:true,configurable:true,enumerable:false});
    try{return await retirement;}finally{delete row.retirement;this.scheduleTransportIdle();}
  }
  async ended(session,status){
    const row=this.ledger.leases[session.id];if(!row)return;row.reason=session.reason||row.reason||'ended';
    if(status?.mode==='cleanup_failed'){row.state='recovery_required';row.recoveryStage ||= 'gateway_cleanup';this.poison();}
    try{await this.persist();}catch(error){row.state='recovery_required';row.recoveryStage='completion_persistence';row.recoveryCode='journal_persistence';this.poison(true);await this.persist().catch(()=>{});throw error;}
    finally{this.scheduleTransportIdle();}
  }
  // Read-only, so it skips the runtime queue: a tap's focus check must not wait behind input retirement.
  async focus(id){const row=this.ledger.leases[id];if(!row||row.state!=='control'||this.gate.holder!==id||this.gate.poisonReason)throw new Error('Focus requires current human control');return this.readFocus(this.runtime);}
  async clipboard(id,text){const row=this.ledger.leases[id];if(!row||row.state!=='control'||this.gate.holder!==id||this.gate.poisonReason)throw new Error('Clipboard requires current human control');return this.runtimeOperation(async()=>{if(row.state!=='control')throw new Error('Clipboard authority ended');return text===undefined?this.runtime.clipboardRead({leaseId:id,epoch:row.epoch}):this.runtime.clipboardWrite(text,{leaseId:id,epoch:row.epoch});});}
  owned(owner,id){ownerParts(owner);const row=this.ledger.leases[id];if(!row)throw new Error('Unknown browser handoff; an ended one is kept for an hour after its completion is delivered');if(row.owner!==owner)throw new Error('Lease belongs to another owner session');return row;}
  status(row){
    const gatewaySession=this.gateway.sessions.get(row.id);
    const mode=row.state==='recovery_required'?'recovery_required':row.state==='ended'?'ended':gatewaySession?.mode||row.state;
    return{id:row.id,profile:this.profile,scope:'browser-profile',permission:row.permission,mode,epoch:row.epoch,expiresAt:row.expiresAt,...(row.targetId?{targetId:row.targetId}:{}),...(row.reason?{reason:row.reason}:{}),browserGeneration:row.browserGeneration,displayGeneration:row.displayGeneration,resumeAllowed:row.state==='ended'&&safeCompletion(row)&&!this.gate.poisonReason,recoveryRequired:row.state==='recovery_required'||!!this.gate.poisonReason,inputFenced:inputFenced(row.receipt),snapshotObserved:row.receipt?.snapshotObserved===true,...observedContext(row.receipt||{}),...(row.recoveryStage?{recoveryStage:row.recoveryStage}:{}),...(row.state==='recovery_required'&&recoveryCodes.has(row.recoveryCode)?{recoveryCode:row.recoveryCode}:{})};
  }
  async revokeAll(reason){
    if(reason!=='plugin_stop')throw new Error('Unsupported bulk revocation reason');
    if(this.revocationWork)return this.revocationWork;
    this.createGeneration++;
    const work=(async()=>{
      const rows=Object.values(this.ledger.leases).filter(row=>!terminal(row));
      await Promise.allSettled(rows.map(async row=>{
        row.reason ||= reason;const session=this.gateway.sessions.get(row.id);
        if(session)await this.gateway.end(session,reason);else await this.retire(row.id,{reason});
      }));
      await this.persist();
      const unsafe=Object.values(this.ledger.leases).some(row=>row.state!=='ended'||!safeCompletion(row));
      const recoveryRequired=unsafe||!!this.gate.poisonReason;
      return{revoked:rows.length,allRetired:!recoveryRequired,recoveryRequired};
    })();
    this.revocationWork=work;
    try{return await work;}finally{if(this.revocationWork===work)this.revocationWork=undefined;}
  }
  async transportFailed(){
    const work=[];for(const session of this.gateway.sessions.values())if(!['ended','cleanup_failed'].includes(session.mode)){const row=this.ledger.leases[session.id];if(row)row.reason||='tunnel_outage';work.push(this.gateway.end(session,'tunnel_outage'));}await Promise.allSettled(work);
  }
  async disconnected(keys){let changed=false;for(const key of keys)if(this.ledger.calls[key]){this.ledger.calls[key].state='uncertain';changed=true;}if(changed){this.poison();await this.persist();}}
  async request(method,params={},context={}){
    if(!this.ready&&!['health','automationLeave'].includes(method))throw new Error('Production controller is reconciling or stopping');
    if(params.profile!==undefined&&params.profile!==this.profile)throw new Error('Only the dedicated browser profile is managed');
    switch(method){
      // The plugin asks for health when it activates, as after a Gateway restart: calls the old Gateway left are cleared first.
      case 'health':if(this.ready&&Object.keys(this.ledger.calls).length)await this.resolveStaleCalls();return this.health();
      case 'ensure':return this.ensure(params,context);
      case 'tabs':{
        await this.ensure();const tabs=await this.runtimeOperation(()=>this.runtime.tabs());
        if(!Array.isArray(tabs)||tabs.length>1000)throw new Error('Browser tab list unavailable');
        return{profile:this.profile,tabs:tabs.filter(browserPage).map(tab=>({id:targetIdentity(tab),targetId:targetIdentity(tab),title:String(tab.title||'').slice(0,300),url:String(tab.url||'')}))};
      }
      case 'automationEnter':{
        const key=checkedKey(params.callKey),connectionId=context.connectionId||'direct',existing=this.ledger.calls[key];
        if(existing&&(existing.connectionId!==connectionId||existing.state!=='active'))throw new Error('Browser call already admitted on another connection or uncertain');
        const callOwner=existing?{}:await this.callOwner(params.gateway);
        if(this.ledger.calls[key]!==existing)throw new Error('Browser call already admitted on another connection or uncertain');
        this.gate.enter(key);this.ledger.calls[key]=existing?{...existing,count:existing.count+1}:{state:'active',count:1,connectionId,admittedAt:Date.now(),...callOwner};await this.persist();
        if(context.signal?.aborted){await this.disconnected([key]);throw new Error(recoveryMessage);}return{admitted:true};
      }
      case 'automationLeave':{
        const key=checkedKey(params.callKey);if(!this.ledger.calls[key])throw new Error('Browser call was not admitted');
        const call=this.ledger.calls[key];
        if(call.state==='uncertain')throw new Error(recoveryMessage);
        if(call.connectionId!==(context.connectionId||'direct'))throw new Error('Browser call belongs to another connection');
        if(call.count>1){call.count--;await this.persist();}else{delete this.ledger.calls[key];await this.persist();this.gate.leave(key);}return{released:true};
      }
      case 'create':{
        ownerParts(params.owner);if(this.revocationWork)throw new Error('Browser invitations are stopped during bulk retirement');if(this.creating||Object.values(this.ledger.leases).some(row=>!terminal(row)))throw new Error('A browser invitation is already active');
        if(!['watch','control'].includes(params.permission)||!Number.isInteger(params.ttlSeconds)||params.ttlSeconds<30||params.ttlSeconds>1800)throw new Error('Invalid invitation permission or lifetime');
        // Control on an openbox that still has its menus would reach a terminal. Read afresh: setup may just have fixed it.
        if(params.permission==='control'&&this.windowManager){const refusal=controlRefusal(await this.windowManager().catch(()=>'invalid'));if(refusal)throw new Error(refusal);}
        if(this.revocationWork)throw new Error('Browser invitations are stopped during bulk retirement');if(this.creating||Object.values(this.ledger.leases).some(row=>!terminal(row)))throw new Error('A browser invitation is already active');
        if(params.targetId!==undefined&&(typeof params.targetId!=='string'||!params.targetId||params.targetId.length>256))throw new Error('Invalid task target');
        // Another create may have started during that save: check again before claiming the slot.
        if(this.pruneLeases()){await this.persist();if(this.revocationWork)throw new Error('Browser invitations are stopped during bulk retirement');if(this.creating||Object.values(this.ledger.leases).some(row=>!terminal(row)))throw new Error('A browser invitation is already active');}
        this.creating=params;const generation=this.createGeneration;
        clearTimeout(this.transportIdleTimer);this.transportIdleTimer=undefined;
        const activationId=params.targetId?'activation:' + randomBytes(16).toString('hex'):undefined;
        let activationWaiting=false;
        const cancelActivation=()=>{if(activationWaiting)this.gate.release(activationId);};
        const current=()=>{
          const reason=context.signal?.aborted?'creation_cancelled':generation!==this.createGeneration||this.revocationWork?'plugin_stop':undefined;
          if(reason)throw Object.assign(new Error(reason==='creation_cancelled'?'Browser invitation creation cancelled':'Browser invitation cancelled by plugin stop'),{handoffReason:reason});
        };
        try{
          current();await this.ensure();current();
          const origin=await this.transport.ensure(new URL(this.gateway.localUrl).port*1);current();
          if(typeof this.gateway.setPublicBase==='function')this.gateway.setPublicBase(origin);else this.gateway.publicBaseUrl=origin;
          if(activationId){
            current();activationWaiting=true;context.signal?.addEventListener('abort',cancelActivation,{once:true});
            try{await this.gate.acquire(activationId);}finally{activationWaiting=false;context.signal?.removeEventListener('abort',cancelActivation);}
            current();await this.runtimeOperation(()=>this.activateTarget(this.runtime,params.targetId));current();
          }
          current();const result=await this.gateway.createProbe({ttlSeconds:params.ttlSeconds,permission:params.permission});
          try{current();}catch(error){const session=this.gateway.sessions.get(result.id);if(session)await this.gateway.end(session,error.handoffReason||'plugin_stop');throw error;}
          return{...result,...this.status(this.ledger.leases[result.id])};
        }finally{context.signal?.removeEventListener('abort',cancelActivation);if(activationId)this.gate.release(activationId);if(this.creating===params)this.creating=undefined;this.gateway.enforceGate?.();this.scheduleTransportIdle();}
      }
      case 'status':return this.status(this.owned(params.owner,params.id));
      case 'wait':{
        const row=this.owned(params.owner,params.id),seconds=params.timeoutSeconds??60;
        if(!Number.isInteger(seconds)||seconds<1||seconds>60)throw new Error('Invalid wait duration');
        const deadline=Date.now()+seconds*1000;
        while(!terminal(row)&&Date.now()<deadline){if(context.signal?.aborted)throw new Error('Wait cancelled');await new Promise(resolve=>setTimeout(resolve,100));}
        return this.status(row);
      }
      case 'revoke':{
        const row=this.owned(params.owner,params.id);row.reason||='revoked';
        const session=this.gateway.sessions.get(row.id);if(session)await this.gateway.end(session,'revoked');else await this.retire(row.id).catch(()=>{});
        await this.persist();return this.status(row);
      }
      case 'revokeAll':return this.revokeAll(params.reason);
      case 'revokeOwner':{
        const work=[];for(const row of Object.values(this.ledger.leases)){const [key,id]=ownerParts(row.owner);if(key===params.sessionKey&&(params.sessionId===undefined||params.sessionId===id)&&!terminal(row))work.push(this.request('revoke',{owner:row.owner,id:row.id}));}await Promise.all(work);return{revoked:work.length};
      }
      case 'completions':{
        // Oldest first, and never more than the caller asked for, so one reply stays far below the 1 MB frame.
        const limit=params.limit??50;
        if(!Number.isInteger(limit)||limit<1||limit>100)throw new Error('Invalid completion limit');
        const pending=Object.values(this.ledger.leases).filter(row=>terminal(row)&&!row.acknowledged).sort((a,b)=>(a.completedAt??0)-(b.completedAt??0));
        return{completions:pending.slice(0,limit).map(row=>({...this.status(row),owner:row.owner,completedAt:row.completedAt})),...(pending.length>limit?{more:true}:{})};
      }
      case 'acknowledgeCompletion':{const row=this.ledger.leases[params.id];if(!row||!terminal(row))throw new Error('Completion is unavailable');if(row.acknowledged!==true){row.acknowledged=true;row.acknowledgedAt=Date.now();}this.pruneLeases();await this.persist();return{acknowledged:true};}
      default:throw new Error('Unsupported controller RPC method');
    }
  }
  async close(){if(this.closePromise)return this.closePromise;clearInterval(this.supervisorHeartbeatTimer);clearTimeout(this.transportWarmTimer);clearTimeout(this.transportIdleTimer);this.ready=false;this.closePromise=(async()=>{await this.gateway.close();if(Object.keys(this.ledger.calls).length)this.poison();if(this.rpc.lockHolder&&!this.rpc.lockHolder.lost)await this.persist().catch(()=>{});await this.rpc.close();await this.transport.close();})();return this.closePromise;}
}
