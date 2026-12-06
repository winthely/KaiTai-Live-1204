'use strict';
// Count only explicitly owned processes. WebKit XPC helpers cannot be safely attributed here.
const {execFileSync}=require('node:child_process');
function processSnapshot(appPid,stackPid,rootPid){
  const raw=execFileSync('ps',['-axo','pid=,ppid=,pcpu=,rss=,comm='],{encoding:'utf8'});
  const rows=raw.trim().split('\n').map(line=>line.match(/^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/)).filter(Boolean).map(m=>({pid:+m[1],ppid:+m[2],cpuPercent:+m[3],rssKiB:+m[4],command:m[5]}));
  const owned=new Set([rootPid]);let changed=true;
  while(changed){changed=false;for(const r of rows)if(owned.has(r.ppid)&&!owned.has(r.pid)){owned.add(r.pid);changed=true}}
  const keep=r=>({pid:r.pid,cpuPercent:r.cpuPercent,rssKiB:r.rssKiB});
  const app=rows.filter(r=>r.pid===appPid).map(keep),livekit=rows.filter(r=>r.ppid===stackPid&&r.command.endsWith('/livekit-server')).map(keep),chrome=rows.filter(r=>owned.has(r.pid)&&r.command.includes('Google Chrome')).map(keep);
  return {app:app.length?app:null,livekit:livekit.length?livekit:null,chrome:chrome.length?chrome:null,webkit:null,webkitReason:'XPC 子进程未能可靠归属'};
}
async function chromeSnapshot(page){
  return page.evaluate(async()=>{
    const pcs=window.__perfPcs||[],out={pcCount:pcs.length,states:pcs.map(x=>x.connectionState),videoEncoded:null,videoDecoded:null,videoDropped:null,audioBytesReceived:null,audioBytesSent:null,bytesReceived:null,bytesSent:null};
    const add=(k,v)=>{if(Number.isFinite(v))out[k]=(out[k]??0)+v};
    for(const pc of pcs){try{const stats=await pc.getStats();stats.forEach(x=>{
      if(x.type==='transport'){add('bytesReceived',x.bytesReceived);add('bytesSent',x.bytesSent)}
      if(x.type==='inbound-rtp'&&x.kind==='video'){add('videoDecoded',x.framesDecoded);add('videoDropped',x.framesDropped)}
      if(x.type==='outbound-rtp'&&x.kind==='video')add('videoEncoded',x.framesEncoded);
      if(x.type==='inbound-rtp'&&x.kind==='audio')add('audioBytesReceived',x.bytesReceived);
      if(x.type==='outbound-rtp'&&x.kind==='audio')add('audioBytesSent',x.bytesSent);
    })}catch{}}
    return out;
  });
}
module.exports={processSnapshot,chromeSnapshot};
