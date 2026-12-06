'use strict';
// One scenario per process. Synthetic Chrome media; WKWebView is explicitly BLOCKED.
const {spawn,execFileSync}=require('node:child_process'),crypto=require('node:crypto'),path=require('node:path'),net=require('node:net'),dgram=require('node:dgram'),os=require('node:os');
const {Reporter}=require('../test-harness/result'),{chromium}=require('./pw-launch');
const scenario=process.argv[2],seconds=Number(process.env.B3_PERF_SECONDS||10),root=path.resolve(__dirname,'../..');
const plan=[{id:'perf.setup',required:true},{id:'perf.scenario',required:true},{id:'perf.chrome_samples',required:true},{id:'perf.wkwebview_samples',required:true},{id:'perf.cleanup',required:true}],reporter=new Reporter(plan);
const delay=ms=>new Promise(r=>setTimeout(r,ms)),key='perf-'+crypto.randomBytes(8).toString('hex'),secret=crypto.randomBytes(32).toString('hex');
if(!['A','B','C','D'].includes(scenario)||!Number.isFinite(seconds)||seconds<3||seconds>300){console.error('用法：node tools/smoke/watch-b3-performance.js A|B|C|D；B3_PERF_SECONDS 为 3–300');process.exit(3)}
let stack,browser,contexts=[],pages=[],failure='',samples=[];
function token(identity,room,publish){const b=x=>Buffer.from(JSON.stringify(x)).toString('base64url'),now=Math.floor(Date.now()/1000),body=b({iss:key,sub:identity,nbf:now-5,exp:now+120,video:{room,roomJoin:true,canPublish:publish,canSubscribe:true,canPublishSources:publish?['screen_share']:[]}}),head=b({alg:'HS256',typ:'JWT'}),input=head+'.'+body;return input+'.'+crypto.createHmac('sha256',secret).update(input).digest('base64url')}
async function api(pathname,body){let r=await fetch('http://127.0.0.1:17883/api/'+pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});if(!r.ok)throw Error('API '+pathname+' HTTP '+r.status);return r.json()}
async function setup(){
 for(const port of [17880,17883,39108])await new Promise((ok,no)=>{const s=net.createServer();s.once('error',no);s.listen(port,'127.0.0.1',()=>s.close(ok))});
 await new Promise((ok,no)=>{const s=dgram.createSocket('udp4');s.once('error',no);s.bind(17900,'127.0.0.1',()=>s.close(ok))});
 stack=spawn('python3',[path.join(root,'tools/poc/share-room-three/stack-loopback.py')],{env:{...process.env,POC_LIVEKIT_KEY:key,POC_LIVEKIT_SECRET:secret,WATCH_TEST_LOG:'/dev/null',PYTHONDONTWRITEBYTECODE:'1'},stdio:'ignore'});
 for(let i=0;i<100;i++){if(stack.exitCode!==null)throw Error('隔离服务退出');try{if((await fetch('http://127.0.0.1:17883/healthz',{signal:AbortSignal.timeout(500)})).ok)break}catch{}if(i===99)throw Error('隔离服务未就绪');await delay(150)}
 const host=await api('create',{name:'perf-host',password:'perf-local'}),guest=await api('join',{code:host.code,name:'perf-guest',password:'perf-local'});
 browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required']});
 for(const info of [host,guest]){const ctx=await browser.newContext();contexts.push(ctx);await ctx.route('**/*',r=>new URL(r.request().url()).hostname==='127.0.0.1'?r.continue():r.abort());await ctx.addInitScript(info=>{
  let context=info;window.webkit={messageHandlers:{iptv:{postMessage:async body=>{if(body.op==='consume-session'){const value=context;context=null;return value}return {ok:true}}}}};
  window.__perfPCs=[];const Base=window.RTCPeerConnection;window.RTCPeerConnection=function(...args){const p=new Base(...args);window.__perfPCs.push(p);return p};window.RTCPeerConnection.prototype=Base.prototype;
  navigator.mediaDevices.getDisplayMedia=async()=>{const c=document.createElement('canvas');c.width=640;c.height=360;let n=0;const timer=setInterval(()=>{const x=c.getContext('2d');x.fillStyle='hsl('+(++n%360)+',80%,50%)';x.fillRect(0,0,c.width,c.height)},100);const stream=c.captureStream(10);stream.getVideoTracks()[0].addEventListener('ended',()=>clearInterval(timer));return stream};
 },info);const p=await ctx.newPage();pages.push(p);await p.goto('http://127.0.0.1:39108/meeting.html');await p.waitForFunction(()=>window.__meet?.state().main==='connected',null,{timeout:20000});}
}
async function startScenario(){const [host,guest]=pages;
 if(scenario==='B'){const name='perf-'+crypto.randomBytes(12).toString('hex');for(let i=0;i<2;i++){const grant=token('perf-'+i,name,i===0);await pages[i].evaluate(async token=>{window.__perfRoom=new LivekitClient.Room();await __perfRoom.connect('ws://127.0.0.1:17880',token)},grant)}return}
 if(scenario==='D'){for(const p of pages){await p.click('#bMic');await p.click('#bCam')}await delay(1500)}
 if(scenario==='C'||scenario==='D'){await host.click('#bShare');await host.click('#sharePop [data-k="desk"]');await host.waitForFunction(()=>__meet.state().screenOn,null,{timeout:20000});await guest.waitForSelector('#bViewShare:not([hidden])',{timeout:15000});await guest.click('#bViewShare');await guest.waitForFunction(()=>document.querySelector('#shareSurface video')?.videoWidth>0,null,{timeout:15000})}
}
function processes(){const raw=execFileSync('ps',['-A','-c','-o','pid=,ppid=,pcpu=,rss=,comm='],{encoding:'utf8'}),rows=raw.split('\n').map(x=>x.match(/^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/)).filter(Boolean).map(m=>({pid:+m[1],ppid:+m[2],cpuPercent:+m[3],rssKiB:+m[4],name:m[5]}));
 const children=new Set([process.pid]);let changed=true;while(changed){changed=false;for(const row of rows)if(children.has(row.ppid)&&!children.has(row.pid)){children.add(row.pid);changed=true}}
 const own=rows.filter(r=>children.has(r.pid));const chrome=own.filter(r=>/Google Chrome|Chromium/i.test(r.name)),livekit=own.filter(r=>/livekit-server/i.test(r.name));
 const total=a=>({processes:a.length,cpuPercent:a.reduce((n,r)=>n+r.cpuPercent,0),rssKiB:a.reduce((n,r)=>n+r.rssKiB,0)});return {chrome:total(chrome),livekit:total(livekit),wkwebview:null};}
