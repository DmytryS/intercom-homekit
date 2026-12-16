/**
 * Rings and talk-back with aiohikvision in place of the Hikvision SDK (the `aiohikvision` option), from
 * AlarmListener and Talkback down to a fake door station on port 8000 (fakeDoorStation.py).
 *
 * Needs Python with requirements.txt, at AIOHIKVISION_PYTHON (see CONTRIBUTING.md); skipped without it.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { encodeMulaw } from '../src/audio/voice.ts';
import { parseOptions } from '../src/config.ts';
import { AlarmListener } from '../src/drivers/hikvision/alarmListener.ts';
import type { HikvisionOptions } from '../src/drivers/hikvision/index.ts';
import type { IsapiClient } from '../src/drivers/hikvision/isapi.ts';
import { Talkback } from '../src/drivers/hikvision/talkback.ts';
import { VoicePacer } from '../src/drivers/hikvision/voicePacer.ts';
import { FRAME_BYTES } from '../src/drivers/hikvision/voiceQueue.ts';

const PYTHON = process.env.AIOHIKVISION_PYTHON ?? '';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Loud enough not to be skipped as a pause; the first byte tells the frames apart. */
const speech = (tag: number) => {
  const b = encodeMulaw(Float32Array.from({ length: FRAME_BYTES }, (_, i) => 0.3 * Math.sin(i / 3)));
  b[0] = tag;
  return b;
};

describe('aiohikvision option', () => {
  const optionsOf = (doorbell: object) =>
    parseOptions({ doorbells: [{ name: 'Gate', host: '127.0.0.1', password: 'p', ...doorbell }] }, {}).doorbells[0].driverOptions as HikvisionOptions;

  it('is off unless asked for', () => {
    assert.equal(optionsOf({}).aiohikvision, false);
    assert.equal(optionsOf({ aiohikvision: true }).aiohikvision, true);
  });

  it('keeps retrying, without crashing, when Python is missing', async () => {
    const before = process.env.AIOHIKVISION_PYTHON;
    process.env.AIOHIKVISION_PYTHON = '/nonexistent/python';
    const listener = new AlarmListener({ sdkDir: '/', aiohikvision: true, host: '127.0.0.1', port: 1, username: 'u', password: 'p', log: quiet, retryMs: 10 });
    try {
      listener.start();
      assert.equal(await listener.ready(5000), false);
      assert.match(listener.lastError ?? '', /SDK helper failed to start/);
    } finally {
      await listener.stop();
      if (before === undefined) delete process.env.AIOHIKVISION_PYTHON;
      else process.env.AIOHIKVISION_PYTHON = before;
    }
  });
});

