"""sdkHelper.ts without Hikvision's SDK: port 8000 of a door station with aiohikvision.

The requests and replies are those of sdkHelper.ts, one JSON object per line: requests on stdin, replies,
logs and alarms on stdout. Only the audio differs, since helperProcess.ts paces it:

    parent -> {"type": "audio", "data": "<base64>"}     G.711 µ-law 8 kHz, played as soon as it comes

The helper logs out and exits when stdin closes.
"""

import asyncio
import base64
import json
import logging
import signal
import sys
import time
from contextlib import suppress
from importlib.metadata import version
from typing import Any

import aiohttp
from aiohikvision import BadCredentials, HikvisionError, LockedOut
from aiohikvision.isapi.wire.link import Endpoint
from aiohikvision.sdk.alarms import AlarmChannel, IntercomNotice
from aiohikvision.sdk.link import SdkLink
from aiohikvision.sdk.voice import VoiceTalk, read_voice_channel
from aiohikvision.services.intercom.talk import TalkChannel, TalkEnd, TalkError

# Seconds: the parent gives up on a request after 10.
CONNECT_TIMEOUT = 3
REQUEST_TIMEOUT = 8

# The numbers of Hikvision's SDK that alarmListener.ts acts upon.
WRONG_PASSWORD = 1
USER_LOCKED = 153
NO_CODE = -1
EXCEPTION_ALARM = 0x8002

ULAW = "G.711ulaw"


def send(**message: Any) -> None:
    """Send a message to the parent."""
    print(json.dumps(message), flush=True)


def log(level: str, text: str) -> None:
    """Write a line in the add-on's log."""
    send(type="log", level=level, msg=text)


class ParentLog(logging.Handler):
    """Hands the library's log on to the add-on's."""

    def emit(self, record: logging.LogRecord) -> None:
        level = {"WARNING": "warn", "CRITICAL": "error"}.get(record.levelname, record.levelname.lower())
        log(level, record.getMessage())


def failure(err: Exception) -> dict[str, Any]:
    """Return the reply for a request that failed."""
    if isinstance(err, TalkError) and isinstance(err.__cause__, HikvisionError):
        err = err.__cause__  # why the device refused the voice
    code = NO_CODE
    if isinstance(err, BadCredentials):
        code = WRONG_PASSWORD
    elif isinstance(err, LockedOut):
        code = USER_LOCKED
    return {"ok": False, "code": code, "error": f"{type(err).__name__}: {err}"}


class Helper:
    """One login to a door station, with its voice and its alarm channel."""

    def __init__(self, session: aiohttp.ClientSession) -> None:
        self._session = session
        self._link: SdkLink | None = None
        self._voice: VoiceTalk | None = None
        self._alarms: AlarmChannel | None = None
        self._listening: asyncio.Task[None] | None = None

    async def handle(self, request: dict[str, Any]) -> None:
        """Do what the parent asks, and reply unless it is audio."""
        if request["type"] == "audio":
            if self._voice is not None:
                self._voice.send(base64.b64decode(request["data"]))
            return
        try:
            await self._do(request)
            reply: dict[str, Any] = {"ok": True}
        except Exception as err:  # noqa: BLE001  # whatever it is, the parent is waiting for a reply
            reply = failure(err)
        send(id=request.get("id"), **reply)

    async def _do(self, request: dict[str, Any]) -> None:
        match request["type"]:
            case "login":
                await self._log_in(request)
            case "startVoice":
                await self._start_voice(request.get("channel", 1))
            case "stopVoice":
                await self._stop_voice()
            case "startAlarm":
                await self._start_alarm()
            case "stopAlarm":
                self._stop_alarm()
            case "logout":
                await self.log_out()
            case unknown:
                raise ValueError(f"unknown request {unknown}")

    def _logged_in(self) -> SdkLink:
        if self._link is None:
            raise RuntimeError("not logged in")
        return self._link

    async def _log_in(self, request: dict[str, Any]) -> None:
        if self._link is not None:
            return
        started = time.monotonic()
        link = SdkLink(
            self._session,
            Endpoint(request["host"], request["port"]),
            request["username"],
            request["password"],
            connect_timeout=CONNECT_TIMEOUT,
            request_timeout=REQUEST_TIMEOUT,
        )
        await link.read_identity()  # logs in, and asks for nothing else
        self._link = link
        took = (time.monotonic() - started) * 1000
        log("info", f"port 8000 login ok ({took:.0f} ms, aiohikvision {version('aiohikvision')})")

    async def log_out(self) -> None:
        """Close everything and end the session on the door station."""
        await self._stop_voice()
        self._stop_alarm()
        link, self._link = self._link, None
        if link is not None:
            await link.close()

    async def _start_voice(self, number: int) -> None:
        link = self._logged_in()
        if self._voice is not None and not self._voice.ended:
            return
        try:
            # A door station that doesn't name a G.711 codec gets µ-law, as with the SDK.
            channel = await read_voice_channel(link, number) or TalkChannel(str(number), ULAW)
            if channel.codec != ULAW:
                raise ValueError(f"the door station talks {channel.codec}, the add-on only {ULAW}")
            voice = VoiceTalk(link, channel, self._voice_ended)
            await voice.open()
        except Exception:
            await self.log_out()  # the session may have died: the parent logs in again and retries
            raise
        self._voice = voice

    def _voice_ended(self, reason: TalkEnd) -> None:
        if reason is TalkEnd.DEVICE:
            log("warn", "the door station closed the voice")

    async def _stop_voice(self) -> None:
        voice, self._voice = self._voice, None
        if voice is None:
            return
        await voice.close(TalkEnd.STOPPED)
        log("debug", f"voice closed ({voice.sent} bytes sent, {voice.dropped} dropped)")

    async def _start_alarm(self) -> None:
        link = self._logged_in()
        if self._alarms is not None:
            return
        alarms = AlarmChannel(link)
        await alarms.open()
        self._alarms = alarms
        self._listening = asyncio.create_task(self._listen(alarms))

    async def _listen(self, alarms: AlarmChannel) -> None:
        """Hand the alarms on until the channel closes; one that breaks is for the parent to reopen."""
        try:
            async for alarm in alarms:
                if isinstance(alarm, IntercomNotice):
                    send(type="alarm", alarmType=alarm.code)
                else:
                    log("debug", f"{type(alarm).__name__} on the alarm channel")
        except HikvisionError as err:
            log("debug", f"alarm channel lost: {err}")
            send(type="sdkException", code=EXCEPTION_ALARM)

    def _stop_alarm(self) -> None:
        alarms, self._alarms = self._alarms, None
        if alarms is not None:
            alarms.close()
        if self._listening is not None:
            self._listening.cancel()
            self._listening = None


async def main() -> None:
    """Serve the parent until it closes stdin or ends this process."""
    loop = asyncio.get_running_loop()
    this_task = asyncio.current_task()
    assert this_task is not None
    loop.add_signal_handler(signal.SIGTERM, this_task.cancel)
    requests = asyncio.StreamReader()
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(requests), sys.stdin)
    async with aiohttp.ClientSession() as session:
        helper = Helper(session)
        send(type="ready")
        try:
            while line := await requests.readline():
                await helper.handle(json.loads(line))
        finally:
            await helper.log_out()


if __name__ == "__main__":
    library = logging.getLogger("aiohikvision")
    library.setLevel(logging.DEBUG)
    library.addHandler(ParentLog())
    with suppress(asyncio.CancelledError, BrokenPipeError):
        asyncio.run(main())
