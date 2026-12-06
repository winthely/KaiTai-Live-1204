'use strict';
// Explicit PID attribution only: no assumptions that all WebKit/Chrome processes belong to this test.
const {execFileSync}=require('node:child_process');
const {Reporter}=require('../../test-harness/result');
const groups=['app','webkit','chrome','livekit'];
const scenario=process.argv[2],seconds=Number(process.env.KAITAI_SAMPLE_SECONDS||10);
if(!['A','B','C','D'].includes(scenario)||!Number.isFinite(seconds)||seconds<3||seconds>300){console.error('用法：node sample.js A|B|C|D；KAITAI_SAMPLE_SECONDS 为 3–300');process.exit(3)}
const reporter=new Reporter(groups.map(x=>({id:'perf.'+x,required:true}))),samples=[];
const pids={};for(const group of groups){const raw=process.env['KAITAI_'+group.toUpperCase()+'_PIDS']||'';pids[group]=raw?raw.split(',').map(x=>Number(x.trim())):[];if(pids[group].some(n=>!Number.isInteger(n)||n<2)){console.error('进程 ID 格式无效');process.exit(3)}}
const all=groups.flatMap(x=>pids[x]);if(new Set(all).size!==all.length){console.error('进程 ID 不允许重复分组');process.exit(3)}
const delay=ms=>new Promise(r=>setTimeout(r,ms));
function sample(){return groups.reduce((out,group)=>{if(!pids[group].length){out[group]=null;return out}try{const raw=execFileSync('ps',['-p',pids[group].join(','),'-o','pid=,pcpu=,rss='],{encoding:'utf8'});const values=raw.trim().split('\n').map(line=>line.match(/^\s*(\d+)\s+([\d.]+)\s+(\d+)\s*$/)).filter(Boolean).map(m=>({pid:+m[1],cpuPercent:+m[2],rssKiB:+m[3]}));out[group]=values.length===pids[group].length?values:null}catch{out[group]=null}return out},{})}
(async()=>{try{for(const t of [0,seconds/2,seconds]){if(samples.length)await delay(seconds*500);samples.push({elapsedSeconds:t,at:new Date().toISOString(),processes:sample()})}for(const group of groups){if(!pids[group].length)reporter.record('perf.'+group,'BLOCKED','未提供可确认归属的进程 ID');else if(samples.some(s=>s.processes[group]===null))reporter.record('perf.'+group,'BLOCKED','采样期间进程退出或无法读取');else reporter.record('perf.'+group,'PASS','',{samples:samples.map(s=>s.processes[group])})}const result=reporter.report();console.log(JSON.stringify({...result,metadata:{scenario,durationSeconds:seconds,sampling:'ps 瞬时 CPU 与 RSS；仅包含显式指定的进程；未设性能阈值',timestamps:samples.map(s=>s.at)}},null,2));process.exitCode=result.exitCode}catch{process.exitCode=3}})();
