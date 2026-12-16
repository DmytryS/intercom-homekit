"""Port 8000 of a door station, on loopback, for aiohikvision.test.ts.

It takes the account admin / `argv[1]`, checks the login's proofs, rings once as soon as its alarm channel
opens, and prints what happens, one JSON object per line. `argv[2]` is how it answers the voice: `ulaw`,
`alaw` or `refused`.
"""

import asyncio
import hashlib
import hmac
import json
import struct
import sys

from cryptography.hazmat.primitives.asymmetric import padding
from cryptography.hazmat.primitives.serialization import load_der_public_key

USER, PASSWORD, VOICE = b"admin", sys.argv[1].encode(), sys.argv[2]
RANDOM, SALT = b"00112233445566778899aabbccddeeff", b"0123456789abcdef" * 4
OK, WRONG_ACCOUNT, NOT_SUPPORTED, CHALLENGE = 0x01, 0x03, 0x0D, 0x01000063
LOG_OUT, CODEC, VOICE_OPEN, ALARMS_OPEN = 0x010100, 0x110044, 0x111030, 0x111020
VIDEO_INTERCOM_ALARM, RINGING, DISMISSED = 0x1AE, 17, 18
KEEPALIVE = struct.pack(">II", 8, 2)


def say(event: str, **more: object) -> None:
    print(json.dumps({"event": event, **more}), flush=True)


def answer(status: int, body: bytes = b"", session: int = 0) -> bytes:
    return struct.pack(">IIII", 16 + len(body), session, status, 0) + body


def alarm(kind: int) -> bytes:
    """A video intercom alarm of a type; every other field is empty."""
    body = bytearray(560)
    body[44] = kind  # byAlarmType
    return struct.pack(">II", 8 + len(body), VIDEO_INTERCOM_ALARM) + body


def proof(text: bytes) -> bytes:
    return hmac.digest(RANDOM, text, "md5")


def log_in(content: bytes) -> bytes:
    """Answer either frame of a login: the one with the client's key, then the one with its proofs."""
    if len(content) == 32 + 16 + 140:
        sealed = load_der_public_key(content[48:]).encrypt(RANDOM, padding.PKCS1v15())
        return answer(CHALLENGE, sealed + SALT, 0x123456)
    hashed = hashlib.sha256(USER + SALT + PASSWORD).hexdigest().encode()
    if content != proof(USER) + bytes(16) + proof(hashed):
        say("wrong password")
        return answer(WRONG_ACCOUNT)
    say("login")
    return answer(OK, struct.pack(">I", 0x345678), 0xABCDEF)


async def serve(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        while True:
            size = int.from_bytes(await reader.readexactly(4), "big")
            frame = await reader.readexactly(size - 4)
            if frame[:4] != b"\x63\0\0\0":
                writer.write(log_in(frame[32:]))
                continue
            command = int.from_bytes(frame[8:12], "big")
            if command == ALARMS_OPEN:
                say("alarm channel")
                writer.write(answer(OK) + KEEPALIVE + alarm(RINGING) + alarm(DISMISSED))
                await reader.read()
            elif command == VOICE_OPEN:
                writer.write(answer(NOT_SUPPORTED if VOICE == "refused" else OK))
                if VOICE != "refused":
                    sound = await reader.read(-1)
                    say("voice", sound=sound.hex())
            elif command == CODEC:
                writer.write(answer(OK, bytes([2 if VOICE == "alaw" else 1])))
            else:
                if command == LOG_OUT:
                    say("logout")
                writer.write(answer(OK))
    except asyncio.IncompleteReadError:
        pass
    finally:
        writer.close()


async def main() -> None:
    server = await asyncio.start_server(serve, "127.0.0.1", 0)
    say("listening", port=server.sockets[0].getsockname()[1])
    await server.serve_forever()


asyncio.run(main())
