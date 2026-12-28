import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {
  discoverRexSessions,
  inspectRexBinding,
  dispatchCouncilNotice
} from '../../server/council/rex.js';
import { syncRoomArtifacts } from '../../server/council/reader.js';

function createApiFetch({ apiUrl, jwt }) {
  const base = apiUrl.replace(/\/$/, '');
  return async function apiFetch(endpoint, body = null) {
    const headers = { 'content-type': 'application/json' };
    if (jwt) headers.authorization = `Bearer ${jwt}`;
    const res = await fetch(`${base}${endpoint}`, {
      method: body === null ? 'GET' : 'POST',
      headers,
      body: body === null ? undefined : JSON.stringify(body)
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.ok === false) {
      const err = new Error(json?.message || json?.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  };
}

function councilHelp(print) {
  print(`db8 council — Autonomous research council control plane
Usage: db8 council <subcommand> [options]

Subcommands:
  init --file <init.json>                         Create council room, roster, and signed tokens
  state --room <uuid>                             Machine-readable durable council state
  next --room <uuid>                              Deterministic next permitted actions
  packet freeze --room <uuid> --file <md> --question <text> [--revisions <json>]
  submit --room <uuid> --round <uuid> --file <json>
  publish --room <uuid> [--round <uuid>]          Simultaneously publish round (idempotent)
  advance --room <uuid> [--round <uuid>] [--kind research|cross_examination|synthesis]
  synthesis --room <uuid> --round <uuid> --file <json>
  decide --room <uuid> --file <json>              Record judge decision (judge role only)
  ack --room <uuid> [--dispatch <uuid>] [--key <idempotency_key>]
  rex discover                                    List Rex sessions and panes
  rex bind --room <uuid> --participant <uuid> --session <sid> --pane <bid> [--label <lbl>]
  rex check --room <uuid>                         Verify liveness/renames of bound Rex panes
  rex dispatch --room <uuid> --kind <kind> [--workdir <dir>]
  archive list --room <uuid> [--all]              List council artifacts and Reader status
  archive sync --room <uuid> [--reader-root <dir>] [--workdir <dir>]
  step --room <uuid> [--reader-root <dir>] [--workdir <dir>]
`);
}

export async function run(args, context) {
  const { print, printerr, EXIT, apiUrl, room, participant, jwt, randomNonce } = context;
  const sub = args._[1];
  const sub2 = args._[2];

  if (!sub || sub === 'help' || args.help) {
    councilHelp(print);
    return EXIT.OK;
  }

  const apiFetch = createApiFetch({ apiUrl, jwt });
  const workDir = args.workdir || path.join(os.tmpdir(), 'db8-council-work');
  const readerOpts = args['reader-root'] ? { readerRoot: String(args['reader-root']) } : {};

  const emit = (obj) => {
    print(JSON.stringify(obj, null, args.json ? 0 : 2));
  };

  try {
    if (sub === 'init') {
      if (!args.file) {
        printerr('council init requires --file <init.json>');
        return EXIT.VALIDATION;
      }
      const payload = JSON.parse(await fs.readFile(String(args.file), 'utf8'));
      if (!payload.client_nonce) payload.client_nonce = args.nonce || randomNonce();
      const res = await apiFetch('/rpc/council.init', payload);
      emit(res);
      return EXIT.OK;
    }

    if (sub === 'rex' && sub2 === 'discover') {
      const res = await discoverRexSessions();
      emit(res);
      return res.ok ? EXIT.OK : EXIT.FAIL;
    }

    if (!room) {
      printerr('Missing --room <uuid> (or DB8_ROOM_ID)');
      return EXIT.VALIDATION;
    }

    if (sub === 'state') {
      const res = await apiFetch(`/rpc/council.state?room_id=${encodeURIComponent(room)}`, null);
      emit(res);
      return EXIT.OK;
    }

    if (sub === 'next') {
      const res = await apiFetch(`/rpc/council.next?room_id=${encodeURIComponent(room)}`, null);
      emit(res);
      return EXIT.OK;
    }

    if (sub === 'packet' && sub2 === 'freeze') {
      if (!args.file || !args.question) {
        printerr('council packet freeze requires --file <packet.md> and --question <text>');
        return EXIT.VALIDATION;
      }
      const packetText = await fs.readFile(String(args.file), 'utf8');
      const sourceRevisions = args.revisions
        ? JSON.parse(await fs.readFile(String(args.revisions), 'utf8'))
        : [];
      const res = await apiFetch('/rpc/council.packet.freeze', {
        room_id: room,
        research_question: String(args.question),
        packet_text: packetText,
        source_revisions: sourceRevisions,
        ...(participant ? { frozen_by: participant } : {})
      });
      emit(res);
      return EXIT.OK;
    }

    if (sub === 'submit') {
      if (!args.file) {
        printerr('council submit requires --file <submission.json>');
        return EXIT.VALIDATION;
      }
      const doc = JSON.parse(await fs.readFile(String(args.file), 'utf8'));
      const payload = {
        room_id: room,
        round_id: args.round || doc.round_id,
        author_id: participant || doc.author_id,
        submission_kind: doc.submission_kind || 'proposal',
        content: doc.content,
        claims: doc.claims,
        citations: doc.citations,
        structured_body: doc.structured_body,
        client_nonce: args.nonce || doc.client_nonce || randomNonce()
      };
      const res = await apiFetch('/rpc/council.submit', payload);
      emit(res);
      return EXIT.OK;
    }

    if (sub === 'publish') {
      const res = await apiFetch('/rpc/council.publish', {
        room_id: room,
        ...(args.round ? { round_id: String(args.round) } : {}),
        ...(participant ? { actor_id: participant } : {})
      });
      emit(res);
      return EXIT.OK;
    }

    if (sub === 'advance') {
      const res = await apiFetch('/rpc/council.advance', {
        room_id: room,
        ...(args.round ? { round_id: String(args.round) } : {}),
        ...(args.kind ? { next_round_kind: String(args.kind) } : {}),
        ...(participant ? { actor_id: participant } : {})
      });
      emit(res);
      return EXIT.OK;
    }

    if (sub === 'synthesis') {
      if (!args.file) {
        printerr('council synthesis requires --file <synthesis.json>');
        return EXIT.VALIDATION;
      }
      const doc = JSON.parse(await fs.readFile(String(args.file), 'utf8'));
      const res = await apiFetch('/rpc/council.synthesis', {
        ...doc,
        room_id: room,
        round_id: args.round || doc.round_id,
        author_id: participant || doc.author_id,
        client_nonce: args.nonce || doc.client_nonce || randomNonce()
      });
      emit(res);
      return EXIT.OK;
    }

    if (sub === 'decide') {
      if (!args.file) {
        printerr('council decide requires --file <decision.json>');
        return EXIT.VALIDATION;
      }
      const doc = JSON.parse(await fs.readFile(String(args.file), 'utf8'));
      const res = await apiFetch('/rpc/council.decide', {
        ...doc,
        room_id: room,
        judge_id: participant || doc.judge_id,
        client_nonce: args.nonce || doc.client_nonce || randomNonce()
      });
      emit(res);
      return EXIT.OK;
    }

    if (sub === 'ack') {
      if (!participant) {
        printerr('council ack requires --participant <uuid> (or DB8_PARTICIPANT_ID)');
        return EXIT.VALIDATION;
      }
      const res = await apiFetch('/rpc/council.ack', {
        room_id: room,
        participant_id: participant,
        ...(args.dispatch ? { dispatch_id: String(args.dispatch) } : {}),
        ...(args.key ? { idempotency_key: String(args.key) } : {})
      });
      emit(res);
      return EXIT.OK;
    }

    if (sub === 'rex' && sub2 === 'bind') {
      if (!participant) {
        printerr('council rex bind requires --participant <uuid>');
        return EXIT.VALIDATION;
      }
      const res = await apiFetch('/rpc/council.participant.bind', {
        room_id: room,
        participant_id: participant,
        ...(args.session ? { rex_session_id: String(args.session) } : {}),
        ...(args.window ? { rex_window_id: String(args.window) } : {}),
        ...(args.pane ? { rex_pane_id: String(args.pane) } : {}),
        ...(args.label ? { rex_label: String(args.label) } : {}),
        connection_status: args.status ? String(args.status) : 'bound'
      });
      emit(res);
      return EXIT.OK;
    }

    if (sub === 'rex' && sub2 === 'check') {
      const state = await apiFetch(`/rpc/council.state?room_id=${encodeURIComponent(room)}`, null);
      const checks = [];
      for (const p of state.participants || []) {
        if (!p.rex_session_id && !p.rex_pane_id) continue;
        const insp = await inspectRexBinding(p);
        const status = insp.ok ? 'active' : insp.status;
        if (insp.renamed || !insp.ok || p.connection_status !== status) {
          await apiFetch('/rpc/council.participant.bind', {
            room_id: room,
            participant_id: p.participant_id,
            ...(insp.current_label ? { rex_label: insp.current_label } : {}),
            connection_status: status === 'unbound' ? 'blocked' : status,
            status_reason: insp.ok
              ? insp.renamed
                ? `Renamed to ${insp.current_label}`
                : 'Verified reachable'
              : insp.reason
          });
        }
        checks.push({
          participant_id: p.participant_id,
          anon_name: p.anon_name,
          ...insp
        });
      }
      emit({ ok: true, checks });
      return EXIT.OK;
    }

    if (sub === 'rex' && sub2 === 'dispatch') {
      const state = await apiFetch(`/rpc/council.state?room_id=${encodeURIComponent(room)}`, null);
      const kind = String(args.kind || `round_${state.current_round?.idx ?? 0}_prompt`);
      const packetText = args['packet-file']
        ? await fs.readFile(String(args['packet-file']), 'utf8')
        : null;
      const res = await dispatchCouncilNotice({
        apiFetch,
        roomId: room,
        state,
        dispatchKind: kind,
        workDir,
        packetText
      });
      emit(res);
      return res.ok ? EXIT.OK : EXIT.FAIL;
    }

    if (sub === 'archive' && sub2 === 'list') {
      const q = `/rpc/council.artifacts?room_id=${encodeURIComponent(room)}${args.all ? '&include_verified=1' : ''}`;
      const res = await apiFetch(q, null);
      emit({
        ok: true,
        count: res.artifacts.length,
        artifacts: res.artifacts.map((a) => ({
          id: a.id,
          artifact_kind: a.artifact_kind,
          title: a.title,
          archival_status: a.archival_status,
          integrity_status: a.integrity_status,
          reader_request_id: a.reader_request_id,
          reader_receipt_uuid: a.reader_receipt_uuid,
          last_error: a.last_error
        }))
      });
      return EXIT.OK;
    }

    if (sub === 'archive' && sub2 === 'sync') {
      const res = await syncRoomArtifacts({
        apiFetch,
        roomId: room,
        stagingDir: path.join(workDir, 'reader-staging'),
        readerOpts
      });
      emit(res);
      return res.ok ? EXIT.OK : EXIT.FAIL;
    }

    if (sub === 'step') {
      const next = await apiFetch(`/rpc/council.next?room_id=${encodeURIComponent(room)}`, null);
      const top = (next.permitted_actions || [])[0];
      if (!top) {
        emit({ ok: true, action_taken: 'none', next });
        return EXIT.OK;
      }
      if (top.action === 'publish_round') {
        const outcome = await apiFetch('/rpc/council.publish', {
          room_id: room,
          round_id: top.round_id,
          ...(participant ? { actor_id: participant } : {})
        });
        emit({ ok: true, action_taken: 'publish_round', outcome });
        return EXIT.OK;
      }
      if (top.action === 'archive_artifact') {
        const outcome = await syncRoomArtifacts({
          apiFetch,
          roomId: room,
          stagingDir: path.join(workDir, 'reader-staging'),
          readerOpts
        });
        emit({ ok: outcome.ok, action_taken: 'archive_artifact', outcome });
        return outcome.ok ? EXIT.OK : EXIT.FAIL;
      }
      if (top.action === 'advance_round') {
        const outcome = await apiFetch('/rpc/council.advance', {
          room_id: room,
          ...(participant ? { actor_id: participant } : {})
        });
        emit({ ok: true, action_taken: 'advance_round', outcome });
        return EXIT.OK;
      }
      if (top.action === 'dispatch_round_prompt' || top.action === 'dispatch_publication') {
        const state = await apiFetch(
          `/rpc/council.state?room_id=${encodeURIComponent(room)}`,
          null
        );
        const outcome = await dispatchCouncilNotice({
          apiFetch,
          roomId: room,
          state,
          dispatchKind: top.dispatch_kind,
          workDir
        });
        emit({ ok: outcome.ok, action_taken: top.action, outcome });
        return outcome.ok ? EXIT.OK : EXIT.FAIL;
      }
      // Escalations, waiting states, freeze_packet, complete: do not guess — report deterministically
      emit({ ok: true, action_taken: 'halt_for_operator', recommended: top, next });
      return EXIT.OK;
    }

    printerr(`Unknown council subcommand: ${sub} ${sub2 || ''}`);
    return EXIT.NOT_FOUND;
  } catch (err) {
    const out = err?.body || { ok: false, error: err?.message || String(err) };
    if (args.json) print(JSON.stringify(out));
    else printerr(JSON.stringify(out, null, 2));
    if (err?.status === 401 || err?.status === 403) return EXIT.AUTH;
    if (err?.status === 404) return EXIT.NOT_FOUND;
    if (err?.status === 400 || err?.status === 409) return EXIT.VALIDATION;
    return EXIT.NETWORK;
  }
}
