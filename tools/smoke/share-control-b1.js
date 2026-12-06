'use strict';
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const net = require('node:net');
const dgram = require('node:dgram');
const http = require('node:http');
const {Reporter,runCase,ProtocolError} = require('../test-harness/result');
const {ShareController} = require('../../web/js/share-control');
const plan = require('./share-control-b1-plan.json');
const reporter = new Reporter(plan);
const root = path.resolve(__dirname, '../..');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => {resolve=a;reject=b}); return {promise,resolve,reject}; };
const state = (generation = 1, owner = 'host') => ({status:'ACTIVE',meeting_id:'ABCDEF',generation,version:generation,share_room_id:'share-'+generation,owner_member_id:owner});
function track() {
  let elements=[];
  return {stopped:false, addEventListener(){},stop(){this.stopped=true},
    attach(){let e={dataset:{},remove(){this.removed=true}};elements.push(e);return e},detach(){},elements};
}
function fixture() {
  let current=state(), events=[], responseHook=null, roomHook=null, captureHook=null;
  const container={children:[],appendChild(e){this.children.push(e)}};
  const calls=[],rooms=[],main={state:'connected'};
  const sdk={Room:class extends EventEmitter {
    constructor(){super();this.state='new';this.localParticipant={sid:'PA_test',publishTrack:async()=>{if(roomHook?.publish) return roomHook.publish(); return {trackSid:'TR_test'}}};rooms.push(this)}
    async connect(){this.state='connected';this.name=current.share_room_id;if(roomHook?.connect) await roomHook.connect(this)}
    async disconnect(){events.push('disconnect-start');if(roomHook?.disconnect) await roomHook.disconnect(this);this.state='disconnected';events.push('disconnect-done')}
  }};
  const fetch=async(url,options)=>{
    const route=url.split('?')[0]; const body=options.body?JSON.parse(options.body):null; calls.push({route,body,authorization:options.headers.Authorization});
    if(responseHook){const value=await responseHook(route,body);if(value)return value}
    if(route.endsWith('/state')) return response(200,current);
    if(route.endsWith('/claim')) {current={...state(2,'host'),status:'RESERVED'};return response(200,current)}
    if(route.endsWith('/publisher-token')) {current={...current,status:'PUBLISHING'};return response(200,{token:'test-publisher',wsUrl:'ws://local'})}
    if(route.endsWith('/viewer-token')) return response(200,{token:'test-viewer',wsUrl:'ws://local'});
    if(route.endsWith('/confirm')) {current={...current,status:'ACTIVE'};return response(200,current)}
    if(route.endsWith('/stop')) {current={...current,status:'IDLE'};return response(200,{...current,status:'RELEASING'})}
    throw Error('unexpected test route');
  };
  const capture=async()=>captureHook?captureHook():({getTracks:()=>[video],getVideoTracks:()=>[video]});
  const video=track();
  const control=new ShareController({code:'ABCDEF',sessionCredential:'local-credential',memberId:'host',mainRoom:main,sdk,fetch,capture,container,pollMs:100000,requestMs:500,stopWaitMs:1000});
  return {control,main,calls,rooms,events,container,video, setState(s){current=s},getState(){return current},
    setResponse(fn){responseHook=fn},setRoomHook(h){roomHook=h},setCapture(fn){captureHook=fn}};
}
function response(status, data) {return {status,ok:status>=200&&status<300,json:async()=>structuredClone(data)}}
const rejected=async p=>{try{await p;return null}catch(e){return e}};
async function testcase(id,fn,timeout=7000){await runCase(reporter,'b1.'+id,fn,timeout);const result=reporter.results.get('b1.'+id);console.error(id+' '+result.status+(result.reason?' '+result.reason:''))}
async function unitTests(){
 await testcase('current_generation',async({expectTrue})=>{let f=fixture(),t=track();f.setRoomHook({connect:r=>r.emit('trackSubscribed',t,{source:'screen_share'})});let s=await f.control.view();expectTrue(s.generation===1&&f.rooms.length===1&&f.container.children.length===1);expectTrue(f.container.children[0].dataset.shareGeneration==='1'&&f.calls.every(c=>c.authorization==='Bearer local-credential'));await f.control.close()});
 await testcase('delayed_old_notification',async({expectTrue})=>{let f=fixture();await f.control.view();f.setState(state(2,'member'));await f.control.notify({generation:1});expectTrue(f.control.authority.generation===2&&f.rooms[0].state==='disconnected');await f.control.close()});
 await testcase('delayed_old_callback',async({expectTrue})=>{let f=fixture(),t=track();await f.control.view();let old=f.rooms[0];f.setState(state(2));await f.control.refresh();await f.control.view();old.emit('trackSubscribed',t,{source:'screen_share'});expectTrue(f.container.children.length===0&&f.control.room===f.rooms[1]);await f.control.close()});
 await testcase('delayed_disconnect_reconcile',async({expectTrue})=>{let f=fixture(),gate=deferred(),n=0,errors=[];f.control.onError=e=>errors.push(e.code);await f.control.view();f.setResponse(async route=>{if(route.endsWith('/state')&&++n===1){await gate.promise;return response(200,state(1))}return null});f.rooms[0].emit('disconnected');await waitFor(()=>n===1);f.setState(state(2));await f.control.refresh();await f.control.view();gate.resolve();await sleep(50);expectTrue(f.control.authority.generation===2&&f.control.room===f.rooms[1]&&errors.length===0,'旧断线查询不得覆盖新代次');await f.control.close()});
 await testcase('closed_monitor',async({expectTrue})=>{let f=fixture();f.control.pollMs=20;await f.control.view();await waitFor(()=>f.calls.filter(c=>c.route.endsWith('/state')).length>=3);await f.control.close();let before=f.calls.length;await sleep(100);expectTrue(f.control.monitorTimer===null&&f.calls.length===before,'关闭后不得继续轮询');});
 await testcase('monitor_restart_inflight',async({expectTrue})=>{let f=fixture(),gate=deferred(),reads=0;f.control.pollMs=80;f.setResponse(async route=>{if(route.endsWith('/state')&&++reads===1)await gate.promise;return null});f.control.startMonitoring();await waitFor(()=>reads===1);f.control.stopMonitoring();f.control.startMonitoring();gate.resolve();await sleep(285);f.control.stopMonitoring();expectTrue(reads>=3&&reads<=5,'恢复期间不应产生重复轮询，实际查询 '+reads+' 次');await f.control.close()});
 await testcase('release_pending',async({expectTrue})=>{let f=fixture(),statuses=[];f.control.retryStop=true;f.control.pollMs=100000;f.control.stopWaitMs=250;f.control.onReleaseStatus=s=>statuses.push(s);await f.control.startShare();let generation=f.control.roomLease.generation;f.setResponse(route=>route.endsWith('/stop')?response(503,{error:'unavailable'}):null);let error=await rejected(f.control.stop());expectTrue(!!error&&f.video.stopped&&f.control.room===null&&f.control.pendingRelease.generation===generation&&statuses.includes('RELEASE_PENDING')&&f.main.state==='connected');f.setState({...f.getState(),status:'IDLE'});await f.control.refresh();expectTrue(f.control.pendingRelease===null&&statuses.at(-1)==='IDLE');await f.control.close()});
 await testcase('old_release_guard',async({expectTrue})=>{let f=fixture();f.control.retryStop=true;await f.control.startShare();let old=f.control.roomLease.generation;f.setState(state(old+1,'member'));await f.control.stop();expectTrue(f.control.authority.generation===old+1&&f.calls.every(c=>!c.route.endsWith('/stop')),'旧代次不能停止新代次');await f.control.close()});
 await testcase('old_state_release_guard',async({expectTrue})=>{let f=fixture();f.control.retryStop=true;f.control.stopWaitMs=100;await f.control.startShare();let lease=f.control.roomLease;f.setState({...state(lease.generation-1),status:'IDLE'});let error=await rejected(f.control.stop());expectTrue(!!error&&f.control.pendingRelease?.generation===lease.generation&&f.calls.every(c=>!c.route.endsWith('/stop')),'过期状态不能释放当前租约');f.setState({...lease,status:'IDLE'});await f.control.refresh();expectTrue(f.control.pendingRelease===null);await f.control.close()});
 await testcase('wait_for_old_disconnect',async({expectTrue})=>{let f=fixture(),gate=deferred();await f.control.view();f.setRoomHook({disconnect:()=>gate.promise});f.setState(state(2));let pending=f.control.view();await sleep(30);expectTrue(f.rooms.length===1);gate.resolve();await pending;expectTrue(f.rooms.length===2&&f.events.indexOf('disconnect-done')>=0);f.setRoomHook(null);await f.control.close()});
 await testcase('wrong_share_room',async({expectTrue})=>{let f=fixture(),t=track();f.setRoomHook({connect:r=>{r.name='wrong-room';r.emit('trackSubscribed',t,{source:'screen_share'})}});let err=await rejected(f.control.view());expectTrue(!!err&&err.code==='ROOM_MISMATCH'&&f.container.children.length===0&&f.control.room===null);await f.control.close()});
 await testcase('state_query_failure',async({expectTrue})=>{let f=fixture(),t=track();f.setRoomHook({connect:r=>r.emit('trackSubscribed',t,{source:'screen_share'})});await f.control.view();let e=f.container.children[0];f.setResponse(route=>route.endsWith('/state')?response(503,{error:'unavailable'}):null);let err=await rejected(f.control.refresh());expectTrue(!!err&&err.status===503&&e.removed===true&&f.control.room===null&&f.main.state==='connected');await f.control.close()});
 await testcase('viewer_token_failure',async({expectTrue})=>{let f=fixture();f.setResponse(route=>route.endsWith('/viewer-token')?response(503,{error:'failed'}):null);let err=await rejected(f.control.view());expectTrue(!!err&&err.status===503&&f.rooms.length===0&&f.container.children.length===0);await f.control.close()});
 await testcase('connection_failure',async({expectTrue})=>{let f=fixture();f.setRoomHook({connect:()=>{throw Error('connect failed')}});let err=await rejected(f.control.view());expectTrue(!!err&&f.control.room===null&&f.rooms[0].state==='disconnected');await f.control.close()});
 await testcase('publish_failure',async({expectTrue})=>{let f=fixture();f.setRoomHook({publish:()=>{throw Error('publish failed')}});let err=await rejected(f.control.startShare());expectTrue(!!err&&f.video.stopped&&f.calls.some(c=>c.route.endsWith('/stop'))&&f.control.room===null);await f.control.close()});
 await testcase('stop_failure',async({expectTrue})=>{let f=fixture();await f.control.startShare();f.setResponse(route=>route.endsWith('/stop')?response(503,{error:'failed'}):null);let err=await rejected(f.control.stop());expectTrue(!!err&&err.status===503&&f.video.stopped&&f.control.room===null&&f.main.state==='connected');await f.control.close()});
 await testcase('repeat_stop',async({expectTrue})=>{let f=fixture(),gate=deferred();await f.control.startShare();f.setResponse(async route=>{if(route.endsWith('/stop')){await gate.promise;return response(200,{status:'RELEASING'})}return null});let a=f.control.stop(),b=f.control.stop();expectTrue(a===b);f.setState({...f.getState(),status:'IDLE'});gate.resolve();await Promise.all([a,b]);expectTrue(f.calls.filter(c=>c.route.endsWith('/stop')).length===1);await f.control.stop();expectTrue(f.calls.filter(c=>c.route.endsWith('/stop')).length===1);await f.control.close()});
 await testcase('repeat_claim',async({expectTrue})=>{let f=fixture(),gate=deferred();f.setCapture(async()=>{await gate.promise;return {getTracks:()=>[f.video],getVideoTracks:()=>[f.video]}});let a=f.control.startShare(),b=f.control.startShare();expectTrue(a===b);gate.resolve();await a;expectTrue(f.calls.filter(c=>c.route.endsWith('/claim')).length===1);await f.control.close()});
 await testcase('cancel_pending_claim',async({expectTrue})=>{let f=fixture(),gate=deferred();f.setResponse(async route=>{if(route.endsWith('/claim')){await gate.promise;return response(200,{...state(2),status:'RESERVED'})}return null});let p=f.control.startShare();await sleep(10);await f.control.stop();gate.resolve();let err=await rejected(p);expectTrue(!!err&&err.code==='CANCELLED'&&f.calls.some(c=>c.route.endsWith('/stop'))&&f.rooms.length===0);await f.control.close()});
 await testcase('capture_cancel',async({expectTrue})=>{let f=fixture();f.setCapture(()=>{throw Error('user cancelled')});let err=await rejected(f.control.startShare());expectTrue(!!err&&f.calls.some(c=>c.route.endsWith('/stop'))&&f.control.room===null);await f.control.close()});
 await testcase('stale_state_response',async({expectTrue})=>{let f=fixture(),gate=deferred(),n=0;f.setResponse(async route=>{if(route.endsWith('/state')){n++;if(n===1){await gate.promise;return response(200,state(1))}return response(200,state(2))}return null});let first=f.control.refresh();let second=await f.control.refresh();gate.resolve();let result=await first;expectTrue(second.generation===2&&result===null&&f.control.authority.generation===2);await f.control.close()});
 await testcase('invalid_state',async({expectTrue})=>{let f=fixture();f.setResponse(route=>route.endsWith('/state')?response(200,{status:'ACTIVE',generation:null}):null);let err=await rejected(f.control.refresh());expectTrue(!!err&&err.code==='PROTOCOL'&&f.control.room===null);await f.control.close()});
 await testcase('no_render_before_verification',async({expectTrue})=>{let f=fixture(),gate=deferred(),n=0,t=track();f.setResponse(async route=>{if(route.endsWith('/state')){n++;if(n===2){await gate.promise;return response(200,state(2))}return response(200,state(1))}return null});f.setRoomHook({connect:r=>r.emit('trackSubscribed',t,{source:'screen_share'})});let viewing=f.control.view();await sleep(30);expectTrue(f.container.children.length===0);gate.resolve();let err=await rejected(viewing);expectTrue(!!err&&f.container.children.length===0&&f.control.authority.generation===2);await f.control.close()});
 await testcase('wait_for_pending_connect',async({expectTrue})=>{let f=fixture(),gate=deferred();f.setRoomHook({connect:()=>gate.promise});let first=f.control.view();let firstResult=rejected(first);await waitFor(()=>f.rooms.length===1);f.setState(state(2));let second=f.control.view();await sleep(30);expectTrue(f.rooms.length===1);f.setRoomHook(null);gate.resolve();await second;let err=await firstResult;expectTrue(!!err&&f.rooms.length===2&&f.rooms[0].state==='disconnected'&&f.control.authority.generation===2);await f.control.close()});
 await testcase('state_rollback',async({expectTrue})=>{let f=fixture(),t=track();f.setState(state(2));f.setRoomHook({connect:r=>r.emit('trackSubscribed',t,{source:'screen_share'})});await f.control.view();let e=f.container.children[0];f.setState(state(1));let err=await rejected(f.control.refresh());expectTrue(!!err&&err.code==='STALE_STATE'&&e.removed===true&&f.control.room===null);await f.control.close()});
 await testcase('monitor_failure',async({expectTrue})=>{let f=fixture(),t=track();f.control.pollMs=20;f.setRoomHook({connect:r=>r.emit('trackSubscribed',t,{source:'screen_share'})});await f.control.view();let e=f.container.children[0];f.setResponse(route=>route.endsWith('/state')?response(503,{error:'unavailable'}):null);await waitFor(()=>e.removed===true,1000);expectTrue(f.control.room===null&&f.control.authority===null&&f.main.state==='connected');await f.control.close()});
 await testcase('close_pending_claim',async({expectTrue})=>{let f=fixture(),gate=deferred();f.setResponse(async route=>{if(route.endsWith('/claim')){await gate.promise;return response(200,{...state(2),status:'RESERVED'})}return null});let pending=f.control.startShare(),result=rejected(pending);await sleep(10);await f.control.close();gate.resolve();let err=await result;let stop=f.calls.find(c=>c.route.endsWith('/stop'));expectTrue(!!err&&err.code==='CANCELLED'&&!!stop&&stop.authorization==='Bearer local-credential');});
 await testcase('publisher_view_conflict',async({expectTrue})=>{let f=fixture();await f.control.startShare();let err=await rejected(f.control.view());expectTrue(!!err&&err.code==='BUSY'&&f.control.role==='publisher'&&!f.video.stopped);await f.control.close()});
 await testcase('unexpected_disconnect',async({expectTrue})=>{let f=fixture(),t=track();f.setRoomHook({connect:r=>r.emit('trackSubscribed',t,{source:'screen_share'})});await f.control.view();let el=f.container.children[0];f.rooms[0].emit('disconnected');await waitFor(()=>f.control.room===null);expectTrue(el.removed===true&&f.control.authority===null&&f.main.state==='connected');await f.control.close()});
 await testcase('render_failure',async({expectTrue})=>{let f=fixture();await f.control.view();let bad=track();bad.attach=()=>{throw Error('attach failed')};f.rooms[0].emit('trackSubscribed',bad,{source:'screen_share'});await waitFor(()=>f.control.room===null);expectTrue(f.control.authority===null&&f.main.state==='connected');await f.control.close()});
 await testcase('multiple_capture_tracks',async({expectTrue})=>{let f=fixture(),extra=track();f.setCapture(()=>({getTracks:()=>[f.video,extra],getVideoTracks:()=>[f.video,extra]}));let active=await f.control.startShare();expectTrue(active.status==='ACTIVE');await f.control.stop();expectTrue(f.video.stopped&&extra.stopped);await f.control.close()});
 await testcase('authority_expiry',async({expectTrue})=>{let f=fixture(),t=track();f.control.freshnessMs=30;f.setRoomHook({connect:r=>r.emit('trackSubscribed',t,{source:'screen_share'})});await f.control.view();let e=f.container.children[0];await waitFor(()=>e.removed===true,1000);expectTrue(f.control.room===null&&f.control.authority===null&&f.main.state==='connected');await f.control.close()});
 await testcase('main_room_independence',async({expectTrue})=>{let f=fixture();await f.control.view();await f.control.stop();expectTrue(f.main.state==='connected'&&f.rooms[0]!==f.main&&f.rooms[0].state==='disconnected');await f.control.close()});
}

