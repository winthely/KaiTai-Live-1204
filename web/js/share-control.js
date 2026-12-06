/* Independent Share Room controller. The embedding page owns Main Room and UI. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.KaiTaiShareControl = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  class ShareError extends Error {
    constructor(message, code, status) {
      super(message);
      this.name = 'ShareError';
      this.code = code;
      if (status !== undefined) this.status = status;
    }
  }
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const same = (a, b) => !!a && !!b && a.generation === b.generation &&
    a.version === b.version && a.share_room_id === b.share_room_id && a.owner_member_id === b.owner_member_id;
  const older = (a, b) => !!a && !!b && (a.generation < b.generation ||
    (a.generation === b.generation && a.version < b.version));
  const stateIs = (state, status) => state && state.status === status;

  class ShareController {
    constructor(options) {
      if (!options || !options.code || !options.sessionCredential || !options.memberId ||
          !options.mainRoom || !options.sdk || typeof options.sdk.Room !== 'function') {
        throw new ShareError('缺少共享控制所需的成员会话或主会议连接', 'CONFIG');
      }
      this.code = options.code;
      this.credential = options.sessionCredential;
      this.memberId = options.memberId;
      this.mainRoom = options.mainRoom;
      this.sdk = options.sdk;
      this.base = (options.apiBase || '').replace(/\/$/, '');
      this.fetch = options.fetch || globalThis.fetch.bind(globalThis);
      this.capture = options.capture || (() => navigator.mediaDevices.getDisplayMedia({video: true, audio: false}));
      this.container = options.container || null;
      this.onState = typeof options.onState === 'function' ? options.onState : () => {};
      this.onError = typeof options.onError === 'function' ? options.onError : () => {};
      this.onPending = typeof options.onPending === 'function' ? options.onPending : () => {};
      this.onReleaseStatus = typeof options.onReleaseStatus === 'function' ? options.onReleaseStatus : () => {};
      this.retryStop = options.retryStop === true;
      this.pendingRelease = null;
      this.pollMs = options.pollMs || 3000;
      this.requestMs = options.requestMs || 5000;
      this.freshnessMs = options.freshnessMs || (this.pollMs + this.requestMs);
      this.stopWaitMs = options.stopWaitMs || 15000;
      this.room = null;
      this.roomLease = null;
      this.role = null;
      this.authority = null;
      this.localStream = null;
      this.localTrack = null;
      this.elements = new Map();
      this.pendingTracks = new Map();
      this.verifiedRoom = null;
      this.closing = Promise.resolve();
      this.connectAttempt = null;
      this.epoch = 0;
      this.queryId = 0;
      this.starting = null;
      this.stopping = null;
      this.monitorTimer = null;
      this.monitorEpoch = 0;
      this.freshnessTimer = null;
      this.freshUntil = 0;
      this.closed = false;
      // Only fixed event names and explicitly selected, bounded identifiers are retained.
      // Never retain request bodies, credentials, tokens, URLs or error messages.
      this.diagnostics = [];
    }

    diagnostic(event, lease, trackSid, error, stage) {
      const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
      const codes = ['CONFIG','PROTOCOL','NETWORK','API','CANCELLED','STALE','STALE_STATE','BUSY',
        'CLOSED','CAPTURE','DISCONNECTED','AUTHORITY_EXPIRED','ROOM_MISMATCH','CLOSE_TIMEOUT','STOP_TIMEOUT','NOT_ACTIVE'];
      const state = this.room && this.room.state;
      const entry = { at: Date.now(), event, stage: stage || null,
        generation: lease && Number.isSafeInteger(lease.generation) ? lease.generation : null,
        share_room_id: id(lease && lease.share_room_id), owner_member_id: id(lease && lease.owner_member_id),
        room_state: ['connected','connecting','disconnected','reconnecting','signalReconnecting'].includes(state) ? state : null,
        track_sid: id(trackSid), error_type: error ? (codes.includes(error.code) ? error.code : 'OTHER') : null };
      this.diagnostics.push(entry);
      if (this.diagnostics.length > 100) this.diagnostics.shift();
    }

    async request(path, body, credential = this.credential) {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), this.requestMs);
      try {
        const response = await this.fetch(this.base + path, {
          method: body ? 'POST' : 'GET',
          headers: { Authorization: 'Bearer ' + credential, ...(body ? {'Content-Type': 'application/json'} : {}) },
          ...(body ? {body: JSON.stringify(body)} : {}), signal: abort.signal
        });
        let value;
        try { value = await response.json(); } catch (_) { throw new ShareError('房间服务响应格式错误', 'PROTOCOL', response.status); }
        if (!response.ok) throw new ShareError(typeof value.error === 'string' ? value.error : '房间服务请求失败', 'API', response.status);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ShareError('房间服务响应格式错误', 'PROTOCOL');
        return value;
      } catch (error) {
        if (error instanceof ShareError) throw error;
        throw new ShareError(error && error.name === 'AbortError' ? '房间服务请求超时' : '房间服务不可用', 'NETWORK');
      } finally { clearTimeout(timer); }
    }

    validateState(value) {
      const states = ['IDLE', 'RESERVED', 'AUTHORIZING', 'PUBLISHING', 'ACTIVE', 'RELEASING', 'UNAVAILABLE'];
      if (!value || !states.includes(value.status) || !Number.isSafeInteger(value.generation) || value.generation < 0 ||
          !Number.isSafeInteger(value.version) || value.version < 0 ||
          (value.meeting_id !== undefined && value.meeting_id !== this.code) ||
          (value.status !== 'IDLE' && (value.generation === 0 || value.version === 0 ||
           typeof value.share_room_id !== 'string' || !value.share_room_id ||
           typeof value.owner_member_id !== 'string' || !value.owner_member_id))) {
        throw new ShareError('共享状态格式错误', 'PROTOCOL');
      }
      return value;
    }

    args(lease) { return {code: this.code, generation: lease.generation, version: lease.version}; }
    async readState() { return this.validateState(await this.request('/api/share/state?code=' + encodeURIComponent(this.code))); }
    clearElements() {
      for (const [element, track] of this.elements) {
        try { if (track && typeof track.detach === 'function') track.detach(element); } catch (_) {}
        if (typeof element.remove === 'function') element.remove();
        else if (element.parentNode) element.parentNode.removeChild(element);
      }
      this.elements.clear();
      this.pendingTracks.clear();
    }
    stopCapture() {
      const stream = this.localStream;
      this.localStream = null;
      this.localTrack = null;
      if (stream && typeof stream.getTracks === 'function') for (const track of stream.getTracks()) track.stop();
    }
    clearFreshness() {
      if (this.freshnessTimer) clearTimeout(this.freshnessTimer);
      this.freshnessTimer = null;
      this.freshUntil = 0;
    }
    renewFreshness(state) {
      this.clearFreshness();
      if (!stateIs(state, 'ACTIVE') || !this.room || !same(state, this.roomLease)) return;
      const room = this.room;
      const deadline = Date.now() + this.freshnessMs;
      this.freshUntil = deadline;
      this.freshnessTimer = setTimeout(() => {
        if (this.room === room && this.freshUntil === deadline && Date.now() >= deadline)
          this.failClosed(new ShareError('共享状态确认已超时', 'AUTHORITY_EXPIRED')).catch(() => {});
      }, this.freshnessMs);
    }
    async closeRoom() {
      const room = this.room;
      const attempt = this.connectAttempt && this.connectAttempt.room === room ? this.connectAttempt.promise : null;
      this.room = null;
      this.roomLease = null;
      this.role = null;
      this.verifiedRoom = null;
      this.clearFreshness();
      this.clearElements();
      const closing = this.closing.then(async () => {
        if (!room) return;
        await room.disconnect();
        if (attempt) {
          let timer;
          try {
            await Promise.race([attempt.catch(() => {}), new Promise((_, reject) => {
              timer = setTimeout(() => reject(new ShareError('旧共享连接尚未结束', 'CLOSE_TIMEOUT')), this.requestMs);
            })]);
          } finally { clearTimeout(timer); }
          await room.disconnect();
        }
      });
      this.closing = closing;
      await closing;
    }
    async failClosed(error) {
      this.diagnostic('failure', this.roomLease || this.authority, this.localTrack && this.localTrack.sid, error, 'fail_closed');
      ++this.epoch;
      ++this.queryId;
      this.authority = null;
      this.stopCapture();
      this.clearElements();
      try { await this.closeRoom(); } catch (closeError) { this.onError(closeError); }
      if (error) this.onError(error);
    }
    async reconcileDisconnect(room, lease, epoch) {
      if (room !== this.room || epoch !== this.epoch || this.closed) return;
      const recoveryEpoch = ++this.epoch;
      ++this.queryId;
      this.stopMonitoring();
      this.authority = null;
      this.stopCapture();
      this.clearElements();
      this.onPending(true);
      let lastQuery = null;
      try {
        await this.closeRoom();
        for (let attempt = 0; attempt < 3; attempt++) {
          const query = lastQuery = ++this.queryId;
          const state = await this.readState();
          if (this.closed || recoveryEpoch !== this.epoch || query !== this.queryId) return;
          if (older(state, lease)) throw new ShareError('房间服务返回了倒退的共享状态', 'STALE_STATE');
          if (!stateIs(state, 'ACTIVE') || !same(state, lease)) {
            this.authority = state;
            this.onPending(false);
            this.onState(state);
            return;
          }
          if (attempt < 2) await pause(1000);
        }
        if (!this.closed && recoveryEpoch === this.epoch) {
          this.onPending(false);
          await this.failClosed(new ShareError('共享连接已断开', 'DISCONNECTED'));
        }
      } catch (error) {
        if (!this.closed && recoveryEpoch === this.epoch && (lastQuery === null || lastQuery === this.queryId)) {
          this.diagnostic('failure', lease, null, error, 'reconcile');
          this.onError(new ShareError('共享状态待确认', 'STATE_PENDING'));
        }
      } finally {
        if (!this.closed && recoveryEpoch === this.epoch) this.startMonitoring();
      }
    }
    observe(track, publication, room, lease, epoch) {
      if (!track || !publication || publication.source !== 'screen_share' || room !== this.room || epoch !== this.epoch) return;
      this.pendingTracks.set(track, publication);
      this.diagnostic('subscribed', lease, publication.trackSid || track.sid, null, 'viewer');
      this.renderPending(room, lease, epoch);
    }
    renderPending(room, lease, epoch) {
      if (!this.container || room !== this.room || this.verifiedRoom !== room || epoch !== this.epoch ||
          !stateIs(this.authority, 'ACTIVE') || !same(this.authority, lease)) return;
      if (!this.freshUntil || Date.now() >= this.freshUntil)
        throw new ShareError('共享状态确认已超时', 'AUTHORITY_EXPIRED');
      for (const [track] of this.pendingTracks) {
        if ([...this.elements.values()].includes(track)) continue;
        const element = track.attach();
        element.autoplay = true;
        element.playsInline = true;
        element.muted = true;
        element.dataset.shareGeneration = String(lease.generation);
        element.dataset.shareRoom = lease.share_room_id;
        this.container.appendChild(element);
        this.elements.set(element, track);
      }
    }
    async connectRoom(lease, credentials, role, epoch) {
      await this.closeRoom();
      if (epoch !== this.epoch || this.closed) throw new ShareError('共享操作已取消', 'CANCELLED');
      if (!credentials || typeof credentials.token !== 'string' || !credentials.token ||
          typeof credentials.wsUrl !== 'string' || !credentials.wsUrl) throw new ShareError('共享凭证格式错误', 'PROTOCOL');
      const room = new this.sdk.Room();
      if (room === this.mainRoom) throw new ShareError('共享连接不能使用主会议连接', 'CONFIG');
      this.room = room;
      this.roomLease = lease;
      this.role = role;
      this.diagnostic('connecting', lease, null, null, role);
      room.on('trackSubscribed', (track, publication) => {
        try { this.observe(track, publication, room, lease, epoch); }
        catch (error) { this.failClosed(error).catch(() => {}); }
      });
      room.on('trackUnsubscribed', track => {
        if (room !== this.room || epoch !== this.epoch) return;
        this.pendingTracks.delete(track);
        for (const [element, existing] of this.elements) if (existing === track) {
          try { if (typeof track.detach === 'function') track.detach(element); } catch (_) {}
          if (typeof element.remove === 'function') element.remove();
          this.elements.delete(element);
        }
      });
      room.on('disconnected', () => {
        if (room !== this.room || epoch !== this.epoch) return;
        this.diagnostic('disconnected', lease, null, null, role);
        this.reconcileDisconnect(room, lease, epoch).catch(() => {});
      });
      const pending = Promise.resolve().then(() => room.connect(credentials.wsUrl, credentials.token));
      this.connectAttempt = {room, promise: pending};
      try { await pending; } catch (error) {
        this.diagnostic('failure', lease, null, error, 'connect');
        throw error;
      } finally {
        if (this.connectAttempt && this.connectAttempt.room === room) this.connectAttempt = null;
      }
      if (room !== this.room || epoch !== this.epoch || this.closed) {
        await room.disconnect();
        throw new ShareError('共享操作已取消', 'CANCELLED');
      }
      if (room.name !== lease.share_room_id) throw new ShareError('共享连接的房间与当前代次不一致', 'ROOM_MISMATCH');
      this.diagnostic('connected', lease, null, null, role);
      return room;
    }

    // A notification is only a reason to reread the authority; its payload is ignored.
    notify() { return this.refresh(); }
    async refresh() {
      if (this.closed) throw new ShareError('共享控制器已关闭', 'CLOSED');
      const id = ++this.queryId;
      let state;
      try { state = await this.readState(); }
      catch (error) {
        if (id === this.queryId) await this.failClosed(error);
        throw error;
      }
      if (id !== this.queryId || this.closed) return null;
      const old = this.authority;
      if (older(state, old) || older(state, this.pendingRelease)) {
        const error = new ShareError('房间服务返回了倒退的共享状态', 'STALE_STATE');
        await this.failClosed(error);
        throw error;
      }
      if (this.room && (!stateIs(state, 'ACTIVE') || !same(state, this.roomLease))) {
        // Publisher is allowed to be in PUBLISHING while creating this same lease.
        if (!(this.role === 'publisher' && stateIs(state, 'PUBLISHING') && same(state, this.roomLease))) {
          ++this.epoch;
          this.stopCapture();
          await this.closeRoom();
          if (id !== this.queryId || this.closed) return null;
        }
      }
      this.authority = state;
      this.onPending(false);
      if (this.pendingRelease && (state.status === 'IDLE' || !same(state, this.pendingRelease))) {
        this.pendingRelease = null;
        this.onReleaseStatus('IDLE');
      }
      this.renewFreshness(state);
      if (!old || old.status !== state.status || old.generation !== state.generation ||
          old.version !== state.version || old.share_room_id !== state.share_room_id ||
          old.owner_member_id !== state.owner_member_id) this.onState(state);
      if (stateIs(state, 'ACTIVE') && this.role === 'viewer' && this.room && same(state, this.roomLease)) {
        try { this.renderPending(this.room, this.roomLease, this.epoch); }
        catch (error) { await this.failClosed(error); throw error; }
      }
      return state;
    }
    startMonitoring() {
      if (this.closed || this.monitorTimer) return;
      const epoch = ++this.monitorEpoch;
      const tick = async () => {
        if (this.closed || !this.monitorTimer || epoch !== this.monitorEpoch) return;
        try { await this.refresh(); } catch (_) { /* failClosed reports the error */ }
        if (!this.closed && this.monitorTimer && epoch === this.monitorEpoch) this.monitorTimer = setTimeout(tick, this.pollMs);
      };
      this.monitorTimer = setTimeout(tick, this.pollMs);
    }
    stopMonitoring() { ++this.monitorEpoch; if (this.monitorTimer) clearTimeout(this.monitorTimer); this.monitorTimer = null; }

    async view() {
      if (this.starting || this.stopping || this.role === 'publisher')
        throw new ShareError('共享操作正在进行', 'BUSY');
      const state = await this.refresh();
      if (!stateIs(state, 'ACTIVE')) throw new ShareError('当前没有可观看的共享', 'NOT_ACTIVE');
      if (this.role === 'viewer' && this.room && same(state, this.roomLease)) return state;
      const epoch = ++this.epoch;
      try {
        const token = await this.request('/api/share/viewer-token', this.args(state));
        if (epoch !== this.epoch) throw new ShareError('共享代次已变化', 'CANCELLED');
        const room = await this.connectRoom(state, token, 'viewer', epoch);
        const verified = await this.refresh();
        if (!stateIs(verified, 'ACTIVE') || !same(state, verified) || room !== this.room || epoch !== this.epoch)
          throw new ShareError('共享代次已变化', 'STALE');
        this.verifiedRoom = room;
        this.renderPending(room, state, epoch);
        this.startMonitoring();
        return verified;
      } catch (error) {
        if (epoch === this.epoch) await this.failClosed(error);
        throw error;
      }
    }

    startShare() {
      if (this.closed) return Promise.reject(new ShareError('共享控制器已关闭', 'CLOSED'));
      if (this.starting) return this.starting;
      if (this.stopping || this.pendingRelease || this.role === 'publisher') return Promise.reject(new ShareError('共享操作正在进行', 'BUSY'));
      const epoch = ++this.epoch;
      const credential = this.credential;
      const run = async () => {
        let lease = null;
        try {
          const claimed = await this.request('/api/share/claim', {code: this.code});
          lease = this.validateState(claimed);
          this.diagnostic('claimed', lease, null, null, 'claim');
          if (lease.status !== 'RESERVED' || lease.owner_member_id !== this.memberId) throw new ShareError('共享申请响应无效', 'PROTOCOL');
          if (epoch !== this.epoch || this.closed) throw new ShareError('共享操作已取消', 'CANCELLED');
          const token = await this.request('/api/share/publisher-token', this.args(lease));
          if (epoch !== this.epoch || this.closed) throw new ShareError('共享操作已取消', 'CANCELLED');
          const room = await this.connectRoom(lease, token, 'publisher', epoch);
          const stream = await this.capture();
          if (epoch !== this.epoch || room !== this.room || this.closed) {
            for (const track of stream.getTracks()) track.stop();
            throw new ShareError('共享操作已取消', 'CANCELLED');
          }
          this.localStream = stream;
          const tracks = stream.getVideoTracks();
          if (!tracks[0]) throw new ShareError('屏幕采集没有视频轨道', 'CAPTURE');
          this.localTrack = tracks[0];
          const stopOnEnded = () => { if (epoch === this.epoch && this.room === room) this.stop().catch(e => this.onError(e)); };
          this.localTrack.addEventListener('ended', stopOnEnded, {once: true});
          const publication = await room.localParticipant.publishTrack(this.localTrack, {source: 'screen_share'});
          this.diagnostic('published', lease, publication && publication.trackSid, null, 'publish');
          if (epoch !== this.epoch || room !== this.room || this.closed) throw new ShareError('共享操作已取消', 'CANCELLED');
          if (!publication || !publication.trackSid || !room.localParticipant.sid) throw new ShareError('共享轨道标识缺失', 'PROTOCOL');
          const active = this.validateState(await this.request('/api/share/confirm', {
            ...this.args(lease), participantSid: room.localParticipant.sid, trackSid: publication.trackSid
          }));
          if (epoch !== this.epoch || room !== this.room || !stateIs(active, 'ACTIVE') || !same(active, lease))
            throw new ShareError('共享代次已变化', 'STALE');
          ++this.queryId;
          this.authority = active;
          this.diagnostic('active', active, publication.trackSid, null, 'confirm');
          this.renewFreshness(active);
          this.onState(active);
          this.startMonitoring();
          return active;
        } catch (error) {
          this.diagnostic('failure', lease, null, error, 'publish');
          if (epoch === this.epoch) await this.failClosed(error);
          if (lease) {
            try { await this.request('/api/share/stop', this.args(lease), credential); }
            catch (stopError) { this.onError(stopError); }
          }
          throw error;
        }
      };
      this.starting = run().finally(() => { this.starting = null; });
      return this.starting;
    }

    stop() {
      if (this.stopping) return this.stopping;
      if (!this.closed && this.retryStop && this.role === 'publisher' && this.roomLease) return this.stopWithRetry();
      const lease = this.roomLease;
      const role = this.role;
      ++this.epoch;
      ++this.queryId;
      this.stopMonitoring();
      this.clearFreshness();
      this.stopCapture();
      this.clearElements();
      const run = async () => {
        let failure = null;
        try {
          if (role === 'publisher' && lease) {
            await this.request('/api/share/stop', this.args(lease));
            const deadline = Date.now() + this.stopWaitMs;
            while (true) {
              const state = await this.readState();
              if (state.status === 'IDLE' || !same(state, lease)) { this.authority = state; this.onState(state); break; }
              if (Date.now() >= deadline) throw new ShareError('共享停止尚未得到服务端确认', 'STOP_TIMEOUT');
              await pause(Math.min(this.pollMs, Math.max(0, deadline - Date.now())));
            }
          }
        } catch (error) { failure = error; this.authority = null; this.onError(error); }
        finally {
          try { await this.closeRoom(); } catch (error) { if (!failure) failure = error; this.onError(error); }
          this.diagnostic(failure ? 'cleanup_failed' : 'cleanup_complete', lease, null, failure, 'stop');
        }
        if (failure) throw failure;
      };
      this.stopping = run().finally(() => { this.stopping = null; });
      return this.stopping;
    }
    stopWithRetry() {
      const lease = this.roomLease;
      const epoch = ++this.epoch;
      ++this.queryId;
      this.pendingRelease = lease;
      this.stopMonitoring();
      this.clearFreshness();
      this.stopCapture();
      this.clearElements();
      this.onReleaseStatus('STOPPING');
      const run = async () => {
        let lastError = null;
        try {
          await this.closeRoom();
          const deadline = Date.now() + this.stopWaitMs;
          do {
            if (this.closed || this.epoch !== epoch) throw new ShareError('共享操作已取消', 'CANCELLED');
            try {
              const query = ++this.queryId;
              const state = await this.readState();
              if (this.closed || this.epoch !== epoch) throw new ShareError('共享操作已取消', 'CANCELLED');
              if (query !== this.queryId) continue;
              if (older(state, lease)) throw new ShareError('房间服务返回了倒退的共享状态', 'STALE_STATE');
              if (state.status === 'IDLE' || !same(state, lease)) {
                this.authority = state;
                this.pendingRelease = null;
                this.onReleaseStatus('IDLE');
                this.onState(state);
                return;
              }
              this.authority = state;
              if (['RESERVED', 'PUBLISHING', 'ACTIVE'].includes(state.status)) {
                await this.request('/api/share/stop', this.args(lease));
              }
            } catch (error) {
              if (error.code === 'CANCELLED') throw error;
              lastError = error;
              this.onReleaseStatus('RELEASE_PENDING');
            }
            if (Date.now() >= deadline) break;
            await pause(Math.min(1000, Math.max(0, deadline - Date.now())));
          } while (Date.now() < deadline);
          throw lastError || new ShareError('共享停止尚未得到服务端确认', 'STOP_TIMEOUT');
        } catch (error) {
          if (!this.closed && this.epoch === epoch) {
            this.onReleaseStatus('RELEASE_PENDING');
            this.startMonitoring();
          }
          throw error;
        }
      };
      this.stopping = run().finally(() => { this.stopping = null; });
      return this.stopping;
    }
    async close() {
      this.closed = true;
      this.stopMonitoring();
      try { await this.stop(); } finally { this.credential = ''; }
    }
  }
  return { ShareController, ShareError };
});
