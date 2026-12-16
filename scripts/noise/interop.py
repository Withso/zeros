"""Exchange NK messages with the TypeScript implementation over stdio."""
from os import urandom
from subprocess import Popen, PIPE

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from noise.connection import Keypair, NoiseConnection


def exchange(child, index):
    def receive():
        line = child.stdout.readline()
        if not line:
            raise RuntimeError("Peer stopped early")
        return bytes.fromhex(line)

    def send(data):
        child.stdin.write(data.hex() + '\n')
        child.stdin.flush()

    room = receive()
    session = NoiseConnection.from_name(b'Noise_NK_25519_ChaChaPoly_SHA256')
    session.set_prologue(b'zeros.remote.relay.v4\x00dev\x00' + room + (index + 1).to_bytes(4, 'big'))
    if index % 2 == 0:
        session.set_as_initiator()
        session.set_keypair_from_public_bytes(Keypair.REMOTE_STATIC, receive())
        session.start_handshake()
        send(session.write_message())
        payload = session.read_message(receive())
    else:
        session.set_as_responder()
        private = X25519PrivateKey.generate()
        session.set_keypair_from_private_bytes(Keypair.STATIC, private.private_bytes_raw())
        send(private.public_key().public_bytes_raw())
        session.start_handshake()
        payload = session.read_message(receive())
        send(session.write_message())

    if payload or session.get_handshake_hash() != receive():
        raise RuntimeError("Unexpected handshake payload or transcript hash")
    for plaintext in [urandom(index % 257), urandom(1024)]:
        send(session.encrypt(plaintext))
        if session.decrypt(receive()) != plaintext:
            raise RuntimeError("Invalid transport response")


with Popen(['node', '--import', 'tsx', 'scripts/noise/peer.mjs'], stdin=PIPE, stdout=PIPE, text=True) as child:
    try:
        for i in range(1000):
            exchange(child, i)
        child.stdin.close()
        if child.wait(timeout=10) != 0:
            raise RuntimeError("Peer failed")
    finally:
        if child.poll() is None:
            child.kill()
print("Noise NK interoperability passed (500 sessions in each role)")
