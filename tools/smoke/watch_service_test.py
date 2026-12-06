import base64
import hashlib
import hmac
import importlib.util
import json
import os
import threading
import unittest
from unittest.mock import patch
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
spec = importlib.util.spec_from_file_location('watch_service', os.path.join(ROOT, 'deploy', 'watch_service.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class WatchServiceTests(unittest.TestCase):
    def setUp(self):
        self.svc = module.WatchService(':memory:', 'test-key', 'test-secret', 'ws://127.0.0.1:7880')
        self.created = self.svc.handle('/api/create', {'name': '房主', 'mode': 'follow', 'password': 'test-password'})
        self.code = self.created['code']
        self.host = self.created['hostKey']
        self.invite = self.created['key']

    def claims(self, token):
        head, payload, signature = token.split('.')
        expected = module.b64(hmac.new(b'test-secret', (head + '.' + payload).encode(), hashlib.sha256).digest())
        self.assertTrue(hmac.compare_digest(signature, expected))
        return json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))

    def test_join_and_permissions(self):
        host = self.claims(self.created['token'])
        self.assertEqual(host['video']['room'], self.code)
        guest = self.svc.handle('/api/join', {'code': self.code, 'name': '朋友', 'key': self.invite})
        self.assertFalse(guest['isHost'])
        self.assertEqual(guest['hostIdentity'], self.claims(self.created['token'])['sub'])
        self.assertNotIn('hostKey', guest)
        self.assertEqual(self.claims(guest['token'])['video']['canPublishSources'], ['microphone', 'camera'])
        self.assertFalse(self.svc.handle('/api/join', {'code': self.code, 'password': 'test-password'})['isHost'])
        with self.assertRaises(module.Error):
            self.svc.handle('/api/join', {'code': self.code})

    def test_host_credentials_and_revocation(self):
        for endpoint, fields in [('/api/rotate', {}), ('/api/mode', {'mode': 'share'}),
                                 ('/api/resume', {}), ('/api/meeting', {'open': True})]:
            with self.assertRaises(module.Error):
                self.svc.handle(endpoint, {'code': self.code, 'hostKey': self.invite, **fields})
        new = self.svc.handle('/api/rotate', {'code': self.code, 'hostKey': self.host})['key']
        with self.assertRaises(module.Error):
            self.svc.handle('/api/join', {'code': self.code, 'key': self.invite})
        self.assertFalse(self.svc.handle('/api/join', {'code': self.code, 'key': new})['isHost'])
        self.svc.handle('/api/mode', {'code': self.code, 'hostKey': self.host, 'mode': 'share'})
        self.svc.handle('/api/meeting', {'code': self.code, 'hostKey': self.host, 'open': True})
        state = self.svc.handle('/api/room', {'code': self.code})
        self.assertEqual(state['mode'], 'share')
        self.assertGreater(state['meeting'], 0)
        resumed = self.svc.handle('/api/resume', {'code': self.code, 'hostKey': self.host, 'key': new})
        self.assertTrue(resumed['isHost'])

    def test_unprotected_room_accepts_code_and_invitation(self):
        room = self.svc.handle('/api/create', {'name': '房主'})
        by_code = self.svc.handle('/api/join', {'code': room['code'], 'name': '成员'})
        by_invite = self.svc.handle('/api/join', {'code': room['code'], 'name': '成员', 'key': room['key']})
        for member in (by_code, by_invite):
            self.assertFalse(member['isHost'])
            self.assertNotIn('hostKey', member)
            self.assertEqual(self.claims(member['token'])['video']['canPublishSources'], ['microphone', 'camera'])
        with self.assertRaises(module.Error):
            self.svc.handle('/api/join', {'code': room['code'], 'key': 'invalid'})
        with self.assertRaises(module.Error):
            self.svc.handle('/api/join', {'code': room['code'], 'password': 'unexpected'})

    def test_main_room_namespace_isolated_from_legacy(self):
        with patch.dict(os.environ, {'WATCH_MAIN_ROOM_PREFIX': 'v2-'}, clear=False):
            isolated = module.WatchService(':memory:', 'test-key', 'test-secret', 'ws://127.0.0.1:7880')
        room = isolated.handle('/api/create', {'name': 'host'})
        guest = isolated.handle('/api/join', {'code': room['code'], 'name': 'guest'})
        self.assertEqual(self.claims(room['token'])['video']['room'], 'v2-' + room['code'])
        self.assertEqual(self.claims(guest['token'])['video']['room'], 'v2-' + room['code'])
        with patch.dict(os.environ, {'WATCH_MAIN_ROOM_PREFIX': '../'}, clear=False):
            with self.assertRaises(ValueError):
                module.WatchService(':memory:', 'test-key', 'test-secret', 'ws://127.0.0.1:7880')

    def test_explicit_loopback_cors_does_not_allow_other_origins(self):
        with patch.dict(os.environ, {'WATCH_ALLOW_LOOPBACK_ORIGINS': '1'}, clear=False):
            server = module.serve(self.svc, port=0, allowed_origins=('https://watch.example',))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = 'http://127.0.0.1:' + str(server.server_port) + '/healthz'
            for origin, accepted in [('http://127.0.0.1:39107', True), ('http://127.0.0.1:64161', True),
                                     ('https://watch.example', True), ('http://127.0.0.1.evil.test:39107', False),
                                     ('https://evil.test', False), ('http://127.0.0.1', False)]:
                request = urllib.request.Request(url, headers={'Origin': origin})
                with urllib.request.urlopen(request) as response:
                    self.assertEqual(response.headers.get('Access-Control-Allow-Origin'), origin if accepted else None)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_authenticated_session_identity(self):
        guest = self.svc.handle('/api/join', {'code': self.code, 'key': self.invite, 'name': '朋友'})
        for info, role in ((self.created, 'host'), (guest, 'member')):
            result = self.svc.handle('/api/session', {'code': self.code}, 'Bearer ' + info['sessionCredential'])
            self.assertEqual(result['role'], role)
            self.assertEqual(result['memberId'], info['memberId'])
            self.assertEqual(result['sessionId'], info['sessionId'])
            self.assertEqual(result['identity'], self.claims(info['token'])['sub'])
            self.assertEqual(result['hostIdentity'], info['hostIdentity'])
            self.assertEqual(set(result), {'code', 'memberId', 'sessionId', 'identity', 'role', 'hostIdentity'})
        for authorization in ('', 'Bearer invalid'):
            with self.assertRaises(module.Error):
                self.svc.handle('/api/session', {'code': self.code}, authorization)
        other = self.svc.handle('/api/create', {'name': 'other'})
        with self.assertRaises(module.Error):
            self.svc.handle('/api/session', {'code': other['code']}, 'Bearer ' + guest['sessionCredential'])
        self.svc.db.execute('UPDATE member_sessions SET expires_at=0 WHERE session_id=?', (guest['sessionId'],))
        with self.assertRaises(module.Error):
            self.svc.handle('/api/session', {'code': self.code}, 'Bearer ' + guest['sessionCredential'])

    def test_expiry_and_encryption_not_claimed(self):
        self.svc.db.execute('UPDATE rooms SET expires=0 WHERE code=?', (self.code,))
        with self.assertRaises(module.Error):
            self.svc.handle('/api/join', {'code': self.code, 'key': self.invite})
        with self.assertRaises(module.Error):
            self.svc.handle('/api/create', {'name': 'a', 'e2ee': True})

    def test_http_methods_and_origin(self):
        server = module.serve(self.svc, port=0, allowed_origins=('http://localhost:3000',))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = 'http://127.0.0.1:' + str(server.server_port)
        try:
            req = urllib.request.Request(base + '/healthz', headers={'Origin': 'http://localhost:3000'})
            with urllib.request.urlopen(req) as response:
                self.assertEqual(response.headers['Access-Control-Allow-Origin'], 'http://localhost:3000')
            with self.assertRaises(urllib.error.HTTPError) as exc:
                urllib.request.urlopen(base + '/api/create')
            self.assertEqual(exc.exception.code, 404)
            with self.assertRaises(urllib.error.HTTPError) as exc:
                urllib.request.urlopen(base + '/api/session?code=' + self.code)
            self.assertEqual(exc.exception.code, 401)
            request = urllib.request.Request(base + '/api/session?code=' + self.code,
                headers={'Authorization': 'Bearer ' + self.created['sessionCredential']})
            with urllib.request.urlopen(request) as response:
                self.assertEqual(response.headers['Cache-Control'], 'no-store')
                self.assertEqual(json.load(response)['role'], 'host')
            public_room = self.svc.handle('/api/create', {'name': 'public host'})
            join = urllib.request.Request(base + '/api/join',
                data=json.dumps({'code': public_room['code'], 'name': 'guest'}).encode(),
                headers={'Content-Type': 'application/json'}, method='POST')
            with urllib.request.urlopen(join) as response:
                joined = json.load(response)
                self.assertFalse(joined['isHost'])
                self.assertTrue(joined['sessionCredential'])
                self.assertNotIn('hostKey', joined)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == '__main__':
    unittest.main()
