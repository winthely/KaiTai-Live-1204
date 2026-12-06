#!/usr/bin/env python3
"""Local watch-room service. Configure LiveKit credentials via environment variables."""
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError

TTL = 12 * 60 * 60
ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
SHARE_TOKEN_TTL = 300
SHARE_RESERVATION_TTL = 120


def digest(value):
    return hashlib.sha256(value.encode('utf-8')).hexdigest()


def b64(value):
    return base64.urlsafe_b64encode(value).rstrip(b'=').decode('ascii')


class Error(Exception):
    def __init__(self, status, message):
        self.status, self.message = status, message


class WatchService:
    def __init__(self, database, api_key, api_secret, ws_url):
        if not all((api_key, api_secret, ws_url)):
            raise ValueError('LIVEKIT_API_KEY, LIVEKIT_API_SECRET and LIVEKIT_URL are required')
        self.api_key, self.api_secret, self.ws_url = api_key, api_secret, ws_url
        self.main_room_prefix = os.environ.get('WATCH_MAIN_ROOM_PREFIX', '')
        if not re.fullmatch(r'[A-Za-z0-9_-]{0,32}', self.main_room_prefix):
            raise ValueError('invalid WATCH_MAIN_ROOM_PREFIX')
        self.share_token_ttl = int(os.environ.get('WATCH_SHARE_TOKEN_TTL_SECONDS', str(SHARE_TOKEN_TTL)))
        if not 30 <= self.share_token_ttl <= 3600:
            raise ValueError('WATCH_SHARE_TOKEN_TTL_SECONDS must be between 30 and 3600')
        self.lock = threading.RLock()
        self.reconcile_interval = float(os.environ.get('WATCH_SHARE_RECONCILE_SECONDS', '5'))
        self.reconcile_misses = int(os.environ.get('WATCH_SHARE_RECONCILE_MISSES', '3'))
        if self.reconcile_interval < 0.1 or self.reconcile_misses < 2:
            raise ValueError('invalid share reconciliation configuration')
        self.recovery_ready = True
        self.recovery_stop = threading.Event()
        self.recovery_thread = None
        self.db = sqlite3.connect(database, check_same_thread=False)
        self.db.execute('PRAGMA foreign_keys=ON')
        self.db.execute('''CREATE TABLE IF NOT EXISTS rooms (
            code TEXT PRIMARY KEY, host_name TEXT NOT NULL, host_hash TEXT NOT NULL,
            invite_hash TEXT NOT NULL, password_hash TEXT, salt TEXT,
            mode TEXT NOT NULL, expires REAL NOT NULL, meeting REAL NOT NULL DEFAULT 0)''')
        self.db.commit()
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS member_sessions (
                session_id TEXT PRIMARY KEY, member_id TEXT NOT NULL, meeting_id TEXT NOT NULL,
                identity TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('host','member')),
                credential_hash TEXT NOT NULL UNIQUE, expires_at REAL NOT NULL,
                FOREIGN KEY(meeting_id) REFERENCES rooms(code) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS share_leases (
                meeting_id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 0,
                share_room_id TEXT UNIQUE, owner_member_id TEXT, owner_session_id TEXT,
                participant_sid TEXT, track_sid TEXT, status TEXT NOT NULL CHECK(status IN
                    ('IDLE','RESERVED','AUTHORIZING','PUBLISHING','ACTIVE','RELEASING','UNAVAILABLE')),
                version INTEGER NOT NULL DEFAULT 0, lease_deadline REAL,
                created_at REAL NOT NULL, updated_at REAL NOT NULL,
                FOREIGN KEY(meeting_id) REFERENCES rooms(code) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS used_share_rooms (share_room_id TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS share_recovery (
                share_room_id TEXT PRIMARY KEY, retired INTEGER NOT NULL DEFAULT 0,
                missing_count INTEGER NOT NULL DEFAULT 0, last_checked REAL NOT NULL DEFAULT 0,
                last_error TEXT NOT NULL DEFAULT '', updated_at REAL NOT NULL DEFAULT 0
            );
        ''')
        # Additive A1 migration: preserve every old ID and mark only unreferenced IDs retired.
        self.db.execute('''INSERT OR IGNORE INTO share_recovery (share_room_id,retired)
            SELECT u.share_room_id, CASE WHEN EXISTS (
                SELECT 1 FROM share_leases l WHERE l.share_room_id=u.share_room_id AND l.status!='IDLE'
            ) THEN 0 ELSE 1 END FROM used_share_rooms u''')
        self.db.commit()

    def sign_claims(self, identity, video, ttl):
        now = int(time.time())
        header = b64(json.dumps({'alg': 'HS256', 'typ': 'JWT'}, separators=(',', ':')).encode())
        payload = b64(json.dumps({'iss': self.api_key, 'sub': identity, 'nbf': now - 5,
                                  'exp': now + ttl, 'video': video}, separators=(',', ':')).encode())
        data = (header + '.' + payload).encode('ascii')
        return data.decode('ascii') + '.' + b64(hmac.new(self.api_secret.encode(), data, hashlib.sha256).digest())

    def member_session(self, room, authorization):
        if not isinstance(authorization, str) or not authorization.startswith('Bearer '):
            raise Error(401, '需要成员会话凭证')
        credential = authorization[7:]
        if not credential or len(credential) > 256:
            raise Error(401, '成员会话无效')
        session = self.db.execute('SELECT * FROM member_sessions WHERE credential_hash=?',
                                  (digest(credential),)).fetchone()
        if not session or session['meeting_id'] != room['code'] or session['expires_at'] <= time.time():
            raise Error(403, '成员会话无效或已过期')
        return session

    def livekit_participants(self, room_id):
        configured = os.environ.get('WATCH_LIVEKIT_API_URL', '')
        parsed = urlsplit(self.ws_url)
        if not configured:
            if parsed.scheme not in ('ws', 'wss') or not parsed.netloc or parsed.path not in ('', '/'):
                raise Error(503, '未配置 LiveKit 服务端 API')
            configured = ('https' if parsed.scheme == 'wss' else 'http') + '://' + parsed.netloc
        admin = self.sign_claims('watch-service', {'roomAdmin': True, 'room': room_id}, 60)
        req = Request(configured.rstrip('/') + '/twirp/livekit.RoomService/ListParticipants',
                      data=json.dumps({'room': room_id}).encode(), method='POST',
                      headers={'Authorization': 'Bearer ' + admin, 'Content-Type': 'application/json'})
        try:
            with urlopen(req, timeout=3) as response:
                result = json.load(response)
            if not isinstance(result, dict) or not isinstance(result.get('participants', []), list) or any(
                    not isinstance(p, dict) or not isinstance(p.get('sid'), str) or
                    not isinstance(p.get('identity'), str) or not isinstance(p.get('tracks', []), list) or
                    any(not isinstance(t, dict) or not isinstance(t.get('sid'), str) for t in p.get('tracks', []))
                    for p in result.get('participants', [])):
                raise ValueError('invalid response')
            return result.get('participants', [])
        except (HTTPError, URLError, TimeoutError, OSError, ValueError):
            raise Error(503, '无法核验 LiveKit 房间状态')

    def livekit_room_api(self, method, room_id):
        configured = os.environ.get('WATCH_LIVEKIT_API_URL', '')
        parsed = urlsplit(self.ws_url)
        if not configured:
            if parsed.scheme not in ('ws', 'wss') or not parsed.netloc or parsed.path not in ('', '/'):
                raise Error(503, '未配置 LiveKit 服务端 API')
            configured = ('https' if parsed.scheme == 'wss' else 'http') + '://' + parsed.netloc
        grant = {'roomList': True} if method == 'ListRooms' else {'roomCreate': True}
        body = {'names': [room_id]} if method == 'ListRooms' else {'room': room_id}
        req = Request(configured.rstrip('/') + '/twirp/livekit.RoomService/' + method,
                      data=json.dumps(body).encode(), method='POST',
                      headers={'Authorization': 'Bearer ' + self.sign_claims('watch-recovery', grant, 60),
                               'Content-Type': 'application/json'})
        try:
            with urlopen(req, timeout=3) as response:
                result = json.load(response)
            if not isinstance(result, dict):
                raise ValueError('invalid LiveKit response')
            if method == 'ListRooms' and (not isinstance(result.get('rooms', []), list) or
                    any(not isinstance(x, dict) or not isinstance(x.get('name'), str) for x in result.get('rooms', []))):
                raise ValueError('invalid room list')
            return result
        except (HTTPError, URLError, TimeoutError, OSError, ValueError):
            raise Error(503, 'LiveKit ' + method + ' 查询或清理失败')

    def room_exists(self, room_id):
        return any(x['name'] == room_id for x in self.livekit_room_api('ListRooms', room_id).get('rooms', []))

    @staticmethod
    def lease_key(lease):
        return (lease['meeting_id'], lease['generation'], lease['version'],
                lease['owner_session_id'], lease['share_room_id'])

    def lease_update(self, lease, sql, extra=()):
        result = self.db.execute(sql, (*extra, *self.lease_key(lease)))
        self.db.commit()
        return result.rowcount == 1

    def mark_error(self, room_id, message):
        self.db.execute('UPDATE share_recovery SET last_error=?,updated_at=? WHERE share_room_id=?',
                        (message, time.time(), room_id))
        self.db.commit()
        logging.warning('share reconciliation: %s', message)

    def reconcile_lease(self, lease, startup=False):
        room_id, status, now = lease['share_room_id'], lease['status'], time.time()
        if not room_id or not lease['owner_session_id']:
            raise ValueError('lease lacks room or owner session')
        predicate = ' meeting_id=? AND generation=? AND version=? AND owner_session_id=? AND share_room_id=? '
        if status in ('RESERVED', 'AUTHORIZING', 'PUBLISHING'):
            if startup:
                self.room_exists(room_id)
            if lease['lease_deadline'] is not None and lease['lease_deadline'] <= now:
                # Deadline is checked in the conditional update, including across processes.
                self.db.execute("UPDATE share_leases SET status='RELEASING',updated_at=? WHERE" + predicate +
                                "AND status IN ('RESERVED','AUTHORIZING','PUBLISHING') AND lease_deadline<=?",
                                (now, *self.lease_key(lease), now))
                self.db.commit()
            return
        if status == 'ACTIVE':
            # Reserve one observation per interval across service processes.
            claimed = self.db.execute('''UPDATE share_recovery SET last_checked=? WHERE share_room_id=?
                AND retired=0 AND last_checked<=?''', (now, room_id, now-self.reconcile_interval))
            self.db.commit()
            if not claimed.rowcount and not startup:
                return
            try:
                exists = self.room_exists(room_id)
                participants = self.livekit_participants(room_id) if exists else []
                owner = next((p for p in participants if isinstance(p, dict) and
                              p.get('sid') == lease['participant_sid'] and
                              p.get('identity') == 'sharepub-' + lease['owner_session_id']), None)
                tracks = owner.get('tracks', []) if owner else []
                if not isinstance(tracks, list):
                    raise Error(503, 'LiveKit 轨道列表无效')
                track = next((t for t in tracks if isinstance(t, dict) and t.get('sid') == lease['track_sid']), None)
                reason = ('room_missing' if not exists else 'participant_missing' if not owner else
                          'track_missing' if not track else 'track_source_invalid' if track.get('source') not in ('SCREEN_SHARE', 3) else '')
                self.db.execute('''UPDATE share_recovery SET missing_count=CASE WHEN ?='' THEN 0
                    WHEN ? THEN missing_count+1 ELSE missing_count END,
                    last_error=?,updated_at=? WHERE share_room_id=? AND retired=0''', (reason, bool(claimed.rowcount), reason, now, room_id))
                recovery = self.db.execute('SELECT missing_count FROM share_recovery WHERE share_room_id=?', (room_id,)).fetchone()
                self.db.commit()
                if reason and recovery and recovery['missing_count'] >= self.reconcile_misses:
                    self.lease_update(lease, "UPDATE share_leases SET status='RELEASING',updated_at=? WHERE" + predicate + "AND status='ACTIVE'", (now,))
                if startup and reason:
                    return False
            except Error as exc:
                # A failed query breaks the streak; it is not evidence of an absent track.
                self.db.execute('UPDATE share_recovery SET missing_count=0 WHERE share_room_id=? AND retired=0', (room_id,))
                self.db.commit()
                self.mark_error(room_id, exc.message)
                raise
            return
        if status in ('RELEASING', 'UNAVAILABLE'):
            try:
                if self.room_exists(room_id):
                    self.livekit_room_api('DeleteRoom', room_id)
                # DeleteRoom acknowledgement is not the verification.
                if self.room_exists(room_id):
                    raise Error(503, '旧共享房间清理后仍存在')
                self.db.execute('BEGIN IMMEDIATE')
                changed = self.db.execute("UPDATE share_leases SET status='IDLE',updated_at=? WHERE" + predicate +
                                          "AND status IN ('RELEASING','UNAVAILABLE')", (now, *self.lease_key(lease)))
                if changed.rowcount:
                    self.db.execute("UPDATE share_recovery SET retired=1,last_error='',updated_at=? WHERE share_room_id=?", (now, room_id))
                self.db.commit()
            except Exception:
                self.db.rollback()
                raise

    def reconcile_once(self, startup=False):
        with self.lock:
            self.db.row_factory = sqlite3.Row
            healthy = True
            # A business room may have expired and cascaded its lease. Its Share Room
            # still needs retirement; never treat the missing lease as proof of cleanup.
            self.db.execute('''UPDATE share_recovery SET retired=1,updated_at=? WHERE retired=0
                AND NOT EXISTS (SELECT 1 FROM share_leases l
                    WHERE l.share_room_id=share_recovery.share_room_id AND l.status!='IDLE')''', (time.time(),))
            self.db.commit()
            leases = self.db.execute("SELECT * FROM share_leases WHERE status!='IDLE'").fetchall()
            for lease in leases:
                try:
                    if self.reconcile_lease(lease, startup) is False:
                        healthy = False
                except (Error, ValueError, sqlite3.Error) as exc:
                    healthy = False
                    if lease['share_room_id']:
                        self.mark_error(lease['share_room_id'], str(exc))
            retired = self.db.execute('SELECT share_room_id FROM share_recovery WHERE retired=1').fetchall()
            for row in retired:
                room_id = row['share_room_id']
                try:
                    # IDs are never reused; still guard against corrupt or pre-migration data.
                    active = self.db.execute("SELECT 1 FROM share_leases WHERE share_room_id=? AND status!='IDLE'", (room_id,)).fetchone()
                    if not active and self.room_exists(room_id):
                        self.livekit_room_api('DeleteRoom', room_id)
                        if self.room_exists(room_id):
                            raise Error(503, '退役共享房间清理后仍存在')
                except (Error, sqlite3.Error) as exc:
                    healthy = False
                    self.mark_error(room_id, str(exc))
            return healthy

    def start_reconciler(self):
        if self.recovery_thread:
            return
        self.recovery_ready = False
        def loop():
            while not self.recovery_stop.is_set():
                try:
                    if self.reconcile_once(startup=not self.recovery_ready):
                        self.recovery_ready = True
                except Exception:
                    logging.exception('share reconciliation failed')
                self.recovery_stop.wait(self.reconcile_interval)
        self.recovery_thread = threading.Thread(target=loop, name='share-reconciliation', daemon=True)
        self.recovery_thread.start()

    def stop_reconciler(self):
        self.recovery_stop.set()
        if self.recovery_thread:
            self.recovery_thread.join(timeout=10)
            if self.recovery_thread.is_alive():
                raise RuntimeError('share reconciliation did not stop')

    @staticmethod
    def share_public(lease):
        if not lease:
            return {'status': 'IDLE', 'generation': 0, 'version': 0}
        return {key: lease[key] for key in ('meeting_id', 'generation', 'version', 'status',
                'share_room_id', 'owner_member_id', 'lease_deadline', 'created_at', 'updated_at')}

    def share_handle(self, path, body, authorization):
        room = self.room(body.get('code', ''))
        session = self.member_session(room, authorization)
        if not self.recovery_ready and path != '/api/share/stop':
            raise Error(503, '共享状态正在恢复，请稍后重试')
        code, now = room['code'], time.time()
        if path == '/api/share/state':
            return self.share_public(self.db.execute('SELECT * FROM share_leases WHERE meeting_id=?', (code,)).fetchone())
        if path == '/api/share/claim':
            try:
                self.db.execute('BEGIN IMMEDIATE')
                lease = self.db.execute('SELECT * FROM share_leases WHERE meeting_id=?', (code,)).fetchone()
                if lease and lease['status'] != 'IDLE':
                    raise Error(409, '当前已有共享或共享状态尚未清理')
                share_room = 'share-' + secrets.token_urlsafe(24)
                self.db.execute('INSERT INTO used_share_rooms VALUES (?)', (share_room,))
                self.db.execute('INSERT INTO share_recovery (share_room_id) VALUES (?)', (share_room,))
                if lease:
                    self.db.execute('''UPDATE share_leases SET generation=generation+1,version=version+1,
                        share_room_id=?,owner_member_id=?,owner_session_id=?,participant_sid=NULL,track_sid=NULL,
                        status='RESERVED',lease_deadline=?,created_at=?,updated_at=? WHERE meeting_id=? AND status='IDLE' ''',
                        (share_room, session['member_id'], session['session_id'], now+SHARE_RESERVATION_TTL, now, now, code))
                else:
                    self.db.execute('''INSERT INTO share_leases VALUES (?,?,?,?,?,?,?,?,?,?,?,?)''',
                        (code, 1, share_room, session['member_id'], session['session_id'], None, None,
                         'RESERVED', 1, now+SHARE_RESERVATION_TTL, now, now))
                self.db.commit()
            except Exception:
                self.db.rollback()
                raise
            return self.share_public(self.db.execute('SELECT * FROM share_leases WHERE meeting_id=?', (code,)).fetchone())

        lease = self.db.execute('SELECT * FROM share_leases WHERE meeting_id=?', (code,)).fetchone()
        if not lease or type(body.get('generation')) is not int or type(body.get('version')) is not int or \
                body['generation'] != lease['generation'] or body['version'] != lease['version']:
            raise Error(409, '共享代次或版本无效')
        owner = lease['owner_session_id'] == session['session_id'] and lease['owner_member_id'] == session['member_id']
        if path == '/api/share/publisher-token':
            if not owner:
                raise Error(403, '只有当前共享者可以发布')
            if lease['status'] != 'RESERVED' or lease['lease_deadline'] <= now:
                raise Error(409, '共享申请无效或已过期')
            changed = self.db.execute("UPDATE share_leases SET status='PUBLISHING',updated_at=? WHERE meeting_id=? AND generation=? AND version=? AND owner_session_id=? AND status='RESERVED' AND lease_deadline>?",
                            (now, code, lease['generation'], lease['version'], session['session_id'], now))
            self.db.commit()
            if changed.rowcount != 1:
                raise Error(409, '共享状态已变化或过期')
            grant = {'roomJoin': True, 'room': lease['share_room_id'], 'canPublish': True,
                     'canSubscribe': True, 'canPublishData': False, 'canPublishSources': ['screen_share']}
            return {'token': self.sign_claims('sharepub-' + session['session_id'], grant, self.share_token_ttl),
                    'wsUrl': self.ws_url, 'expiresIn': self.share_token_ttl}
        if path == '/api/share/confirm':
            if not owner:
                raise Error(403, '只有当前共享者可以确认')
            participant_sid, track_sid = body.get('participantSid'), body.get('trackSid')
            if not all(isinstance(x, str) and 1 <= len(x) <= 128 for x in (participant_sid, track_sid)):
                raise Error(400, '参与者或轨道标识无效')
            if lease['status'] != 'PUBLISHING' or lease['lease_deadline'] <= now:
                raise Error(409, '共享申请无效或已过期')
            participants = self.livekit_participants(lease['share_room_id'])
            valid = any(p.get('sid') == participant_sid and p.get('identity') == 'sharepub-' + session['session_id'] and
                        isinstance(p.get('tracks'), list) and
                        any(isinstance(t, dict) and t.get('sid') == track_sid and t.get('source') in ('SCREEN_SHARE', 3)
                            for t in p['tracks']) for p in participants if isinstance(p, dict))
            if not valid:
                raise Error(409, '共享轨道尚未得到服务端确认')
            changed = self.db.execute("UPDATE share_leases SET status='ACTIVE',participant_sid=?,track_sid=?,updated_at=? WHERE meeting_id=? AND generation=? AND version=? AND owner_session_id=? AND status='PUBLISHING' AND lease_deadline>?",
                (participant_sid, track_sid, time.time(), code, lease['generation'], lease['version'], session['session_id'], time.time()))
            self.db.commit()
            if changed.rowcount != 1:
                raise Error(409, '共享状态已变化或过期')
            return self.share_public(self.db.execute('SELECT * FROM share_leases WHERE meeting_id=?', (code,)).fetchone())
        if path == '/api/share/viewer-token':
            try:
                self.db.execute('BEGIN IMMEDIATE')
                current = self.db.execute('SELECT * FROM share_leases WHERE meeting_id=?', (code,)).fetchone()
                if not current or current['status'] != 'ACTIVE' or current['generation'] != lease['generation'] or current['version'] != lease['version']:
                    raise Error(409, '当前没有可观看的共享')
                grant = {'roomJoin': True, 'room': current['share_room_id'], 'canPublish': False,
                         'canSubscribe': True, 'canPublishData': False}
                token = self.sign_claims('shareview-' + session['session_id'], grant, self.share_token_ttl)
                self.db.commit()
            except Exception:
                self.db.rollback()
                raise
            return {'token': token, 'wsUrl': self.ws_url, 'expiresIn': self.share_token_ttl}
        if path == '/api/share/stop':
            if not owner:
                raise Error(403, '只有当前共享者可以停止')
            if lease['status'] == 'RELEASING':
                return self.share_public(lease)
            if lease['status'] not in ('RESERVED', 'PUBLISHING', 'ACTIVE'):
                raise Error(409, '共享状态不允许停止')
            changed = self.db.execute("UPDATE share_leases SET status='RELEASING',updated_at=? WHERE meeting_id=? AND generation=? AND version=? AND owner_session_id=? AND status IN ('RESERVED','PUBLISHING','ACTIVE')",
                            (now, code, lease['generation'], lease['version'], session['session_id']))
            self.db.commit()
            current = self.db.execute('SELECT * FROM share_leases WHERE meeting_id=?', (code,)).fetchone()
            if changed.rowcount != 1 and (not current or current['status'] != 'RELEASING' or
                    current['generation'] != lease['generation'] or current['version'] != lease['version'] or
                    current['owner_session_id'] != session['session_id']):
                raise Error(409, '共享状态已变化')
            return self.share_public(current)
        raise Error(404, '接口不存在')

    def token(self, code, identity, host):
        now = int(time.time())
        video = {'roomJoin': True, 'room': self.main_room_prefix + code, 'canPublish': True,
                 'canSubscribe': True, 'canPublishData': True}
        video['canPublishSources'] = ['microphone', 'camera']
        header = b64(json.dumps({'alg': 'HS256', 'typ': 'JWT'}, separators=(',', ':')).encode())
        claims = {'iss': self.api_key, 'sub': identity, 'nbf': now - 5,
                  'exp': now + 3600, 'video': video}
        payload = b64(json.dumps(claims, ensure_ascii=False, separators=(',', ':')).encode())
        data = (header + '.' + payload).encode('ascii')
        return data.decode('ascii') + '.' + b64(hmac.new(self.api_secret.encode(), data, hashlib.sha256).digest())

    @staticmethod
    def password_digest(password, salt):
        return hashlib.pbkdf2_hmac('sha256', password.encode(), bytes.fromhex(salt), 200000).hex()

    def room(self, code):
        if not isinstance(code, str) or len(code) != 6 or any(c not in ALPHABET for c in code):
            raise Error(400, '房间码格式错误')
        self.db.row_factory = sqlite3.Row
        row = self.db.execute('SELECT * FROM rooms WHERE code=?', (code,)).fetchone()
        if not row or row['expires'] <= time.time():
            raise Error(404, '房间不存在或已过期')
        return row

    @staticmethod
    def host_auth(room, host_key):
        if not isinstance(host_key, str) or not hmac.compare_digest(room['host_hash'], digest(host_key)):
            raise Error(403, '房主凭证无效')

    def info(self, room, identity, host, invite='', host_key=''):
        session_id, member_id, credential = secrets.token_urlsafe(18), secrets.token_urlsafe(18), secrets.token_urlsafe(32)
        self.db.execute('INSERT INTO member_sessions VALUES (?,?,?,?,?,?,?)',
                        (session_id, member_id, room['code'], identity,
                         'host' if host else 'member', digest(credential), room['expires']))
        self.db.commit()
        result = {'code': room['code'], 'token': self.token(room['code'], identity, host),
                  'wsUrl': self.ws_url, 'isHost': host, 'mode': room['mode'], 'key': invite,
                  'hostIdentity': room['host_name'] + '·房主',
                  'sessionId': session_id, 'memberId': member_id, 'sessionCredential': credential}
        if host:
            result['hostKey'] = host_key
        return result

    def handle(self, path, body, authorization=''):
        if not isinstance(body, dict):
            raise Error(400, '请求格式错误')
        with self.lock:
            if path == '/api/session':
                room = self.room(body.get('code', ''))
                session = self.member_session(room, authorization)
                return {'code': room['code'], 'memberId': session['member_id'],
                        'sessionId': session['session_id'], 'identity': session['identity'],
                        'role': session['role'], 'hostIdentity': room['host_name'] + '·房主'}
            if path.startswith('/api/share/'):
                return self.share_handle(path, body, authorization)
            return self._handle(path, body)

    def _handle(self, path, body):
        now = time.time()
        if path == '/api/create':
            name = body.get('name', '房主')
            mode = body.get('mode', 'follow')
            password = body.get('password', '')
            if not isinstance(name, str) or not name.strip() or len(name) > 16:
                raise Error(400, '昵称长度应为 1 至 16 个字符')
            if mode not in ('follow', 'share') or not isinstance(password, str) or len(password) > 128:
                raise Error(400, '模式或密码无效')
            if body.get('e2ee'):
                raise Error(400, '当前版本不支持端到端加密')
            host_key, invite = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
            salt = secrets.token_hex(16) if password else ''
            pw_hash = self.password_digest(password, salt) if password else ''
            self.db.execute('DELETE FROM rooms WHERE expires <= ?', (now,))
            for _ in range(20):
                code = ''.join(secrets.choice(ALPHABET) for _ in range(6))
                try:
                    self.db.execute('INSERT INTO rooms VALUES (?,?,?,?,?,?,?,?,?)',
                                    (code, name.strip(), digest(host_key), digest(invite), pw_hash, salt, mode, now + TTL, 0))
                    self.db.commit()
                    return self.info(self.room(code), name.strip() + '·房主', True, invite, host_key)
                except sqlite3.IntegrityError:
                    continue
            raise Error(503, '房间创建失败，请重试')
        room = self.room(body.get('code', ''))
        if path == '/api/join':
            name = body.get('name', '访客')
            invite, password = body.get('key', ''), body.get('password', '')
            if not isinstance(name, str) or not name.strip() or len(name) > 16:
                raise Error(400, '昵称长度应为 1 至 16 个字符')
            valid_invite = isinstance(invite, str) and bool(invite) and hmac.compare_digest(room['invite_hash'], digest(invite))
            valid_password = isinstance(password, str) and bool(password) and bool(room['password_hash']) and hmac.compare_digest(
                room['password_hash'], self.password_digest(password, room['salt']))
            valid_open_room = not room['password_hash'] and isinstance(invite, str) and not invite and isinstance(password, str) and not password
            if not (valid_invite or valid_password or valid_open_room):
                raise Error(403, '邀请链接无效或房间密码错误')
            identity = name.strip() + '·' + secrets.token_hex(3)
            return self.info(room, identity, False, invite if valid_invite else '')
        if path == '/api/room':
            return {'mode': room['mode'], 'meeting': room['meeting']}
        self.host_auth(room, body.get('hostKey', ''))
        if path == '/api/resume':
            return self.info(room, room['host_name'] + '·房主', True, body.get('key', ''), body['hostKey'])
        if path == '/api/mode':
            mode = body.get('mode')
            if mode not in ('follow', 'share'):
                raise Error(400, '模式无效')
            self.db.execute('UPDATE rooms SET mode=? WHERE code=?', (mode, room['code']))
            self.db.commit()
            return {'mode': mode}
        if path == '/api/rotate':
            invite = secrets.token_urlsafe(32)
            self.db.execute('UPDATE rooms SET invite_hash=? WHERE code=?', (digest(invite), room['code']))
            self.db.commit()
            return {'key': invite}
        if path == '/api/meeting':
            opened = body.get('open')
            if not isinstance(opened, bool):
                raise Error(400, '会议状态无效')
            self.db.execute('UPDATE rooms SET meeting=? WHERE code=?', (now if opened else 0, room['code']))
            self.db.commit()
            return {'ok': True}
        raise Error(404, '接口不存在')


def serve(service, host='127.0.0.1', port=7882, allowed_origins=()):
    allow_loopback_origins = os.environ.get('WATCH_ALLOW_LOOPBACK_ORIGINS') == '1'
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass  # Request URLs may contain credentials; never log them.

        def respond(self, status, data):
            raw = json.dumps(data, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(raw)))
            origin = self.headers.get('Origin')
            loopback_origin = False
            if origin and allow_loopback_origins:
                try:
                    parsed_origin = urlsplit(origin)
                    loopback_origin = (parsed_origin.scheme == 'http' and parsed_origin.hostname == '127.0.0.1'
                                       and parsed_origin.port is not None and not parsed_origin.username
                                       and not parsed_origin.password and not parsed_origin.path
                                       and not parsed_origin.query and not parsed_origin.fragment)
                except ValueError:
                    loopback_origin = False
            if origin and (origin in allowed_origins or loopback_origin):
                self.send_header('Access-Control-Allow-Origin', origin)
                self.send_header('Vary', 'Origin')
                self.send_header('Access-Control-Allow-Headers', 'Content-Type, Authorization')
                self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
            self.end_headers()
            self.wfile.write(raw)

        def do_OPTIONS(self):
            self.respond(200, {'ok': True})

        def do_GET(self):
            parsed = urlsplit(self.path)
            if parsed.path == '/healthz':
                self.respond(200, {'ok': True})
                return
            if parsed.path not in ('/api/room', '/api/share/state', '/api/session'):
                self.respond(404, {'error': '接口不存在'})
                return
            try:
                data = service.handle(parsed.path, {'code': parse_qs(parsed.query).get('code', [''])[0]},
                                      self.headers.get('Authorization', ''))
                self.respond(200, data)
            except Error as exc:
                self.respond(exc.status, {'error': exc.message})

        def do_POST(self):
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if length <= 0 or length > 4096:
                    raise Error(400, '请求大小无效')
                body = json.loads(self.rfile.read(length).decode('utf-8'))
                self.respond(200, service.handle(urlsplit(self.path).path, body, self.headers.get('Authorization', '')))
            except (ValueError, UnicodeError):
                self.respond(400, {'error': '请求格式错误'})
            except Error as exc:
                self.respond(exc.status, {'error': exc.message})

    class WatchHTTPServer(ThreadingHTTPServer):
        def server_close(self):
            service.stop_reconciler()
            super().server_close()

    server = WatchHTTPServer((host, port), Handler)
    service.start_reconciler()
    return server


if __name__ == '__main__':
    svc = WatchService(os.environ.get('WATCH_DB', 'watch-rooms.sqlite3'),
                       os.environ.get('LIVEKIT_API_KEY'), os.environ.get('LIVEKIT_API_SECRET'),
                       os.environ.get('LIVEKIT_URL'))
    origins = tuple(filter(None, os.environ.get('WATCH_ALLOWED_ORIGINS', '').split(',')))
    server = serve(svc, os.environ.get('WATCH_HOST', '127.0.0.1'),
                   int(os.environ.get('WATCH_PORT', '7882')), origins)
    server.serve_forever()
