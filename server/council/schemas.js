import { z } from 'zod';
import { Claim, Citation } from '../schemas.js';
import { parsePath, formatPath } from '../claims/paths.js';

export const CouncilParticipantInput = z
  .object({
    anon_name: z.string().min(1).max(64),
    display_name: z.string().min(1).max(128).optional(),
    role: z.enum(['judge', 'moderator', 'debater', 'host']),
    rex_session_id: z.string().min(1).max(256).optional(),
    rex_window_id: z.string().min(1).max(256).optional(),
    rex_pane_id: z.string().min(1).max(256).optional(),
    rex_label: z.string().min(1).max(128).optional()
  })
  .strict();

export const CouncilInitIn = z
  .object({
    topic: z.string().min(3).max(500),
    research_question: z.string().min(3).max(4000).optional(),
    participants: z.array(CouncilParticipantInput).min(2).max(64),
    submit_minutes: z.number().int().min(1).max(1440).optional().default(30),
    continue_vote_seconds: z.number().int().min(10).max(3600).optional().default(300),
    max_rounds: z.number().int().min(1).max(20).optional().default(3),
    require_auth: z.boolean().optional().default(true),
    attribution_mode: z.enum(['masked', 'real']).optional().default('real'),
    token_ttl_seconds: z
      .number()
      .int()
      .min(60)
      .max(86400 * 7)
      .optional()
      .default(86400),
    client_nonce: z.string().min(8).max(128)
  })
  .strict()
  .refine((v) => v.participants.filter((p) => p.role === 'judge').length === 1, {
    message: 'council requires exactly one judge participant',
    path: ['participants']
  })
  .refine((v) => v.participants.filter((p) => p.role === 'debater').length >= 1, {
    message: 'council requires at least one debater (researcher) participant',
    path: ['participants']
  })
  .refine((v) => new Set(v.participants.map((p) => p.anon_name)).size === v.participants.length, {
    message: 'participant anon_name values must be unique',
    path: ['participants']
  });

export const SourceRevision = z
  .object({
    source: z.string().min(1).max(500),
    revision: z.string().min(1).max(256),
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/i, 'sha256 must be 64 hex characters')
      .optional()
  })
  .strict();

export const CouncilPacketFreezeIn = z
  .object({
    room_id: z.guid(),
    research_question: z.string().min(3).max(4000),
    packet_text: z.string().min(1).max(500000),
    source_revisions: z.array(SourceRevision).default([]),
    frozen_by: z.guid().optional(),
    idempotency_key: z.string().min(8).max(128).optional()
  })
  .strict();

export const ClaimReference = z
  .object({
    submission_id: z.guid(),
    claim_id: z.string().min(1),
    claim_path: z
      .string()
      .refine((v) => parsePath(v) !== null, { message: 'claim_path must be a valid term path' })
      .transform((v) => formatPath(parsePath(v)))
      .optional(),
    relation: z.enum([
      'strongest',
      'reconstruct',
      'challenge',
      'counterexample',
      'contradiction',
      'improvement',
      'concession'
    ]),
    note: z.string().min(1).max(4000),
    fatal_flaw: z.boolean().optional().default(false)
  })
  .strict();

export const ProposalBody = z
  .object({
    recommendations: z.array(z.string().min(1)).min(1),
    supporting_evidence: z.array(z.string().min(1)).min(1),
    assumptions: z.array(z.string().min(1)).min(1),
    alternatives: z.array(z.string().min(1)).min(1),
    invariants: z.array(z.string().min(1)).min(1),
    failure_scenarios: z.array(z.string().min(1)).min(1),
    weaknesses: z.array(z.string().min(1)).min(1),
    change_conditions: z.array(z.string().min(1)).min(1),
    demands_immediate_adoption: z.boolean().optional().default(false)
  })
  .strict();

export const CrossExamBody = z
  .object({
    strongest_competing_arguments: z.array(z.string().min(1)).min(1),
    opposing_reconstructions: z.array(z.string().min(1)).min(1),
    challenged_assumptions: z.array(z.string().min(1)).default([]),
    counterexamples: z
      .array(
        z
          .object({
            target_submission_id: z.guid().optional(),
            target_claim_id: z.string().min(1).optional(),
            target_claim_path: z
              .string()
              .refine((v) => parsePath(v) !== null, {
                message: 'target_claim_path must be a valid term path'
              })
              .transform((v) => formatPath(parsePath(v)))
              .optional(),
            description: z.string().min(1).max(8000),
            fatal_flaw: z.boolean().default(false)
          })
          .strict()
      )
      .default([]),
    contradictions: z.array(z.string().min(1)).default([]),
    proposed_improvements: z.array(z.string().min(1)).default([]),
    concessions: z.array(z.string().min(1)).default([]),
    claim_references: z.array(ClaimReference).default([]),
    demands_immediate_adoption: z.boolean().optional().default(false)
  })
  .strict();

export const SynthesisChallengeBody = z
  .object({
    synthesis_id: z.guid(),
    challenges: z.array(z.string().min(1)).default([]),
    counterexamples: z
      .array(
        z
          .object({
            description: z.string().min(1).max(8000),
            fatal_flaw: z.boolean().default(false)
          })
          .strict()
      )
      .default([]),
    concessions: z.array(z.string().min(1)).default([]),
    minority_objections: z.array(z.string().min(1)).default([]),
    claim_references: z.array(ClaimReference).default([]),
    demands_immediate_adoption: z.boolean().optional().default(false)
  })
  .strict();

