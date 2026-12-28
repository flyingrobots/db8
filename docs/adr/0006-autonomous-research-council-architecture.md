---
lastUpdated: 2026-12-28
---

# ADR-0006: Autonomous Research Council Architecture

**Status:** Accepted

## Context

`db8` is being prepared to run multi-agent architectural research councils featuring four independent LLM researchers in separate Rex sessions, a presiding human judge (James), and a local LLM moderator (`qwen/qwen4-35b-a3b`) with limited context and potential restarts.

Four architectural decisions were required:

1. **Where council state lives:** whether to add a separate local moderator state database (SQLite/JSON) or extend `db8`'s Postgres schema.
2. **How researchers exchange proposals and transcripts:** whether to pass documents through Rex terminal I/O or use `db8`'s HTTP/CLI/MCP machinery as the data plane while keeping Rex as a control plane.
3. **How confidentiality interacts with Reader archival:** whether to upload submissions to Reader's shared inbox as they arrive or defer delivery until simultaneous publication.
4. **How the runtime stack is deployed:** host Postgres vs full Docker containerization.

## Decision

1. **Single source of truth in Postgres.** All council state — frozen packets (`council_packets`), syntheses (`council_syntheses`), judge decisions (`council_decisions`), event log (`council_events`), Rex dispatch ledger (`council_dispatches`), and Reader archival ledger (`council_artifacts`) — lives in `db8`'s existing Postgres database alongside `rooms`, `rounds`, `participants`, `submissions`, `votes`, `verification_verdicts`, and `journals`. A deterministic `GET /rpc/council.next` endpoint computes permitted transitions directly from durable state.
2. **Hybrid db8 data plane + Rex control plane.** Proposals, claim trees, cross-examinations, votes, verdicts, and published transcripts travel strictly through authenticated `db8` endpoints (`EdDSA` JWTs, `db8 council` CLI, or `db8-mcp`). Rex (`server/council/rex.js`) handles session discovery, immutable `session:<uuid>` / `block:<uuid>` binding, disconnect/rename detection, durable bundle file drops, and concise idempotent phase notices.
3. **Confidentiality-deferred Reader inbox archival.** Submissions are stored in `council_artifacts` with `archival_status = 'staged_confidential'` while their round is in `submit` and excluded from `GET /rpc/council.artifacts`. Simultaneous publication atomically transitions them to `pending`, after which `server/council/reader.js` preserves original bytes, delivers to Reader's inbox with a stable retry `request_id`, verifies exact receipt UUID and `integrity: intact`, and records verification evidence.
4. **Full Docker containerization with least-privilege `db8_app` role.** `Dockerfile` and `docker-compose.yml` run Postgres 16 (`pgmq`), `db-init`, `api`, and `watcher` in containers with named volumes (`db8_pgdata`, `db8_keys`), eliminating host Postgres dependencies. `db-init` runs migrations as `postgres` and provisions the non-superuser `db8_app` role (`NOSUPERUSER NOBYPASSRLS`); `api` and `watcher` connect strictly as `db8_app` so Postgres enforces `FORCE ROW LEVEL SECURITY` and `security_invoker` views at the database layer rather than relying on application-layer filtering alone.

## Consequences

**Positive:**

- A fresh moderator context or restarted process recovers complete state and exact next permitted actions from one `council.state` + `council.next` pair with zero drift between two stores.
- Submission confidentiality is enforced by Postgres + authenticated HTTP routes rather than terminal discipline, and unpublished submissions never leak into Reader's shared inbox.
- Structured claim trees and claim-path cross-examinations reuse `db8`'s existing canonicalizer, `validateTerm`, `paths.js`, and Ed25519 journal machinery.
- Zero local Postgres setup is needed on the host workstation.

**Negative and costs:**

- Council operations require a reachable Postgres container; unlike legacy `db8` demo routes, `/rpc/council.*` fails closed with `503 database_unavailable` when no database is configured.
- Deferring Reader inbox upload until round publication means an unpublished draft's durability during the `submit` window relies on the containerized Postgres volume (`db8_pgdata`) rather than Reader's inbox until the round publishes.
- The Rex and Reader adapters invoke host CLIs (`rex`, `reader.py`) from the host-side `db8 council` CLI against the containerized `api`, so operator/moderator CLI runs happen on the host rather than inside the `api` container.

## Alternatives Considered

- **Separate SQLite/JSON moderator state store:** Rejected because a second source of truth diverges from `db8` rounds, votes, and submissions during crashes or watcher ticks, risking duplicate publications or split-brain state.
- **Pure Rex terminal I/O for debate payloads:** Rejected because scraping terminal history is brittle, risks leaking competing submissions across panes, loses structured claim trees, and fails under context-window truncation or busy panes.
- **Immediate Reader upload during `submit` phase:** Rejected because Reader's inbox is a shared host vault; uploading before simultaneous publication would allow a researcher with Reader access to read competing unpublished proposals.