const b1dir=fs.mkdtempSync(path.join(os.tmpdir(),'kaitai-b1-'));
const key='b1-'+crypto.randomBytes(8).toString('hex'),secret=crypto.randomBytes(32).toString('hex');
const lkPort=19880, apiPort=19883, webPort=19908, udpPort=19900;
let livekit, service, web, browser, contexts=[];
async function waitFor(fn,ms=12000){let end=Date.now()+ms,last;while(Date.now()<end){try{last=await fn();if(last)return last}catch(e){last=e.message}await sleep(100)}throw Error('等待超时: '+String(typeof last==='string'?last:JSON.stringify(last)))}
async function portFree(port){await new Promise((ok,no)=>{let s=net.createServer();s.once('error',no);s.listen(port,'127.0.0.1',()=>s.close(ok))})}
async function stopProcess(p){if(!p||p.exitCode!==null||p.signalCode!==null)return;const done=new Promise(r=>p.once('exit',r));p.kill('SIGTERM');if(!await Promise.race([done.then(()=>true),sleep(4000).then(()=>false)])){p.kill('SIGKILL');await Promise.race([done,sleep(4000).then(()=>{throw Error('测试进程未退出')})])}}
async function api(route,body){let r=await fetch('http://127.0.0.1:'+apiPort+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});let data=await r.json();if(!r.ok)throw Error('setup API HTTP '+r.status);return data}
async function integrationSetup(){
 for(const port of [lkPort,apiPort,webPort])await portFree(port);
 await new Promise((ok,no)=>{let s=dgram.createSocket('udp4');s.once('error',no);s.bind(udpPort,'127.0.0.1',()=>s.close(ok))});
 const bin=process.env.LIVEKIT_TEST_BIN||path.join(root,'.runtime/livekit/1.13.11/bin/livekit-server');
 if(!fs.existsSync(bin))throw Error('缺少 LiveKit Server 1.13.11');
 const version=require('node:child_process').execFileSync(bin,['--version'],{encoding:'utf8'}).trim();
 if(!version.includes('1.13.11'))throw Error('LiveKit Server 版本不是 1.13.11');
 if(require('../../web/vendor/livekit-client.umd.js').version!=='2.13.0')throw Error('JS SDK 版本不是 2.13.0');
 let config=JSON.stringify({port:lkPort,rtc:{tcp_port:0,interfaces:{includes:['lo0']},enable_loopback_candidate:true}});
 livekit=spawn(bin,['--dev','--bind','127.0.0.1','--node-ip','127.0.0.1','--udp-port',String(udpPort),'--config-body',config],{env:{...process.env,LIVEKIT_KEYS:key+': '+secret},stdio:'ignore'});
 await waitFor(async()=>{if(livekit.exitCode!==null)throw Error('LiveKit 已退出');return (await fetch(`http://127.0.0.1:${lkPort}/`)).ok});
 service=spawn('python3',[path.join(root,'deploy/watch_service.py')],{env:{...process.env,LIVEKIT_API_KEY:key,LIVEKIT_API_SECRET:secret,LIVEKIT_URL:`ws://127.0.0.1:${lkPort}`,WATCH_DB:path.join(b1dir,'db.sqlite'),WATCH_PORT:String(apiPort),WATCH_ALLOWED_ORIGINS:`http://127.0.0.1:${webPort}`,WATCH_SHARE_RECONCILE_SECONDS:'0.2',WATCH_SHARE_RECONCILE_MISSES:'3',PYTHONDONTWRITEBYTECODE:'1'},stdio:'ignore'});
 await waitFor(async()=>{if(service.exitCode!==null)throw Error('房间服务已退出');return (await fetch(`http://127.0.0.1:${apiPort}/healthz`)).ok});
 web=http.createServer((req,res)=>{let filename=req.url==='/sdk.js'?'web/vendor/livekit-client.umd.js':req.url==='/share.js'?'web/js/share-control.js':null;
   if(filename){res.writeHead(200,{'Content-Type':'application/javascript'});fs.createReadStream(path.join(root,filename)).pipe(res)}
   else{res.writeHead(200,{'Content-Type':'text/html'});res.end('<!doctype html><title>Local B1 integration</title><div id="videos"></div><script src="/sdk.js"></script><script src="/share.js"></script>')}
 });
 await new Promise((ok,no)=>web.once('error',no).listen(webPort,'127.0.0.1',ok));
 const {chromium}=require('./pw-launch');browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--autoplay-policy=no-user-gesture-required']});
 let host=await api('/api/create',{name:'host'}),member=await api('/api/join',{code:host.code,name:'member',key:host.key});
 async function page(info){let context=await browser.newContext();contexts.push(context);await context.route('**/*',r=>new URL(r.request().url()).hostname==='127.0.0.1'?r.continue():r.abort());let p=await context.newPage();await p.goto(`http://127.0.0.1:${webPort}/`);
  await p.evaluate(async ({info,apiPort})=>{window.main=new LivekitClient.Room();await main.connect(info.wsUrl,info.token);window.share=new KaiTaiShareControl.ShareController({code:info.code,sessionCredential:info.sessionCredential,memberId:info.memberId,mainRoom:main,sdk:LivekitClient,apiBase:'http://127.0.0.1:'+apiPort,container:document.querySelector('#videos'),pollMs:200,requestMs:3000,stopWaitMs:10000,capture:async()=>{let c=document.createElement('canvas');c.width=200;c.height=120;let n=0;window.paintTimer=setInterval(()=>{c.getContext('2d').fillStyle='hsl('+(++n%360)+',80%,50%)';c.getContext('2d').fillRect(0,0,c.width,c.height)},80);return c.captureStream(10)}})},{info,apiPort});return p}
 let hostPage=await page(host),memberPage=await page(member);
 await Promise.all([hostPage,memberPage].map(p=>p.waitForFunction(()=>main.remoteParticipants.size===1,null,{timeout:10000})));
 return {hostPage,memberPage};
}
async function realShare(publisher,viewer,expectTrue){
 let started=await publisher.evaluate(()=>share.startShare().then(s=>({generation:s.generation,room:s.share_room_id,status:s.status})));
 expectTrue(started.status==='ACTIVE');
 let viewed=await viewer.evaluate(()=>share.view().then(s=>({generation:s.generation,room:s.share_room_id,status:s.status})));
 expectTrue(viewed.generation===started.generation&&viewed.room===started.room);
 await viewer.waitForFunction(()=>{let v=document.querySelector('#videos video');return v&&v.videoWidth>0&&v.dataset.shareGeneration===String(share.authority.generation)},null,{timeout:12000});
 expectTrue(await publisher.evaluate(()=>main.state==='connected'&&share.room!==main&&[...main.localParticipant.trackPublications.values()].every(p=>p.source!=='screen_share')));
 expectTrue(await viewer.evaluate(()=>main.state==='connected'&&share.room!==main&&[...main.localParticipant.trackPublications.values()].every(p=>p.source!=='screen_share')));
 await publisher.evaluate(()=>share.stop());
 await viewer.evaluate(()=>share.refresh());
 expectTrue(await viewer.evaluate(()=>!document.querySelector('#videos video')&&share.room===null&&main.state==='connected'));
 expectTrue(await publisher.evaluate(()=>main.state==='connected'&&share.room===null));
 return started;
}
(async()=>{let setupFailure='',protocolError=false;try{
 await unitTests();
 let pages;
 try{pages=await integrationSetup();reporter.check('b1.integration_setup',true)}catch(e){setupFailure=String(e.message);reporter.record('b1.integration_setup','BLOCKED',setupFailure)}
 if(pages){let first;
  await testcase('host_publish_member_view',async({expectTrue})=>{first=await realShare(pages.hostPage,pages.memberPage,expectTrue)},30000);
  await testcase('member_publish_host_view',async({expectTrue})=>{let second=await realShare(pages.memberPage,pages.hostPage,expectTrue);expectTrue(!!first&&second.generation>first.generation&&second.room!==first.room)},30000);
 }else{reporter.record('b1.host_publish_member_view','BLOCKED','隔离服务不可用：'+setupFailure);reporter.record('b1.member_publish_host_view','BLOCKED','隔离服务不可用：'+setupFailure)}
 }catch(e){if(e instanceof ProtocolError)protocolError=true;console.error('runner: '+String(e.message));reporter.remaining('测试前置步骤异常',['b1.integration_cleanup'])}
 finally{let clean=true;try{for(const c of contexts){for(const p of c.pages())await p.evaluate(async()=>{clearInterval(window.paintTimer);if(window.share)await share.close().catch(()=>{});if(window.main)await main.disconnect()}).catch(()=>{});await c.close()}if(browser)await browser.close();if(service)await stopProcess(service);if(livekit)await stopProcess(livekit);if(web)await new Promise(r=>web.close(r))}catch(e){clean=false;console.error('cleanup: '+e.message)}
 if(!reporter.results.has('b1.integration_cleanup'))reporter.check('b1.integration_cleanup',clean);
 try{let report=reporter.report();console.log(JSON.stringify(report,null,2));process.exitCode=protocolError?3:report.exitCode}catch(e){console.error('结果协议错误: '+e.message);process.exitCode=3}}
})();
