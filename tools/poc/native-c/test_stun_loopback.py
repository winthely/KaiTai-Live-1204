import errno
import importlib.util
from pathlib import Path
import struct
import unittest

spec = importlib.util.spec_from_file_location('stun_loopback', Path(__file__).with_name('stun-loopback.py'))
stun = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stun)
request = struct.pack('!HHI', 1, 0, stun.COOKIE) + b'123456789012'


class FakeSocket:
    def __init__(self, error=None):
        self.error = error
        self.sent = []

    def sendto(self, data, peer):
        if self.error:
            raise OSError(self.error, 'injected')
        self.sent.append((data, peer))


class TestLoopbackSTUN(unittest.TestCase):
    def test_valid_loopback_request(self):
        sock = FakeSocket()
        self.assertEqual(stun.handle_packet(sock, request, ('127.0.0.1', 12345)), 'binding')
        self.assertEqual(len(sock.sent), 1)
        self.assertEqual(sock.sent[0][0][8:20], request[8:20])
        self.assertEqual(struct.unpack('!H', sock.sent[0][0][:2])[0], 0x0101)

    def test_nonloopback_request_is_rejected_without_sending(self):
        sock = FakeSocket()
        self.assertEqual(stun.handle_packet(sock, request, ('192.0.2.1', 12345)), 'nonloopback_peer')
        self.assertEqual(sock.sent, [])

    def test_unreachable_peer_error_does_not_end_server(self):
        sock = FakeSocket(errno.EADDRNOTAVAIL)
        self.assertEqual(stun.handle_packet(sock, request, ('127.0.0.1', 12345)), 'send_error:' + str(errno.EADDRNOTAVAIL))
        sock.error = None
        self.assertEqual(stun.handle_packet(sock, request, ('127.0.0.1', 12345)), 'binding')

    def test_unexpected_error_is_not_swallowed(self):
        with self.assertRaises(OSError):
            stun.handle_packet(FakeSocket(errno.EBADF), request, ('127.0.0.1', 12345))


if __name__ == '__main__':
    unittest.main()
