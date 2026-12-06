'use strict';
// Fault injection is confined to the disposable subprocess and must result in exit 1.
const {spawnSync}=require('node:child_process');
const path=require('node:path');
const {Reporter}=require('../../test-harness/result');
const reporter=new Reporter([{id:'meta.handoff',required:true},{id:'meta.stun_exit',required:true}]);
const child=spawnSync(process.execPath,[path.join(__dirname,'run.js'),'pair_idle'],{
  env:{...process.env,KAITAI_TEST_INJECT_STUN_EXIT:'1'},encoding:'utf8',timeout:180000,maxBuffer:4*1024*1024
});
try{
  if(child.error)throw child.error;
  const report=JSON.parse(child.stdout),handoff=report.results.find(x=>x.id==='native.handoff'),health=report.results.find(x=>x.id==='native.stun_health');
  if(!handoff||!health)throw Error('missing_result');
  if(handoff.status!=='PASS'){
    reporter.record('meta.handoff','BLOCKED','注入前的真实交接未通过');
    reporter.record('meta.stun_exit','BLOCKED','无法隔离验证故障注入');
  }else{
    reporter.record('meta.handoff','PASS');
    reporter.check('meta.stun_exit',health.status==='FAIL'&&child.status===1,{childExit:child.status,healthStatus:health.status});
  }
  const out=reporter.report();console.log(JSON.stringify(out,null,2));process.exitCode=out.exitCode;
}catch(e){
  reporter.remaining('子进程或结果协议错误');
  try{const out=reporter.report();console.log(JSON.stringify(out,null,2));process.exitCode=out.exitCode}catch{process.exitCode=3}
}
