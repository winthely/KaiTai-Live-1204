#!/usr/bin/env python3
"""Minimal disposable RFC 5389 binding responder, bound only to loopback."""
import socket
import struct
import os
import errno
import ipaddress

COOKIE = 0x2112A442


def handle_packet(sock, data, peer):
    if len(data) < 20 or data[:2] != b'\x00\x01' or data[4:8] != struct.pack('!I', COOKIE):
        return 'ignored'
    if not ipaddress.ip_address(peer[0]).is_loopback:
        return 'nonloopback_peer'
    address = struct.unpack('!I', socket.inet_aton(peer[0]))[0] ^ COOKIE
    mapped = struct.pack('!BBHI', 0, 1, peer[1] ^ (COOKIE >> 16), address)
    attribute = struct.pack('!HH', 0x0020, len(mapped)) + mapped
    response = struct.pack('!HHI', 0x0101, len(attribute), COOKIE) + data[8:20] + attribute
    try:
        sock.sendto(response, peer)
    except OSError as error:
        if error.errno not in (errno.EADDRNOTAVAIL, errno.ENETUNREACH, errno.EHOSTUNREACH):
            raise
        return 'send_error:' + str(error.errno)
    return 'binding'


def main():
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    port = int(os.environ.get('KAITAI_STUN_PORT', '17901'))
    if port not in (17901, 17903):
        raise ValueError('only the isolated test ports are allowed')
    sock.bind(('127.0.0.1', port))
    while True:
        data, peer = sock.recvfrom(2048)
        result = handle_packet(sock, data, peer)
        if result != 'ignored':
            print(result, flush=True)


if __name__ == '__main__':
    main()
