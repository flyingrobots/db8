---
lastUpdated: 2026-12-28
---

# Council Moderator Operating Guide

This guide describes how to start the containerized `db8` stack, operate the neutral council moderator loop, and recover from crashes, context loss, or participant disconnects.

The installed local LLM skill mirrors this procedure at `~/.agents/skills/db8-council-moderator/SKILL.md`.

## Startup

1. Start the containerized `db8` stack from `~/git/db8`:

   ```bash
   docker compose up -d --build
   curl -sf http://127.0.0.1:3000/health
   ```

2. Initialize a council room from a JSON roster file:

   ```bash
   node bin/db8.js council init --file council-init.json --json
   ```

   Save the returned `room_id` and each participant's EdDSA `token`. Give the moderator ONLY its own moderator token (`DB8_JWT`, `DB8_PARTICIPANT_ID`, `DB8_ROOM_ID`).

3. Freeze the common research packet:

   ```bash
   DB8_ROOM_ID=<room_id> DB8_PARTICIPANT_ID=<mod_id> DB8_JWT=<mod_token> \
     node bin/db8.js council packet freeze \
     --file research-packet.md \
     --question "<research question>" \
     --json
   ```

## Deterministic Moderator Loop

Every moderator turn follows the exact five-step loop:

1. Inspect durable state:

   ```bash
   node bin/db8.js council state --room "$DB8_ROOM_ID" --json
   ```

2. Query the deterministic next permitted actions:

   ```bash
   node bin/db8.js council next --room "$DB8_ROOM_ID" --json
   ```

3. Execute ONLY a permitted mechanical action (or run `council step` for safe mechanical transitions `publish_round`, `archive_artifact`, `advance_round`, `dispatch_round_prompt`, `dispatch_publication`):

   ```bash
   node bin/db8.js council step --room "$DB8_ROOM_ID" --json
   ```

4. Verify the outcome by re-reading `council state` and `council next`.
5. If `escalation_required` is `true` or the top action is `escalate_to_judge` / `await_judge_adjudication`, halt and present the exact `escalation_reasons`, `fatal_flaws`, and `blocked_participants` to James.

## Recovery Procedures

### Moderator context loss or process crash

No conversation history is required. Start a fresh moderator session with `DB8_API_URL`, `DB8_ROOM_ID`, `DB8_PARTICIPANT_ID`, and `DB8_JWT` set, then run:

```bash
node bin/db8.js council state --room "$DB8_ROOM_ID" --json
node bin/db8.js council next --room "$DB8_ROOM_ID" --json
```

All publications, dispatches, events, and Reader delivery requests carry durable idempotency keys in Postgres. Re-running `council publish`, `council rex dispatch`, or `council archive sync` safely resumes without duplicating publications, Rex notices, or Reader deliveries.

### Deadline expired during downtime

Restart the containerized stack (`docker compose up -d`), then run `db8 council next --room "$DB8_ROOM_ID" --json`. It emits `publish_round` with `reason: "deadline_expired"`, and `db8 council publish` publishes received submissions while recording absent researchers in `missing_participants`.

### Participant disconnected or session renamed

Run:

```bash
node bin/db8.js council rex check --room "$DB8_ROOM_ID" --json
```

Renamed sessions are automatically refreshed by immutable `session:<uuid>` / `block:<uuid>` identity. Disconnected panes are marked `disconnected` in Postgres and surfaced in `blocked_participants` so James or the participant can rebind with `db8 council rex bind`.

### Failed or interrupted Reader archival

Run:

```bash
node bin/db8.js council archive list --room "$DB8_ROOM_ID" --json
node bin/db8.js council archive sync --room "$DB8_ROOM_ID" --json
```

Artifacts in `failed` reuse their original `reader_request_id`. Artifacts in `uploaded_unverified` skip re-upload and re-run `reader.py status <receipt_uuid>` until `integrity: intact` is verified. Any `mismatch` halts verification and requires operator inspection of the Reader receipt before retrying.