export const CouncilSubmissionIn = z
  .object({
    room_id: z.guid(),
    round_id: z.guid(),
    author_id: z.guid(),
    submission_kind: z.enum(['proposal', 'cross_examination', 'synthesis_challenge']),
    content: z.string().min(1).max(100000),
    claims: z.array(Claim).min(1).max(50),
    citations: z.array(Citation).min(1),
    structured_body: z.unknown(),
    client_nonce: z.string().min(8).max(128)
  })
  .strict()
  .superRefine((val, ctx) => {
    const parser =
      val.submission_kind === 'proposal'
        ? ProposalBody
        : val.submission_kind === 'cross_examination'
          ? CrossExamBody
          : SynthesisChallengeBody;
    const res = parser.safeParse(val.structured_body);
    if (!res.success) {
      for (const issue of res.error.issues) {
        ctx.addIssue({
          code: 'custom',
          path: ['structured_body', ...issue.path],
          message: issue.message
        });
      }
    }
  });

export const CouncilPublishIn = z
  .object({
    room_id: z.guid(),
    round_id: z.guid().optional(),
    actor_id: z.guid().optional(),
    idempotency_key: z.string().min(8).max(128).optional()
  })
  .strict();

export const CouncilAdvanceIn = z
  .object({
    room_id: z.guid(),
    round_id: z.guid().optional(),
    next_round_kind: z.enum(['research', 'cross_examination', 'synthesis']).optional(),
    submit_minutes: z.number().int().min(1).max(1440).optional(),
    actor_id: z.guid().optional(),
    idempotency_key: z.string().min(8).max(128).optional()
  })
  .strict();

export const CouncilSynthesisIn = z
  .object({
    room_id: z.guid(),
    round_id: z.guid(),
    author_id: z.guid(),
    candidate_design: z.string().min(1).max(100000),
    surviving_arguments: z.array(z.string().min(1)).min(1),
    rejected_alternatives: z.array(z.string().min(1)).default([]),
    minority_opinions: z.array(z.string().min(1)).default([]),
    unresolved_disagreements: z.array(z.string().min(1)).default([]),
    supporting_evidence: z.array(z.string().min(1)).default([]),
    provenance: z.record(z.string(), z.unknown()).default({}),
    client_nonce: z.string().min(8).max(128)
  })
  .strict();

export const CouncilDecisionIn = z
  .object({
    room_id: z.guid(),
    round_id: z.guid().optional(),
    judge_id: z.guid(),
    decision_kind: z.enum([
      'ruling',
      'budget_extension',
      'final_adoption',
      'escalation_resolution'
    ]),
    summary: z.string().min(1).max(2000),
    ruling: z.string().min(1).max(50000),
    extra_rounds: z.number().int().min(0).max(10).optional().default(0),
    rejected_alternatives: z.array(z.string().min(1)).default([]),
    minority_opinions: z.array(z.string().min(1)).default([]),
    unresolved_disagreements: z.array(z.string().min(1)).default([]),
    provenance: z.record(z.string(), z.unknown()).default({}),
    client_nonce: z.string().min(8).max(128)
  })
  .strict();

export const CouncilParticipantBindIn = z
  .object({
    room_id: z.guid(),
    participant_id: z.guid(),
    rex_session_id: z.string().min(1).max(256).optional(),
    rex_window_id: z.string().min(1).max(256).optional(),
    rex_pane_id: z.string().min(1).max(256).optional(),
    rex_label: z.string().min(1).max(128).optional(),
    connection_status: z.enum(['bound', 'active', 'busy', 'disconnected', 'blocked']).optional(),
    status_reason: z.string().max(500).optional()
  })
  .strict();

export const CouncilAckIn = z
  .object({
    room_id: z.guid(),
    participant_id: z.guid(),
    dispatch_id: z.guid().optional(),
    idempotency_key: z.string().min(1).max(256).optional(),
    note: z.string().max(1000).optional()
  })
  .strict();

export const CouncilDispatchRecordIn = z
  .object({
    room_id: z.guid(),
    round_id: z.guid().optional(),
    participant_id: z.guid(),
    dispatch_kind: z.string().min(1).max(64),
    idempotency_key: z.string().min(4).max(256),
    rex_session_id: z.string().max(256).optional(),
    rex_pane_id: z.string().max(256).optional(),
    payload_sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/i)
      .optional(),
    status: z.enum(['pending', 'sent', 'acknowledged', 'failed', 'disconnected']),
    last_error: z.string().max(2000).optional()
  })
  .strict();

export const CouncilArtifactRecordIn = z
  .object({
    room_id: z.guid(),
    artifact_id: z.guid(),
    archival_status: z.enum([
      'staged_confidential',
      'pending',
      'uploaded_unverified',
      'verified',
      'failed',
      'mismatch'
    ]),
    reader_receipt_uuid: z.guid().optional(),
    reader_document_path: z.string().max(4000).optional(),
    integrity_status: z.string().max(64).optional(),
    verification_evidence: z.record(z.string(), z.unknown()).optional(),
    last_error: z.string().max(2000).optional()
  })
  .strict();

export const CouncilArtifactCreateIn = z
  .object({
    room_id: z.guid(),
    round_id: z.guid().optional(),
    author_id: z.guid().optional(),
    artifact_kind: z.enum([
      'research_packet',
      'submission',
      'revision',
      'rebuttal',
      'counterexample',
      'research_report',
      'supporting_evidence',
      'decision_record',
      'minority_opinion',
      'synthesis_intermediate',
      'final_design',
      'round_journal'
    ]),
    round_idx: z.number().int().min(0).optional().default(0),
    revision: z.number().int().min(1).optional().default(1),
    title: z.string().min(1).max(500),
    filename: z.string().min(1).max(256),
    raw_content: z.string().min(1).max(500000),
    provenance: z.record(z.string(), z.unknown()).optional().default({}),
    confidential_until_published: z.boolean().optional().default(false),
    idempotency_key: z.string().min(4).max(256)
  })
  .strict();
