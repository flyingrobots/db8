---
lastUpdated: 2026-12-28
tags: [spec]
---

# Autonomous Research Council Protocol

This document specifies how `db8` operates an autonomous, multi-agent research council with a neutral moderator and a presiding judge.

## Architecture: db8 Data Plane, Rex Control Plane

The council separates debate content from terminal coordination:

- **db8 HTTP API and Postgres (data plane, single source of truth):** stores the frozen research packet, participant roster, EdDSA authentication tokens, confidential submissions, structured claim trees, claim-path cross-examinations, continuation votes, syntheses, judge decisions, durable event log, dispatch ledger, and Reader archival ledger.
- **Rex CLI (control plane):** binds each participant to immutable `session:<uuid>` and `block:<uuid>` identities, checks liveness and renamed sessions, writes published bundle files to disk, and sends concise structured phase notices. Terminal history is never used as a submission transport.
- **Reader inbox (archival plane):** preserves exact original bytes for every council artifact with verified `integrity: intact` receipts. Delivery stops at Reader's inbox (`awaiting_filing`); the moderator never triggers librarian filing.

See [ADR-0006](adr/0006-autonomous-research-council-architecture.md) for the rationale and trade-offs.

## Containerized Stack

Run the entire backend in Docker containers (Postgres 16 + `pgmq`, schema initializer, Express API, and round watcher). Do not install or run local Postgres on the host.

```bash
docker compose up -d --build
```

Services started:

| Service   | Role                                                                                       | Default port      |
| --------- | ------------------------------------------------------------------------------------------ | ----------------- |
| `db`      | Postgres 16 with `pgmq` and persistent `db8_pgdata` volume                                 | `127.0.0.1:54329` |
| `db-init` | One-shot superuser container applying `scripts/prepare-db.js` and provisioning `db8_app`   | —                 |
| `api`     | Express RPC server (`server/rpc.js`) connecting as non-superuser `db8_app` (`NOBYPASSRLS`) | `127.0.0.1:3000`  |
| `watcher` | Round publisher and Ed25519 journal signer (`server/watcher.js`) connecting as `db8_app`   | —                 |

Verify health:

```bash
curl -sf http://127.0.0.1:3000/health
```

## Roles and Authority Boundaries

| Role        | Permitted actions                                                                                       | Mechanically forbidden                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `judge`     | Sole final decision authority (`council.decide`), claim verdicts (`verify.submit`), budget extensions   | —                                                                                          |
| `moderator` | Freeze packet, publish due rounds, advance within budget, dispatch Rex notices, sync Reader, synthesize | Voting (`moderator_cannot_vote`), verdicts (`reporter_role_denied`), judge decisions (403) |
| `debater`   | Submit proposals, cross-examinations, synthesis challenges, continuation votes, acknowledgments         | Reading unpublished competing submissions (403), publishing, judge decisions (403)         |

## Lifecycle and Invariants

1. **Preparation (`POST /rpc/council.init`, `POST /rpc/council.packet.freeze`):**
   - Registers named participants, roles, Rex bindings, deadlines, and round budget (`max_rounds`, default `3`).
   - Issues signed Ed25519 (`EdDSA`) Bearer JWTs scoped to `(room_id, participant_id, role)`.
   - Freezes the common research packet with exact SHA-256 digest and source revisions. Submissions are refused (`409 packet_not_frozen`) until frozen; re-freezing with altered bytes is refused (`409 packet_already_frozen`).
2. **Independent Research (`POST /rpc/council.submit`):**
   - Validates prose, structured claim trees (`validateTerm`), citations, and all 8 required proposal sections (`recommendations`, `supporting_evidence`, `assumptions`, `alternatives`, `invariants`, `failure_scenarios`, `weaknesses`, `change_conditions`).
   - Enforces confidentiality: `GET /rpc/submission.get` denies non-authors (`403 unpublished_submission_denied`), `/rpc/council.state` omits unpublished bodies, and Reader artifacts stay in `staged_confidential` until publication.
   - Enforces duplicate handling: identical nonce + document is idempotent; same nonce + different document returns `409 nonce_reused`; fresh nonce before publish replaces with incremented `version`; replacement after publish returns `409 submission_closed`.
