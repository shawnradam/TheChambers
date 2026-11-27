#!/usr/bin/env node
// TheChambers MCP bridge — exposes a running TheChambers server as Model Context Protocol tools.
// Copyright (C) 2026 Shawn Radam. Licensed under the GNU GPL v3 or later; see LICENSE.
//
// Speaks MCP over stdio (newline-delimited JSON-RPC 2.0), with no dependencies. It does not run
// the agent itself: each tool calls the TheChambers HTTP API on this machine, so the same login,
// workspaces, sessions and read-only default apply.
//
//   THECHAMBERS_BASE      default http://127.0.0.1:3002
//   THECHAMBERS_PASSWORD  optional; otherwise read ~/.config/thechambers/ui-password.txt
//
// Register it in an MCP client, for example:
//   {"mcpServers": {"thechambers": {"command": "node", "args": ["/path/to/TheChambers/mcp/thechambers-mcp.mjs"]}}}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const PROTOCOL_VERSION = '2024-11-05';
const BASE = (process.env.THECHAMBERS_BASE || 'http://127.0.0.1:3002').replace(/\/$/, '');
const PASSWORD_FILE = path.join(os.homedir(), '.config', 'thechambers', 'ui-password.txt');

let cookie = null;

function log(message) {
  // stdout carries protocol messages only; diagnostics go to stderr.
  process.stderr.write(`[thechambers-mcp] ${message}\n`);
}

function readPassword() {
  if (process.env.THECHAMBERS_PASSWORD) return process.env.THECHAMBERS_PASSWORD.trim();
  return fs.readFileSync(PASSWORD_FILE, 'utf8').trim();
}

async function login() {
  const res = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: BASE},
    body: JSON.stringify({password: readPassword(), trust: true}),
  });
  if (!res.ok) throw new Error(`Login failed (${res.status}). Check THECHAMBERS_PASSWORD or the password file.`);
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/thechambers=[^;]+/);
  if (!match) throw new Error('Login succeeded but no session cookie came back.');
  cookie = match[0];
}

// Calls the TheChambers API, logging in once and again if the session has expired.
async function api(method, pathname, body) {
  if (!cookie) await login();
  const send = () =>
    fetch(`${BASE}${pathname}`, {
      method,
      headers: {
        Cookie: cookie,
        Origin: BASE,
        ...(body !== undefined ? {'Content-Type': 'application/json'} : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  let res = await send();
  if (res.status === 401) {
    cookie = null;
    await login();
    res = await send();
  }
  return res;
}

async function apiJson(method, pathname, body) {
  const res = await api(method, pathname, body);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `TheChambers answered ${res.status}.`);
  return data;
}

// Runs one turn and collects the streamed text until the turn finishes.
async function runTurn(args) {
  const payload = {text: args.text};
  if (args.conversationId) payload.conversationId = args.conversationId;
  if (args.workspace) payload.workspace = args.workspace;
  if (args.model) payload.model = args.model;
  if (args.effort) payload.effort = args.effort;
  // Read-only is the server default; full access must be asked for explicitly.
  if (args.mode) payload.mode = args.mode;

  const res = await api('POST', '/api/turn', payload);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `TheChambers refused the turn (${res.status}).`);
  }

  let conversationId = args.conversationId || null;
  let text = '';
  let finalText = null;
  let error = null;
  const decoder = new TextDecoder();
  let buffer = '';

  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, {stream: true});
    let boundary;
    while ((boundary = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        let event;
        try {
          event = JSON.parse(line.slice(6));
        } catch {
          continue;
        }
        if (event.t === 'start' && event.conversationId) conversationId = event.conversationId;
        if (event.t === 'text' && typeof event.d === 'string') text += event.d;
        if (event.t === 'final' && typeof event.text === 'string') finalText = event.text;
        if (event.t === 'error') error = event.message || 'The agent reported an error.';
      }
    }
  }

  if (error) throw new Error(error);
  const reply = (finalText ?? text).trim();
  if (!reply) {
    throw new Error(
      `The agent returned no reply. Check that the provider is installed (conversation ${conversationId || 'unknown'}).`,
    );
  }
  return {conversationId, text: reply};
}