describe('voice pacer', () => {
  it('sends the frames in order, 20 ms apart, and says how many', async () => {
    const sent: number[] = [];
    const started = performance.now();
    let lastAt = 0;
    const pacer = new VoicePacer((frame) => {
      sent.push(frame[0]);
      lastAt = performance.now();
    });
    for (let tag = 1; tag <= 4; tag++) pacer.push(speech(tag));
    for (let i = 0; i < 500 && sent.length < 4; i++) await sleep(10);
    assert.match(pacer.stop(), /^voice talk stopped \(4 frames sent/);
    assert.deepEqual(sent, [1, 2, 3, 4]);
    assert.ok(lastAt - started > 75, 'the fourth is due after 80 ms');
  });
});

describe('aiohikvision with a door station', { skip: existsSync(PYTHON) ? false : 'AIOHIKVISION_PYTHON is not set' }, () => {
  const running: (() => unknown)[] = [];
  after(() => Promise.all(running.map((stop) => stop())));

  /** Start the fake door station; `seen` fills with what happens on it. */
  async function doorStation(voice = 'ulaw') {
    const child = spawn(PYTHON, [fileURLToPath(new URL('./fakeDoorStation.py', import.meta.url)), 'secret', voice], { stdio: ['ignore', 'pipe', 'inherit'] });
    running.push(() => child.kill());
    const seen: { event: string; sound?: string }[] = [];
    const lines = createInterface({ input: child.stdout });
    const [first] = (await once(lines, 'line')) as [string];
    lines.on('line', (line) => seen.push(JSON.parse(line)));
    const events = () => seen.map((s) => s.event);
    const until = async (event: string) => {
      for (let i = 0; i < 500 && !events().includes(event); i++) await sleep(10);
      assert.ok(events().includes(event), `"${event}" among ${events()}`);
    };
    return { port: JSON.parse(first).port as number, seen, events, until };
  }
  const account = { sdkDir: '/', aiohikvision: true, host: '127.0.0.1', username: 'admin', password: 'secret', log: quiet };
  const talkbackTo = (port: number) => {
    const talkback = new Talkback({ ...account, port, isapi: {} as IsapiClient, ringAction: 'none' });
    running.push(() => talkback.shutdown());
    return talkback;
  };
  const listenerTo = (port: number, more: object = {}) => {
    const listener = new AlarmListener({ ...account, port, ...more });
    running.push(() => listener.stop());
    return listener;
  };

  it('hears a press and its end on the alarm channel, and logs out', async () => {
    const door = await doorStation();
    const listener = listenerTo(door.port);
    const heard: string[] = [];
    listener.on('ring', () => heard.push('ring'));
    const dismissed = once(listener, 'dismissed').then(() => heard.push('dismissed'));
    listener.start();
    assert.ok(await listener.ready(30000), `not listening: ${listener.lastError}`);
    await dismissed;
    assert.deepEqual(heard, ['ring', 'dismissed']);
    await listener.stop();
    assert.deepEqual(door.events(), ['login', 'alarm channel', 'logout']);
  });

  it('logs in once with a wrong password, then waits: the door station locks accounts', async () => {
    const door = await doorStation();
    const warnings: string[] = [];
    const log = { ...quiet, warn: (m: string) => void warnings.push(m) };
    const listener = listenerTo(door.port, { password: 'wrong', log, retryMs: 10, maxRetryMs: 10 });
    listener.start();
    assert.equal(await listener.ready(30000), false);
    await sleep(300);
    assert.deepEqual(door.events(), ['wrong password']);
    assert.match(warnings.join(), /BadCredentials.*Retrying in 600 s/);
    await listener.stop();
  });

  it('plays what is said at the door, what came while the voice opened included', async () => {
    const door = await doorStation();
    const talkback = talkbackTo(door.port);
    const opening = talkback.start();
    for (let tag = 1; tag <= 3; tag++) talkback.write(speech(tag));
    await opening;
    assert.equal(talkback.active, true);
    for (let tag = 4; tag <= 5; tag++) talkback.write(speech(tag));
    await sleep(1000); // 100 ms of speech: time enough on a busy machine
    await talkback.stop();
    await door.until('voice');
    const sound = Buffer.from(door.seen.find((s) => s.event === 'voice')!.sound!, 'hex');
    // Each packet on the wire: four bytes, then a frame.
    const packets = Array.from({ length: sound.length / 164 }, (_, i) => sound.subarray(i * 164, (i + 1) * 164));
    assert.deepEqual(packets, [1, 2, 3, 4, 5].map((tag) => Buffer.concat([Buffer.from([0, 0, 0, 1]), speech(tag)])));
    await talkback.shutdown();
    assert.equal(door.events().at(-1), 'logout');
  });

  it('says why when the door station refuses the voice, or talks A-law', async () => {
    for (const [voice, reason] of [['refused', /Unsupported/], ['alaw', /G\.711alaw/]] as const) {
      const door = await doorStation(voice);
      const talkback = talkbackTo(door.port);
      await assert.rejects(talkback.start(), reason);
      assert.equal(talkback.active, false);
      await talkback.shutdown();
    }
  });
});
