#!/usr/bin/env node

import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { z } from 'zod';
import { resolveCanonicalizer } from '../server/canon-mode.js';
import { SubmissionIn } from '../server/schemas.js';

const EXIT = {
  OK: 0,
  VALIDATION: 2,
  AUTH: 3,
  PHASE: 4,
  RATE: 5,
  PROVENANCE: 6,
  NETWORK: 7,
  NOT_FOUND: 8,
  FAIL: 9
};

function print(msg) {
  process.stdout.write(String(msg) + '\n');
}
function printerr(msg) {
  process.stderr.write(String(msg) + '\n');
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      args[key] = val;
    } else {
      args._.push(a);
    }
  }
  return args;
}

function help() {
  print(`db8 CLI
Usage: db8 <command> [options]

Global options:
  --room <uuid>        override room
  --participant <uuid> override participant
  --json               machine-readable output
  --quiet              suppress non-errors
  --non-interactive    fail instead of prompting
  --timeout <ms>       limit for each API request; exit 7 when it passes
  --nonce <id>         client idempotency key

Commands:
  login                obtain a room-scoped JWT
  whoami               print current identity
  room status          show room snapshot
  room watch           stream events (WS/SSE)
  room create          create a new room
  room seats           list the room's topic and seats
  draft open           create/open draft.json
  draft validate       validate and print canonical sha
  submit               submit current draft
  resubmit             resubmit with a new nonce
  vote continue        cast a vote to continue
  vote final           cast a final approval vote
  flag submission      report a submission
  journal pull         download journal (latest or history)
  journal verify       verify journal signature and chain
  provenance enroll    enroll a participant fingerprint
  provenance verify    verify a submission signature
  verify submit        record a verification verdict
  verify summary       show per-claim/per-submission aggregates
  council <subcmd>     autonomous research council orchestration (init|state|next|packet|submit|publish|advance|synthesis|decide|ack|rex|archive|step)
`);
}

