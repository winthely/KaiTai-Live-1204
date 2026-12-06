/* Local-only diagnostic adapter; standard WebRTC and public LiveKit Room API. */
(() => {
  const client = new URL(location.href).searchParams.get('client');
  const rooms = new Map(), pcs = [], Base = window.RTCPeerConnection;
  let currentRoom = null, nextPC = 1, activeAction = null;
  const allowed = (v, list) => list.includes(v) ? v : 'unknown';
  const addressClass = v => {
    v = String(v || '');
    return v === '::1' || v.startsWith('127.') ? 'loopback' : v.endsWith('.local') ? 'mdns' : v.includes(':') ? 'ipv6' : v ? 'ipv4' : 'unknown';
  };
  function candidate(candidate) {
    const fields = String(candidate?.candidate || '').split(' ');
    return {type: allowed((/ typ ([a-z]+)/.exec(candidate?.candidate || '') || [])[1], ['host','srflx','prflx','relay']),
      protocol: allowed((fields[2] || '').toLowerCase(), ['udp','tcp']), addressClass: addressClass(fields[4]),
      component: allowed(fields[1], ['1','2']), mid: /^[a-zA-Z0-9_-]{1,20}$/.test(candidate?.sdpMid || '') ? candidate.sdpMid : ''};
  }
  function sdpSummary(sdp) {
    const lines=String(sdp||'').split('\n').map(x=>x.trim());
    return {media:lines.filter(x=>x.startsWith('m=')).map(x=>allowed(x.slice(2).split(' ')[0],['audio','video','application'])),
      setup:lines.filter(x=>x.startsWith('a=setup:')).map(x=>allowed(x.slice(8),['active','passive','actpass','holdconn'])),
      direction:lines.filter(x=>['a=sendrecv','a=sendonly','a=recvonly','a=inactive'].includes(x)).map(x=>x.slice(2)),
      bundle:lines.some(x=>x.startsWith('a=group:BUNDLE')), iceLite:lines.includes('a=ice-lite'),
      fingerprint:lines.some(x=>x.startsWith('a=fingerprint:')), candidates:lines.filter(x=>x.startsWith('a=candidate:')).length};
  }
  window.RTCPeerConnection = function(config, ...rest) {
    const pc = new Base({...config, iceServers:[{urls:'stun:127.0.0.1:17901'}]}, ...rest);
    const info = {id: client + '-pc-' + nextPC++, room: currentRoom, createdAt: Date.now(),
      role: 'unknown', events: [], local: [], remote: [], samples: [], pc};
    pcs.push(info);
    const state = event => {
      if (info.events.length < 100) info.events.push({event, at: Date.now(), signaling:pc.signalingState,
        gathering:pc.iceGatheringState, ice:pc.iceConnectionState, connection:pc.connectionState});
    };
    for (const name of ['signalingstatechange','icegatheringstatechange','iceconnectionstatechange','connectionstatechange'])
      pc.addEventListener(name, () => state(name));
    pc.addEventListener('icecandidate', e => { if (e.candidate && info.local.length < 50) info.local.push(candidate(e.candidate)); });
    pc.addEventListener('icecandidateerror', e => { if (info.events.length < 100) info.events.push({event:'icecandidateerror', at:Date.now(), code:Number(e.errorCode)||0}); });
    for (const method of ['setLocalDescription','setRemoteDescription','addIceCandidate']) {
      const original = pc[method].bind(pc);
      pc[method] = async value => {
        const record = {event:method, at:Date.now(), type:allowed(value?.type, ['offer','answer','pranswer','rollback'])};
        if (method !== 'addIceCandidate' && value?.sdp) record.sdp = sdpSummary(value.sdp);
        if (method === 'setLocalDescription' && value?.type === 'offer') info.role = 'client-offer';
        if (method === 'setRemoteDescription' && value?.type === 'offer') info.role = 'server-offer';
        if (method === 'addIceCandidate' && value) { record.candidate = candidate(value); info.remote.push(record.candidate); }
        if (info.events.length < 100) info.events.push(record);
        try { const result = await original(value); record.result = 'ok'; return result; }
        catch (e) { record.result = 'error'; record.errorName = allowed(e?.name, ['InvalidStateError','OperationError','TypeError']); throw e; }
      };
    }
    state('created');
    return pc;
  };
  window.RTCPeerConnection.prototype = Base.prototype;
  async function snapshot() {
    for (const info of pcs) {
      if (info.pc.connectionState === 'closed') continue;
      try {
        const report = await info.pc.getStats(), candidates = [], pairs = [], transports = [], video = [];
        report.forEach(r => {
          if (['local-candidate','remote-candidate'].includes(r.type)) candidates.push({id:r.id, kind:r.type,
            type:allowed(r.candidateType,['host','srflx','prflx','relay']), protocol:allowed(r.protocol,['udp','tcp']), addressClass:addressClass(r.address || r.ip)});
          if (r.type === 'candidate-pair') pairs.push({id:r.id, localId:r.localCandidateId || '', remoteId:r.remoteCandidateId || '',
            state:allowed(r.state,['frozen','waiting','in-progress','failed','succeeded']), nominated:!!r.nominated});
          if (r.type === 'transport') transports.push({dtls:allowed(r.dtlsState,['new','connecting','connected','closed','failed']), selectedPairId:r.selectedCandidatePairId || ''});
          if (['inbound-rtp','outbound-rtp'].includes(r.type) && r.kind === 'video') video.push({kind:r.type,framesEncoded:r.framesEncoded ?? null,framesDecoded:r.framesDecoded ?? null,bytesReceived:r.bytesReceived ?? null,bytesSent:r.bytesSent ?? null});
        });
        const conf = info.pc.getConfiguration(), servers = conf.iceServers || [];
        info.samples.push({at:Date.now(), signaling:info.pc.signalingState, gathering:info.pc.iceGatheringState,
          ice:info.pc.iceConnectionState, connection:info.pc.connectionState, candidates, pairs, transports, video,
          serverCount:servers.length, localStunOnly:servers.length > 0 && servers.every(s => (Array.isArray(s.urls)?s.urls:[s.urls]).every(u => u === 'stun:127.0.0.1:17901'))});
        if (info.samples.length > 20) info.samples.shift();
      } catch (_) {}
    }
  }
  const result = () => ({client, pcs:pcs.map(({pc,...x}) => x), rooms:[...rooms].map(([key,r]) => ({key, name:r.name || '', sid:r.sid || '', participantSid:r.localParticipant?.sid || '', state:r.state,
    remote:[...r.remoteParticipants.values()].flatMap(p=>[...p.trackPublications.values()].map(pub=>({participantSid:p.sid || '',trackSid:pub.trackSid || '',source:pub.source || '',subscribed:!!pub.isSubscribed})))}))});
  async function command(cmd) {
    if (cmd.op === 'connect') {
      if (currentRoom !== null) throw new Error('overlapping_room_connect');
      const r = new LivekitClient.Room({adaptiveStream:false,dynacast:false}); rooms.set(cmd.room,r); currentRoom = cmd.room;
      try { await r.connect('ws://127.0.0.1:17880',cmd.token,{rtcConfig:{iceServers:[{urls:'stun:127.0.0.1:17901'}]}}); }
      finally { currentRoom = null; }
      return;
    }
    if (cmd.op === 'publish') {
      const r = rooms.get(cmd.room); if (!r) throw new Error('missing_room');
      const canvas = document.createElement('canvas'); canvas.width=320; canvas.height=180;
      let frame=0; window.__iceDraw = setInterval(() => { const c=canvas.getContext('2d'); c.fillStyle='hsl('+(frame++%360)+',80%,50%)'; c.fillRect(0,0,320,180); },100);
      const stream=canvas.captureStream(10); window.__iceStream=stream; currentRoom=cmd.room;
      try { await r.localParticipant.publishTrack(stream.getVideoTracks()[0],{source:LivekitClient.Track.Source.ScreenShare}); }
      finally { currentRoom=null; }
      return;
    }
    if (cmd.op === 'snapshot') { await snapshot(); return; }
    if (cmd.op === 'open-window') { if (!window.webkit?.messageHandlers?.testOpen) throw new Error('missing_test_bridge'); window.webkit.messageHandlers.testOpen.postMessage('open'); return; }
    if (cmd.op === 'close') { if(window.__iceDraw)clearInterval(window.__iceDraw); window.__iceStream?.getTracks().forEach(t=>t.stop()); for (const r of rooms.values()) await r.disconnect(); return; }
    throw new Error('unknown_action');
  }
  setInterval(async () => {
    try { await snapshot(); await fetch('/telemetry',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(result())}); } catch (_) {}
  },1000);
  async function poll() {
    if (activeAction) return;
    try {
      const res=await fetch('/next?client='+client), cmd=await res.json();
      if (cmd?.id) {
        activeAction=cmd.id; let status='PASS', error='';
        try { await command(cmd); } catch(e) { status='FAIL'; error=allowed(e?.name,['ConnectionError','Error','TypeError','NotAllowedError']); }
        await snapshot();
        await fetch('/result',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:cmd.id,status,error,diagnostics:result()})});
        activeAction=null;
      }
    } catch (_) { activeAction=null; }
  }
  setInterval(poll,250);
  fetch('/ready?client='+client).catch(()=>{});
})();
