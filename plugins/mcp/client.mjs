// A small MCP client over stdio: one child process per server, newline-delimited JSON-RPC 2.0.
// No dependencies. Only the servers the user has enabled are ever started, and never through a
// shell: the command and its arguments are passed as an array.

import {spawn} from 'node:child_process';
import readline from 'node:readline';

const PROTOCOL_VERSION = '2024-11-05';
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_STDERR = 4000;

export class McpServerProcess {
  constructor({id, command, args = [], env = {}, cwd, log = () => {}}) {
    this.id = id;
    this.command = command;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.log = log;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.tools = [];
    this.serverInfo = null;
    this.stderr = '';
    this.state = 'stopped'; // stopped | starting | running | failed
    this.error = null;
  }

  async start() {
    if (this.child) return;
    this.state = 'starting';
    this.error = null;
    try {
      this.child = spawn(this.command, this.args, {
        cwd: this.cwd,
        env: {...process.env, ...this.env},
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch (error) {
      this.fail(error);
      throw error;
    }

    this.child.on('error', (error) => this.fail(error));
    this.child.on('exit', (code, signal) => {
      const wasRunning = this.state === 'running' || this.state === 'starting';
      this.child = null;
      this.rejectAll(new Error(`Server exited (${signal || code}).`));
      if (wasRunning) {
        this.state = 'failed';
        this.error = `Server exited (${signal || code}).`;
      }
    });
    this.child.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-MAX_STDERR);
    });

    const rl = readline.createInterface({input: this.child.stdout, crlfDelay: Infinity});
    rl.on('line', (line) => this.onLine(line));

    try {
      await this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: {name: 'thechambers', version: '1.0.0'},
      }).then((result) => {
        this.serverInfo = result?.serverInfo || null;
      });
      this.notify('notifications/initialized');
      await this.refreshTools();
      this.state = 'running';
    } catch (error) {
      this.fail(error);
      this.stop();
      throw error;
    }
  }

  async refreshTools() {
    const result = await this.request('tools/list', {});
    this.tools = Array.isArray(result?.tools) ? result.tools : [];
    return this.tools;
  }

  async callTool(name, args = {}) {
    if (this.state !== 'running') throw new Error('The server is not running.');
    return this.request('tools/call', {name, arguments: args});
  }

  stop() {
    const child = this.child;
    this.child = null;
    this.rejectAll(new Error('Server stopped.'));
    this.state = 'stopped';
    this.tools = [];
    if (child) {
      try {
        child.kill();
      } catch {
        // already gone
      }
    }
  }

  status() {
    return {
      id: this.id,
      state: this.state,
      error: this.error,
      serverInfo: this.serverInfo,
      tools: this.tools.map((tool) => ({
        name: tool.name,
        description: tool.description || '',
        inputSchema: tool.inputSchema || {type: 'object'},
      })),
      stderr: this.stderr.slice(-800),
    };
  }

  fail(error) {
    this.state = 'failed';
    this.error = error?.message || String(error);
    this.rejectAll(error);
  }

  request(method, params) {
    if (!this.child) return Promise.reject(new Error('The server is not running.'));
    const id = this.nextId++;
    const message = {jsonrpc: '2.0', id, method, params};
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${REQUEST_TIMEOUT_MS / 1000}s.`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {resolve, reject, timer});
      this.write(message);
    });
  }

  notify(method, params) {
    this.write({jsonrpc: '2.0', method, ...(params !== undefined ? {params} : {})});
  }

  write(message) {
    if (!this.child?.stdin.writable) throw new Error('The server is not accepting input.');
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  onLine(line) {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.log(`${this.id}: ignored non-JSON output`);
      return;
    }
    // Server-initiated requests (sampling, roots, ...) are not supported; answer them with an error
    // so the server does not wait forever.
    if (message.method && message.id !== undefined) {
      this.write({jsonrpc: '2.0', id: message.id, error: {code: -32601, message: 'Not supported by TheChambers.'}});
      return;
    }
    if (message.id === undefined || !this.pending.has(message.id)) return;
    const {resolve, reject, timer} = this.pending.get(message.id);
    this.pending.delete(message.id);
    clearTimeout(timer);
    if (message.error) reject(new Error(message.error.message || 'The server returned an error.'));
    else resolve(message.result);
  }

  rejectAll(error) {
    for (const [id, {reject, timer}] of this.pending) {
      clearTimeout(timer);
      reject(error);
      this.pending.delete(id);
    }
  }
}