async function main() {
  const args = parseArgs(process.argv);
  const [cmd, subcmd] = args._;

  if (!cmd || cmd === 'help' || args.help) {
    help();
    return EXIT.OK;
  }

  // Command Mapping
  const commandMap = {
    login: './commands/identity/login.js',
    whoami: './commands/identity/whoami.js',
    'room:status': './commands/room/status.js',
    'room:watch': './commands/room/watch.js',
    'room:create': './commands/room/create.js',
    'room:seats': './commands/room/seats.js',
    'draft:open': './commands/draft/open.js',
    'draft:validate': './commands/draft/validate.js',
    submit: './commands/submit.js',
    resubmit: './commands/resubmit.js',
    'vote:continue': './commands/vote/continue.js',
    'vote:final': './commands/vote/final.js',
    'flag:submission': './commands/flag/submission.js',
    'journal:pull': './commands/journal/pull.js',
    'journal:verify': './commands/journal/verify.js',
    'provenance:enroll': './commands/provenance/enroll.js',
    'provenance:verify': './commands/provenance/verify.js',
    'verify:submit': './commands/verify/submit.js',
    'verify:summary': './commands/verify/summary.js',
    'auth:challenge': './commands/auth/challenge.js',
    'auth:verify': './commands/auth/verify.js',
    council: './commands/council.js'
  };

  const key = subcmd && commandMap[`${cmd}:${subcmd}`] ? `${cmd}:${subcmd}` : cmd;
  const commandFile = commandMap[key];

  if (!commandFile) {
    printerr(`Unknown command: ${cmd} ${subcmd || ''}`);
    return EXIT.NOT_FOUND;
  }

  // --timeout <ms> bounds every API request (#235). Installed once around fetch,
  // so every command that calls the API honours it, including ones added
  // later. A timeout surfaces as an ETIMEDOUT error, which each command's
  // existing network handling turns into EXIT.NETWORK. `room watch` streams
  // over node:http, not fetch, and is deliberately not bounded by this.
  if (args.timeout !== undefined) {
    const ms = Number(args.timeout);
    if (!Number.isInteger(ms) || ms <= 0) {
      printerr('--timeout must be a positive integer number of milliseconds');
      return EXIT.VALIDATION;
    }
    const baseFetch = globalThis.fetch;
    const timedOut = (url, err) =>
      Object.assign(new Error(`request to ${url} timed out after ${ms} ms`, { cause: err }), {
        name: 'TimeoutError',
        code: 'ETIMEDOUT'
      });
    globalThis.fetch = async (url, init = {}) => {
      try {
        const res = await baseFetch(url, {
          ...init,
          signal: init.signal ?? globalThis.AbortSignal.timeout(ms)
        });
        // Read the whole body here, inside the same deadline. A server can send
        // headers in time and then stall the body; commands read bodies with
        // `res.json().catch(() => ({}))`, which would turn that timeout into an
        // empty, successful answer.
        const body = await res.arrayBuffer();
        // These statuses may not carry a body, and the Response constructor
        // throws if given one, even an empty one.
        const nullBody = [101, 204, 205, 304].includes(res.status);
        return new globalThis.Response(nullBody ? null : body, {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers
        });
      } catch (err) {
        if (err?.name !== 'TimeoutError') throw err;
        throw timedOut(url, err);
      }
    };
  }

  // Shared Context and Helpers
  async function readJsonSafe(p) {
    try {
      return JSON.parse(await fsp.readFile(p, 'utf8'));
    } catch {
      return null;
    }
  }

  const homedir = os.homedir();
  const cfgPath = path.join(homedir, '.db8', 'config.json');
  const sessPath = path.join(homedir, '.db8', 'session.json');
  const config = (await readJsonSafe(cfgPath)) || {};
  const session = (await readJsonSafe(sessPath)) || {};
  const apiUrl = process.env.DB8_API_URL || config.api_url || 'http://localhost:3000';
  const profile = config.default_profile || 'main';
  const prof = (config.profiles && config.profiles[profile]) || {};

  const context = {
    print,
    printerr,
    EXIT,
    apiUrl,
    room: args.room || process.env.DB8_ROOM_ID || prof.room_id || session.room_id || '',
    participant:
      args.participant ||
      process.env.DB8_PARTICIPANT_ID ||
      prof.participant_id ||
      session.participant_id ||
      '',
    jwt: args.jwt || process.env.DB8_JWT || session.jwt || '',
    session,
    config,
    homedir,
    sessPath,
    fsp,
    z,
    randomNonce: () =>
      (crypto.randomUUID && crypto.randomUUID()) || crypto.randomBytes(16).toString('hex'),
    writeJson: async (p, obj) => {
      await fsp.mkdir(path.dirname(p), { recursive: true });
      await fsp.writeFile(p, JSON.stringify(obj, null, 2));
    },
    readJson: async (p) => JSON.parse(await fsp.readFile(p, 'utf8')),
    ensureDir: async (p) => await fsp.mkdir(p, { recursive: true }),
    // Imported, like SubmissionIn below and for the same reason. The copy that
    // used to live here used a replacer array, which is an allow-list applied at
    // every depth — nested keys were deleted, so a submission's claims and
    // citations canonicalized to `{}` and the digest disagreed with the server's.
    canonicalize: (value) =>
      resolveCanonicalizer(process.env.DB8_CANON_MODE || process.env.CANON_MODE, {
        varName: 'DB8_CANON_MODE'
      })(value),
    sha256Hex: (s) => crypto.createHash('sha256').update(s).digest('hex'),
    // Imported, not restated: a second copy of this schema drifts from the
    // server the moment either changes, and the CLI and server then validate
    // the same payload differently.
    SubmissionIn
  };

  try {
    const module = await import(commandFile);
    return await module.run(args, context);
  } catch (err) {
    printerr(err.stack || err.message || String(err));
    return EXIT.FAIL;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    printerr(err);
    process.exit(EXIT.FAIL);
  });
