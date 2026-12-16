import { fork, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Logger } from '../../log.ts';
import { VoicePacer } from './voicePacer.ts';

const SDK_HELPER = fileURLToPath(new URL('./sdkHelper.ts', import.meta.url));
const PORT_HELPER = fileURLToPath(new URL('./portHelper.py', import.meta.url));

/** What a request may take on top of its own timeout while Python starts: seconds on a slow disk. */
export const STARTING_MS = 20000;

export interface HelperOptions {
  sdkDir: string;
  /** Talk to port 8000 with aiohikvision (portHelper.py) instead of Hikvision's SDK (sdkHelper.ts). */
  aiohikvision?: boolean;
}

interface HelperEvents {
  message: [message: any];
  exit: [code: number | null, signal: NodeJS.Signals | null];
  error: [err: Error];
}

/** The process that talks to port 8000: the part of ChildProcess that talkback.ts and alarmListener.ts use. */
export interface HelperProcess {
  readonly exitCode: number | null;
  readonly killed: boolean;
  /** It can't answer yet: see STARTING_MS. */
  readonly starting?: boolean;
  send(message: Record<string, unknown>, callback?: (err: Error | null) => void): unknown;
  kill(signal: NodeJS.Signals): unknown;
  on(event: 'message', listener: (message: any) => void): unknown;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

/** Start the helper the options ask for. What it prints besides its messages goes to the debug log. */
export function startHelper(opts: HelperOptions, log: Logger): HelperProcess {
  if (opts.aiohikvision) return new PortHelper(log);
  const child = fork(SDK_HELPER, [], {
    cwd: opts.sdkDir,
    serialization: 'advanced',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, HCNETSDK_DIR: opts.sdkDir },
  });
  child.stdout?.on('data', (d: Buffer) => log.debug(`sdk: ${d.toString().trim()}`));
  child.stderr?.on('data', (d: Buffer) => log.debug(`sdk: ${d.toString().trim()}`));
  return child;
}

/** portHelper.py: the messages of sdkHelper.ts as lines of JSON, since Node.js only supports IPC between its own processes. */
class PortHelper extends EventEmitter<HelperEvents> implements HelperProcess {
  private readonly child: ChildProcess;
  private readonly log: Logger;
  private voice?: VoicePacer;
  starting = true;

  constructor(log: Logger) {
    super();
    this.log = log;
    const python = process.env.AIOHIKVISION_PYTHON || '/opt/aiohikvision/bin/python';
    // The libraries of the SDK aren't for Python.
    const env = { ...process.env, LD_LIBRARY_PATH: undefined };
    const child = spawn(python, [PORT_HELPER], { stdio: ['pipe', 'pipe', 'pipe'], env });
    this.child = child;
    createInterface({ input: child.stdout }).on('line', (line) => this.onLine(line));
    child.stderr.on('data', (d: Buffer) => log.debug(`aiohikvision: ${d.toString().trim()}`));
    // A write to a helper that is gone: its exit is what matters, and send() tells its callback.
    child.stdin.on('error', () => {});
    child.on('exit', (code, signal) => {
      this.stopVoice();
      this.emit('exit', code, signal);
    });
    child.on('error', (err) => this.emit('error', err));
  }

  get exitCode(): number | null {
    return this.child.exitCode;
  }

  get killed(): boolean {
    return this.child.killed;
  }

  send(message: Record<string, unknown>, callback?: (err: Error | null) => void): void {
    if (message.type === 'audio') {
      this.voice ??= new VoicePacer((frame) => this.write({ type: 'audio', data: frame.toString('base64') }));
      this.voice.push(message.data as Buffer);
      return;
    }
    if (message.type === 'stopVoice' || message.type === 'logout') this.stopVoice();
    this.write(message, callback);
  }

  kill(signal: NodeJS.Signals): void {
    this.child.kill(signal);
  }

  private write(message: Record<string, unknown>, callback?: (err: Error | null) => void): void {
    this.child.stdin?.write(`${JSON.stringify(message)}\n`, (err) => callback?.(err ?? null));
  }

  private stopVoice(): void {
    if (this.voice) this.log.info(this.voice.stop());
    this.voice = undefined;
  }

  private onLine(line: string): void {
    let message: { type?: string };
    try {
      message = JSON.parse(line);
    } catch {
      this.log.debug(`aiohikvision: ${line}`);
      return;
    }
    if (message.type === 'ready') this.starting = false;
    this.emit('message', message);
  }
}
