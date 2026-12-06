'use strict';
const {spawn}=require('node:child_process'),crypto=require('node:crypto'),path=require('node:path'),net=require('node:net'),dgram=require('node:dgram');
const {Reporter,runCase}=require('../test-harness/result'),plan=require('./watch-handoff-b3-plan.json');
const reporter=new Reporter(plan),root=path.resolve(__dirname,'../..'),sleep=ms=>new Promise(r=>setTimeout(r,ms));
let stack,browser,host,guest,hostContext,guestContext,meeting,blocked='';
async function setup(){
 for(const port of [17880,17883,39108])await new Promise((ok,no)=>{let s=net.createServer();s.once('error',no);s.listen(port,'127.0.0.1',()=>s.close(ok))});
 await new Promise((ok,no)=>{let s=dgram.createSocket('udp4');s.once('error',no);s.bind(17900,'127.0.0.1',()=>s.close(ok))});
 stack=spawn('python3',[path.join(root,'tools/poc/share-room-three/stack-loopback.py')],{env:{...process.env,POC_LIVEKIT_KEY:'handoff-'+crypto.randomBytes(8).toString('hex'),POC_LIVEKIT_SECRET:crypto.randomBytes(32).toString('hex'),WATCH_TEST_LOG:'/dev/null',PYTHONDONTWRITEBYTECODE:'1'},stdio:'ignore'});
 for(let i=0;i<100;i++){if(stack.exitCode!==null)throw Error('隔离栈未启动');try{if((await fetch('http://127.0.0.1:17883/healthz',{signal:AbortSignal.timeout(500)})).ok)break}catch{}if(i===99)throw Error('隔离栈启动超时');await sleep(150)}
 const {chromium}=require('./pw-launch');browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required']});
 async function mainPage(){const ctx=await browser.newContext();await ctx.route('**/*',r=>new URL(r.request().url()).hostname==='127.0.0.1'?r.continue():r.abort());await ctx.addInitScript(()=>{
  localStorage.setItem('kaitai-auth-ok','ok');window.__transfer=null;window.__windowOpen=false;
  window.webkit={messageHandlers:{iptv:{postMessage:async body=>{
   if(body.action==='watch-win'&&body.op==='open-secure'){window.__transfer=body;window.__windowOpen=true;return {ok:true}}
   if(body.action==='watch-win'&&body.op==='status')return {open:window.__windowOpen};
   return {ok:true};
  }}}};
 });const page=await ctx.newPage();await page.goto('http://127.0.0.1:39108/');await page.waitForFunction(()=>typeof WATCH!=='undefined'&&window.KaiTaiShareControl);return {ctx,page}}
 let a=await mainPage(),b=await mainPage();hostContext=a.ctx;host=a.page;guestContext=b.ctx;guest=b.page;
 await host.evaluate(()=>{document.getElementById('watchNick').value='host';document.getElementById('watchCreatePassword').value='local-handoff';document.getElementById('watchCreate').click()});
 await host.waitForFunction(()=>WATCH.joined&&WATCH.shareControl,null,{timeout:15000});let code=await host.evaluate(()=>WATCH.code);
 await guest.evaluate(code=>{document.getElementById('watchNick').value='guest';document.getElementById('watchCode').value=code;document.getElementById('watchPassword').value='local-handoff';document.getElementById('watchJoin').click()},code);
 await guest.waitForFunction(()=>WATCH.joined&&WATCH.shareControl,null,{timeout:15000});
}
async function run(id,fn,timeout=30000){await runCase(reporter,'handoff.'+id,fn,timeout);let x=reporter.results.get('handoff.'+id);console.error(id+' '+x.status+(x.reason?' '+x.reason:''))}
async function transfer(main,context){
 await main.evaluate(()=>{window.__oldRoom=WATCH.room;document.getElementById('watchBarMeeting').click()});
 await main.waitForFunction(()=>WATCH.delegated&&window.__transfer,null,{timeout:15000});
 const transfer=await main.evaluate(()=>window.__transfer);
 meeting=await context.newPage();await meeting.addInitScript(info=>{let value=info;window.webkit={messageHandlers:{iptv:{postMessage:async body=>{if(body.op==='consume-session'){if(!value)throw Error('consumed');let x=value;value=null;return x}return {ok:true}}}}}},transfer.context);
 await meeting.addInitScript(()=>{navigator.mediaDevices.getDisplayMedia=async()=>{const c=document.createElement('canvas');c.width=200;c.height=100;let n=0;setInterval(()=>{let x=c.getContext('2d');x.fillStyle='hsl('+(++n%360)+',80%,50%)';x.fillRect(0,0,200,100)},80);return c.captureStream(10)}});
 await meeting.goto(transfer.url);await meeting.waitForFunction(()=>__meet.state().main==='connected',null,{timeout:15000});
 return transfer.url;
}
async function closeAndReturn(main){await meeting.close();meeting=null;await main.evaluate(()=>{window.__windowOpen=false});await main.waitForFunction(()=>WATCH.joined&&!WATCH.delegated&&WATCH.room?.state==='connected',null,{timeout:20000})}
(async()=>{try{
 try{await setup();reporter.check('handoff.setup',true)}catch(e){blocked=e.message;reporter.record('handoff.setup','BLOCKED',blocked);throw e}
 let hostURL='';await run('host_transfer',async({expectTrue})=>{hostURL=await transfer(host,hostContext);expectTrue(await host.evaluate(()=>!WATCH.joined&&__oldRoom.state==='disconnected'));expectTrue(await meeting.evaluate(()=>__meet.state().main==='connected'));expectTrue(await guest.evaluate(()=>WATCH.joined&&WATCH.room.state==='connected'))});
 await run('normal_stop_while_picker_open',async({expectTrue})=>{
  await guest.evaluate(()=>{window.noticeLog=[];const previous=toast;toast=function(message){noticeLog.push(String(message));return previous(message)};navigator.mediaDevices.getDisplayMedia=()=>new Promise(resolve=>{window.completePicker=()=>{const c=document.createElement('canvas');c.width=200;c.height=100;const stream=c.captureStream(10);resolve(stream)}})});
  await meeting.click('#bShare');await meeting.click('#sharePop [data-k="desk"]');await meeting.waitForFunction(()=>__meet.state().screenOn,null,{timeout:20000});
  await guest.waitForFunction(()=>WATCH.shareControl?.role==='viewer'&&!!document.querySelector('#watchSharedDisplay video'),null,{timeout:20000});
  await guest.click('#watchBarShare');await guest.waitForFunction(()=>typeof completePicker==='function',null,{timeout:10000});
  if(process.env.B3_DELAY_STATE==='1')await guest.route('**/api/share/state?**',async r=>{await sleep(2500);await r.continue()});
  try{await meeting.click('#bShare');await guest.waitForFunction(()=>WATCH.shareControl?.authority?.status==='IDLE',null,{timeout:20000})}finally{if(process.env.B3_DELAY_STATE==='1')await guest.unroute('**/api/share/state?**')}
  const notices=await guest.evaluate(()=>noticeLog);console.error('normal_stop_notices '+JSON.stringify(notices));
  const diagnostics=await guest.evaluate(()=>WATCH.shareControl.diagnostics.map(entry=>({...entry})));console.error('normal_stop_diagnostics '+JSON.stringify(diagnostics));
  if(process.env.B3_DELAY_STATE==='1')expectTrue(diagnostics.some(entry=>entry.event==='disconnected'&&entry.stage==='viewer'),'延迟实验须实际观察到观看端 Share Room 断开');
  await guest.evaluate(()=>completePicker());await guest.waitForFunction(()=>WATCH.screenOn,null,{timeout:20000});await guest.click('#watchBarShare');await guest.waitForFunction(()=>WATCH.shareControl?.authority?.status==='IDLE',null,{timeout:20000});
  expectTrue(!notices.some(message=>message.includes('共享连接异常')),'房主正常停止时，房客不应收到共享连接异常');
 },90000);
 await run('no_url_credentials',async({expectTrue})=>{expectTrue(hostURL==='http://127.0.0.1:39108/meeting.html');expectTrue(await meeting.evaluate(()=>!location.search&&!location.hash))});
 await run('graceful_cleanup',async({expectTrue})=>{expectTrue(await meeting.evaluate(()=>window.__meetingCloseForHandoff()));expectTrue(await meeting.evaluate(()=>__meet.state().main===null))});
 await run('host_return',async({expectTrue})=>{await closeAndReturn(host);expectTrue(await host.evaluate(()=>WATCH.isHost&&WATCH.shareControl&&WATCH.room.state==='connected'))});
 await run('guest_transfer',async({expectTrue})=>{await transfer(guest,guestContext);expectTrue(await guest.evaluate(()=>!WATCH.joined&&__oldRoom.state==='disconnected'));expectTrue(await host.evaluate(()=>WATCH.joined&&WATCH.room.state==='connected'));expectTrue(await meeting.evaluate(()=>__meet.state().main==='connected'))});
 await run('guest_return',async({expectTrue})=>{await closeAndReturn(guest);expectTrue(await guest.evaluate(()=>!WATCH.isHost&&!!WATCH.shareControl&&WATCH.room.state==='connected'))});
 }catch(e){console.error('runner: '+e.message);reporter.remaining(blocked?'隔离环境不可用：'+blocked:'前置步骤未完成',['handoff.cleanup'])}
 finally{let ok=true;try{if(hostContext)await hostContext.close();if(guestContext)await guestContext.close();if(browser)await browser.close();if(stack&&stack.exitCode===null&&stack.signalCode===null){let done=new Promise(r=>stack.once('exit',r));stack.kill('SIGINT');await Promise.race([done,sleep(8000).then(()=>{throw Error('隔离栈未退出')})])}}catch(e){ok=false;console.error(e.message)}reporter.check('handoff.cleanup',ok);try{const r=reporter.report();console.log(JSON.stringify(r,null,2));process.exitCode=r.exitCode}catch(e){console.error(e.message);process.exitCode=3}}
})();