async function browserStats(page){return page.evaluate(async()=>{const sum={pcCount:__perfPCs.length,pcStates:__perfPCs.map(p=>p.connectionState),bytesSent:null,bytesReceived:null,framesEncoded:null,framesDecoded:null,framesDropped:null,packetsLost:null};const add=(k,v)=>{if(Number.isFinite(v))sum[k]=(sum[k]??0)+v};for(const pc of __perfPCs){let report;try{report=await pc.getStats()}catch{continue}report.forEach(x=>{if(x.type==='transport'){add('bytesSent',x.bytesSent);add('bytesReceived',x.bytesReceived)}if(x.type==='outbound-rtp'&&!x.isRemote)add('framesEncoded',x.framesEncoded);if(x.type==='inbound-rtp'&&!x.isRemote){add('framesDecoded',x.framesDecoded);add('framesDropped',x.framesDropped);add('packetsLost',x.packetsLost)}})}return sum})}
(async()=>{let setupDone=false;try{try{await setup();setupDone=true;reporter.record('perf.setup','PASS')}catch(e){failure=e.message;reporter.record('perf.setup','BLOCKED',failure);throw e}
 try{await startScenario();reporter.record('perf.scenario','PASS')}catch(e){failure=e.message;reporter.record('perf.scenario','FAIL',failure);throw e}
 for(const fraction of [0,0.5,1]){const target=Math.round(seconds*1000*fraction);if(samples.length)await delay(target-Math.round(seconds*1000*[0,0.5][samples.length-1]));samples.push({offsetMs:target,processes:processes(),clients:await Promise.all(pages.map(browserStats))})}
 if(samples.some(x=>!x.processes.chrome.processes||!x.processes.livekit.processes))throw Error('未能归属 Chrome 或 LiveKit 测试进程');
 if((scenario==='C'||scenario==='D')&&!samples.at(-1).clients.some(x=>x.framesDecoded>0))throw Error('共享接收帧没有启动，不能作为性能样本');
 reporter.record('perf.chrome_samples','PASS','',{samples});
 reporter.record('perf.wkwebview_samples','BLOCKED','本工具没有启动真实 macOS App 或 WKWebView；不能用 Chrome 数据替代');
 }catch(e){console.error('采样未完成: '+e.message);reporter.remaining(failure||e.message,['perf.cleanup'])}
 finally{let ok=true;try{for(const c of contexts)await c.close();if(browser)await browser.close();if(stack&&stack.exitCode===null&&stack.signalCode===null){const done=new Promise(r=>stack.once('exit',r));stack.kill('SIGINT');await Promise.race([done,delay(8000).then(()=>{throw Error('服务未退出')})])}}catch(e){ok=false;console.error('清理失败: '+e.message)}reporter.check('perf.cleanup',ok);try{let r=reporter.report();console.log(JSON.stringify({...r,metadata:{scenario,durationSeconds:seconds,platform:os.platform(),architecture:os.arch(),hostRelease:os.release(),media:'synthetic Canvas and fake camera/microphone',sampling:'3 points; ps instantaneous CPU/RSS; WebRTC transport counters; no performance threshold'}},null,2));process.exitCode=r.exitCode}catch(e){console.error('结果协议错误: '+e.message);process.exitCode=3}}
})();
