'use strict';
// Isolated local integration test: credentials and invitation URLs stay in memory.
const {spawn}=require('node:child_process'), crypto=require('node:crypto'), path=require('node:path'), net=require('node:net'), dgram=require('node:dgram');
const {Reporter,runCase,ProtocolError}=require('../test-harness/result');
const reporter=new Reporter(require('./watch-invite-plan.json')), root=path.resolve(__dirname,'../..');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let stack,browser,host,guest,contexts=[],setupError,protocolError=false;
async function portFree(port){await new Promise((resolve,reject)=>{const s=net.createServer();s.once('error',reject);s.listen(port,'127.0.0.1',()=>s.close(resolve))})}
async function setup(){
  for(const port of [17880,17883,39108]) await portFree(port);
  await new Promise((resolve,reject)=>{const s=dgram.createSocket('udp4');s.once('error',reject);s.bind(17900,'127.0.0.1',()=>s.close(resolve))});
  stack=spawn('python3',[path.join(root,'tools/poc/share-room-three/stack-loopback.py')],{env:{...process.env,POC_LIVEKIT_KEY:'invite-'+crypto.randomBytes(8).toString('hex'),POC_LIVEKIT_SECRET:crypto.randomBytes(32).toString('hex'),WATCH_TEST_LOG:'/dev/null',PYTHONDONTWRITEBYTECODE:'1'},stdio:'ignore'});
  for(let i=0;i<100;i++){
    if(stack.exitCode!==null) throw Error('隔离服务提前退出');
    try{const rs=await Promise.all([17880,17883,39108].map(p=>fetch('http://127.0.0.1:'+p+(p===17883?'/healthz':'/'),{signal:AbortSignal.timeout(1000)})));if(rs.every(r=>r.ok))break}catch(_){}
    if(i===99)throw Error('隔离服务未就绪');await sleep(150);
  }
  const {chromium}=require('./pw-launch');
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']});
  async function page(url){
    const ctx=await browser.newContext();contexts.push(ctx);
    await ctx.route('**/*',r=>new URL(r.request().url()).hostname==='127.0.0.1'?r.continue():r.abort());
    await ctx.addInitScript(()=>{localStorage.setItem('kaitai-auth-ok','ok');Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>{if(window.denyClipboard)throw Error('denied');window.copiedInvite=value}}})});
    const p=await ctx.newPage();await p.goto(url,{waitUntil:'domcontentloaded'});return p;
  }
  host=await page('http://127.0.0.1:39108/');
  await host.waitForFunction(()=>typeof WATCH!=='undefined'&&window.KAITAI_WATCH_SERVICE?.enabled,null,{timeout:15000});
  await host.evaluate(()=>{document.getElementById('watchNick').value='host';document.getElementById('watchCreatePassword').value='local-invite';document.getElementById('watchCreate').click()});
  await host.waitForFunction(()=>WATCH.joined,null,{timeout:15000});
  return page;
}
async function test(id,fn){await runCase(reporter,'invite.'+id,fn,25000);const result=reporter.results.get('invite.'+id);console.error(id+' '+result.status+(result.reason?' '+result.reason:''))}
(async()=>{try{
  let page;try{page=await setup();reporter.check('invite.setup',true)}catch(e){setupError=e.message;reporter.record('invite.setup','BLOCKED',setupError);throw e}
  await test('visible_copy',async({expectTrue})=>{
    expectTrue((await host.locator('#watchBarLink').innerText()).includes('邀请好友'));
    await host.click('#watchBarLink');
    expectTrue(await host.evaluate(()=>{const input=document.getElementById('watchInviteValue'),url=new URL(input.value);return document.getElementById('watchScrim').hidden&&url.searchParams.get('watch')===WATCH.code&&url.searchParams.get('key')===WATCH._key&&!input.value.includes(WATCH._hostKey)&&window.copiedInvite===input.value&&document.getElementById('watchInviteHelp').textContent.includes('这台电脑')}));
  });
  await test('closed_copy_failure',async({expectTrue})=>{
    await host.evaluate(()=>{window.denyClipboard=true});await host.click('#watchBarLink');
    expectTrue(await host.evaluate(()=>document.getElementById('watchScrim').hidden));
    await host.evaluate(()=>{window.denyClipboard=false});
  });
  await test('copy_code',async({expectTrue})=>{
    await host.click('#watchBarPanel');await host.click('#watchCopyCode');
    expectTrue(await host.evaluate(()=>window.copiedInvite===WATCH.code&&WATCH.code.length===6));
  });
  await test('join',async({expectTrue})=>{
    const url=await host.locator('#watchInviteValue').inputValue();guest=await page(url);
    await guest.waitForFunction(()=>typeof WATCH!=='undefined'&&WATCH.joined,null,{timeout:15000});
    await host.waitForFunction(()=>WATCH.room.remoteParticipants.size===1,null,{timeout:15000});
    expectTrue(await guest.evaluate(()=>WATCH.joined&&!WATCH.isHost&&WATCH.room.state==='connected'));
  });
  await test('manual_copy',async({expectTrue})=>{
    await host.evaluate(()=>{window.denyClipboard=true});await host.click('#watchInviteCopy');
    expectTrue(await host.evaluate(()=>{const input=document.getElementById('watchInviteValue');return document.activeElement===input&&input.value.length>0&&input.selectionStart===0&&input.selectionEnd===input.value.length}));
  });
  await test('rotate',async({expectTrue})=>{
    await host.evaluate(()=>{window.oldInviteKey=WATCH._key});await host.click('#watchRotate');
    await host.waitForFunction(()=>WATCH._key!==window.oldInviteKey,null,{timeout:15000});
    expectTrue(await host.evaluate(()=>{const u=new URL(document.getElementById('watchInviteValue').value);return u.searchParams.get('key')===WATCH._key&&u.searchParams.get('key')!==window.oldInviteKey}));
    expectTrue(await host.evaluate(async()=>{async function join(key){return fetch(WATCH.api+'/api/join',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:WATCH.code,key,name:'test'})})}const old=await join(window.oldInviteKey),current=await join(WATCH._key);return old.status===403&&current.status===200}));
  });
  await test('join_by_code',async({expectTrue})=>{
    const openHost=await page('http://127.0.0.1:39108/');
    await openHost.waitForFunction(()=>typeof WATCH!=='undefined'&&window.KAITAI_WATCH_SERVICE?.enabled,null,{timeout:15000});
    await openHost.evaluate(()=>{document.getElementById('watchNick').value='open host';document.getElementById('watchCreatePassword').value='';document.getElementById('watchCreate').click()});
    await openHost.waitForFunction(()=>WATCH.joined,null,{timeout:15000});
    const code=await openHost.evaluate(()=>WATCH.code);
    const member=await page('http://127.0.0.1:39108/');
    await member.waitForFunction(()=>typeof WATCH!=='undefined'&&window.KAITAI_WATCH_SERVICE?.enabled,null,{timeout:15000});
    await member.evaluate(code=>{document.getElementById('watchNick').value='member';document.getElementById('watchCode').value=code;document.getElementById('watchPassword').value='';document.getElementById('watchJoin').click()},code);
    await member.waitForFunction(()=>WATCH.joined,null,{timeout:15000});
    await openHost.waitForFunction(()=>WATCH.room.remoteParticipants.size===1,null,{timeout:15000});
    expectTrue(await member.evaluate(()=>WATCH.joined&&!WATCH.isHost&&WATCH.room.state==='connected'&&!!WATCH._session?.sessionCredential));
  });
}catch(e){if(e instanceof ProtocolError)protocolError=true;console.error('runner: '+e.message);reporter.remaining(setupError?'隔离环境不可用：'+setupError:'前置测试异常',['invite.cleanup'])}
finally{let ok=true;try{for(const ctx of contexts)await ctx.close();if(browser)await browser.close();if(stack&&stack.exitCode===null&&stack.signalCode===null){const done=new Promise(r=>stack.once('exit',r));stack.kill('SIGINT');await Promise.race([done,sleep(8000).then(()=>{throw Error('隔离服务未退出')})])}}catch(e){ok=false;console.error('cleanup: '+e.message)}if(!reporter.results.has('invite.cleanup'))reporter.check('invite.cleanup',ok);try{const report=reporter.report();console.log(JSON.stringify(report,null,2));process.exitCode=protocolError?3:report.exitCode}catch(e){console.error('结果协议错误：'+e.message);process.exitCode=3}}})();