3. **Simultaneous Publication (`POST /rpc/council.publish`):**
   - Allowed only when every `debater` has submitted or `submit_deadline_unix` has expired (`409 publish_precondition_not_met` otherwise).
   - Records `missing_participants` explicitly, preserves submissions verbatim, releases `staged_confidential` artifacts to `pending`, and is strictly idempotent on retry.
4. **Cross-Examination (`POST /rpc/council.advance`, `POST /rpc/council.submit`):**
   - Validates every `claim_references` entry against published submissions and exact term paths via `server/claims/paths.js`.
   - Harvests any `fatal_flaw: true` counterexample into `fatal_flaws` and preserves a dedicated `counterexample` archival artifact.
5. **Synthesis (`POST /rpc/council.synthesis`):**
   - Stores candidate design alongside surviving arguments, rejected alternatives, minority opinions, unresolved disagreements, supporting evidence, and provenance.
6. **Adjudication (`POST /rpc/council.decide`):**
   - Enforces `role === 'judge'` (`403 judge_authority_required`).
   - When a minority demonstrates a fatal flaw, a majority demands immediate adoption, or the round budget is exhausted, `GET /rpc/council.next` emits `escalate_to_judge` and refuses automatic adoption or round-budget overrun.

## Database-Level Row Security (`db8_app`)

- `db-init` connects as `postgres` strictly for schema migrations and provisioning, creating the least-privilege application role `db8_app` (`LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`) with password from `DB8_APP_PASSWORD`.
- Both `api` and `watcher` connect exclusively as `db8_app`. All views run with `security_invoker = true, security_barrier = true`, and sensitive tables (`submissions`, `council_artifacts`, `verification_verdicts`, `final_votes`, `scores`, `admin_audit_log`) enforce `FORCE ROW LEVEL SECURITY`.
- Direct `SELECT` by `db8_app` on unpublished `submissions` or `staged_confidential` `council_artifacts` returns zero rows unless transaction-local `db8.participant_id` matches the author; direct writes to those tables are denied by Postgres and must pass through `SECURITY DEFINER` RPCs.

## Reader Confidentiality Trust Assumptions

- Unpublished submissions are never sent to Reader's shared inbox while their round is in `submit`. They remain in Postgres with `archival_status = 'staged_confidential'` and are hidden at the database layer by RLS as well as excluded from `GET /rpc/council.artifacts`.
- Upon publication (`phase = 'published'`), Postgres transitions those artifacts to `pending` via `council_artifacts_release_round`. Only then does `db8 council archive sync` write staging bytes, invoke `reader.py ingest`, capture the receipt UUID, verify `reader.py status <uuid>` reports matching `id` and `integrity: intact`, and persist verification evidence.
- Trust assumption: competing researchers do not hold Postgres superuser credentials (`postgres`) or host root access to the moderator's staging directory.

## Evidence in the Test Suite

- `server/test/hardening.council.prereqs.test.js` — EdDSA JWTs, actor mismatch, unpublished submission denial, journal core-hash binding and pinned `--pubkey`, fail-closed reads.
- `server/test/rls.enforcement.test.js` — non-superuser `db8_app` role (`NOSUPERUSER NOBYPASSRLS`), `FORCE ROW LEVEL SECURITY`, `security_invoker` views, DB-level blind submission & confidential artifact isolation, direct write denial, full HTTP council lifecycle and `watcher` tick under `db8_app`.
- `server/test/council.protocol.test.js` — packet freeze immutability, confidentiality, early and deadline publication, missing participants, duplicate handling, claim-path cross-exam validation, minority fatal-flaw escalation, moderator non-voting, round-budget enforcement, prompt-injection isolation, synthesis, and sole judge authority.
- `server/test/council.integrations.test.js` — Rex discovery, rename handling, disconnect detection, crash-safe duplicate suppression, Reader upload-failure retention, unverified-UUID pending state, mismatched-UUID rejection, intact verification, confidential deferral, and `db8 council` CLI end-to-end.