const TOOLS = [
  {
    name: 'thechambers_state',
    description: 'Summarise the TheChambers server: provider, workspaces, and which conversations are running.',
    inputSchema: {type: 'object', properties: {}, additionalProperties: false},
    run: async () => {
      const state = await apiJson('GET', '/api/state');
      return {
        provider: state.provider,
        workspaces: state.workspaces,
        running: state.running,
        conversationCount: Array.isArray(state.conversations) ? state.conversations.length : 0,
      };
    },
  },
  {
    name: 'thechambers_list_sessions',
    description: 'List agent sessions on this machine, optionally for one workspace folder.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {type: 'string', description: 'Absolute folder path. Omit for all sessions.'},
        limit: {type: 'number', description: 'Maximum sessions to return (default 60, max 200).'},
      },
      additionalProperties: false,
    },
    run: async (args) => {
      const params = new URLSearchParams();
      if (args.workspace) params.set('workspace', args.workspace);
      if (args.limit) params.set('limit', String(args.limit));
      const query = params.toString() ? `?${params}` : '';
      return apiJson('GET', `/api/sessions${query}`);
    },
  },
  {
    name: 'thechambers_ask',
    description:
      'Send a message to the agent and return its reply. Continues an existing conversation when conversationId is given. ' +
      'Runs in read-only mode unless mode is set to "accept", "plan" or "full".',
    inputSchema: {
      type: 'object',
      properties: {
        text: {type: 'string', description: 'The message to send.'},
        conversationId: {type: 'string', description: 'Continue this conversation. Omit to start a new one.'},
        workspace: {type: 'string', description: 'Absolute folder to run in, for a new conversation.'},
        mode: {type: 'string', enum: ['read-only', 'plan', 'accept', 'full'], description: 'Access level. Default read-only.'},
        model: {type: 'string', description: 'Optional model id for the provider.'},
        effort: {type: 'string', description: 'Optional reasoning effort for the provider.'},
      },
      required: ['text'],
      additionalProperties: false,
    },
    run: async (args) => {
      if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('text is required.');
      return runTurn(args);
    },
  },
  {
    name: 'thechambers_list_conversations',
    description: 'List TheChambers conversations (the chats that exist in the app, not raw agent sessions).',
    inputSchema: {
      type: 'object',
      properties: {limit: {type: 'number', description: 'Maximum to return (default 20, max 200).'}},
      additionalProperties: false,
    },
    run: async (args) => {
      const state = await apiJson('GET', '/api/state');
      const limit = Math.min(Number(args.limit) || 20, 200);
      const conversations = Array.isArray(state.conversations) ? state.conversations : [];
      return {total: conversations.length, conversations: conversations.slice(0, limit)};
    },
  },
  {
    name: 'thechambers_resume_session',
    description:
      'Open an agent session (from thechambers_list_sessions) as a TheChambers conversation and return its conversationId. ' +
      'Use the returned id with thechambers_ask, thechambers_get_conversation or thechambers_stop.',
    inputSchema: {
      type: 'object',
      properties: {sessionId: {type: 'string', description: 'The session id from thechambers_list_sessions.'}},
      required: ['sessionId'],
      additionalProperties: false,
    },
    run: async (args) => {
      if (typeof args.sessionId !== 'string' || !args.sessionId.trim()) throw new Error('sessionId is required.');
      return apiJson('POST', '/api/sessions/resume', {sessionId: args.sessionId.trim()});
    },
  },
  {
    name: 'thechambers_stop',
    description: 'Stop the running turn for a conversation.',
    inputSchema: {
      type: 'object',
      properties: {conversationId: {type: 'string'}},
      required: ['conversationId'],
      additionalProperties: false,
    },
    run: async (args) => apiJson('POST', '/api/stop', {conversationId: args.conversationId}),
  },
  {
    name: 'thechambers_get_conversation',
    description: 'Read a conversation and its transcript.',
    inputSchema: {
      type: 'object',
      properties: {conversationId: {type: 'string'}},
      required: ['conversationId'],
      additionalProperties: false,
    },
    run: async (args) =>
      apiJson('GET', `/api/conversations/${encodeURIComponent(args.conversationId)}`),
  },
  {
    name: 'thechambers_usage',
    description: 'Token and cost usage per day for the last N days.',
    inputSchema: {
      type: 'object',
      properties: {days: {type: 'number', description: 'Days to include (default 7).'}},
      additionalProperties: false,
    },
    run: async (args) => apiJson('GET', `/api/usage?days=${Number(args.days) || 7}`),
  },
];

function toolResult(value, isError = false) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return {content: [{type: 'text', text}], isError};
}

async function handle(message) {
  const {id, method, params} = message;
  const reply = (result) => send({jsonrpc: '2.0', id, result});
  const fail = (code, msg) => send({jsonrpc: '2.0', id, error: {code, message: msg}});

  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {tools: {}},
        serverInfo: {name: 'thechambers', version: '1.0.0'},
      });
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return; // notifications take no reply
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({tools: TOOLS.map(({name, description, inputSchema}) => ({name, description, inputSchema}))});
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return fail(-32602, `Unknown tool: ${params?.name}`);
      try {
        const value = await tool.run(params.arguments || {});
        return reply(toolResult(value));
      } catch (error) {
        return reply(toolResult(error.message || String(error), true));
      }
    }
    default:
      if (id !== undefined) fail(-32601, `Method not found: ${method}`);
  }
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

// Requests may still be running when the client closes stdin; wait for them before exiting.
const pending = new Set();
let inputClosed = false;

function maybeExit() {
  if (inputClosed && pending.size === 0) process.exit(0);
}

const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
rl.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    log('Ignored a line that was not JSON.');
    return;
  }
  const job = handle(message)
    .catch((error) => log(`Unhandled error: ${error.message}`))
    .finally(() => {
      pending.delete(job);
      maybeExit();
    });
  pending.add(job);
});
rl.on('close', () => {
  inputClosed = true;
  maybeExit();
});
