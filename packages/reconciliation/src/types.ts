import { AppError, type Money } from '@app/core';

export type Rail = 'bank_ach' | 'card_network' | 'card_issuing';
/** The rails that carry settlement expectations. card_issuing (split 15) settles 14's posted
 * card movements instead, so it never records one — the database CHECK refuses it too. */
export type ExpectationRail = Exclude<Rail, 'card_issuing'>;
export type ReconRecordType = 'settlement' | 'return' | 'chargeback' | 'fee' | 'adjustment' | 'representment';
export type MatchPass = 'P1' | 'P2' | 'P4' | 'P5';

export type BreakClassification =
  | 'unmatched_in_file'
  | 'unmatched_in_ledger'
  | 'amount_mismatch'
  | 'duplicate_in_file'
  | 'stale_pending';

export type BreakState = 'open' | 'assigned' | 'pending_approval' | 'resolved' | 'auto_resolved';

export type ResolutionAction =
  | 'match_to_expectation'
  | 'reclassify_to_account'
  | 'write_off'
  | 'route_to_returns'
  | 'dismiss_duplicate'
  | 'no_action_required';

/** §4.3 — one normalized settlement-file record. `raw` holds normalized fields only. */
export interface NormalizedRecord {
  seqInFile: number;
  railReference?: string | undefined;
  batchReference?: string | undefined;
  direction: 'inbound' | 'outbound';
  grossAmountCents: Money;
  feeCents: Money;
  netAmountCents: Money; // invariant: net + fee === gross
  currency: 'USD';
  effectiveDate: string; // YYYY-MM-DD
  recordType: ReconRecordType;
  returnCode?: string | undefined;
  counterpartyRef?: string | undefined;
  raw: Record<string, string | number>;
}

export interface ParsedFile {
  businessDate: string; // '' only for a legitimately empty file
  declaredCount?: number;
  declaredTotalCents?: Money;
  records: NormalizedRecord[];
}

export interface SettlementFileParser {
  readonly rail: Rail;
  /** Throws FileUnparsable / FileTruncated. Never returns partial output. */
  parse(bytes: Buffer): ParsedFile;
}

/** What `matchRecords` needs from one side. `id` is whatever identity the caller
 * will use to apply the outcome (recon_records.id in production, anything in tests). */
export interface MatchInputRecord {
  id: string;
  recordSha256: string;
  railReference?: string | null;
  batchReference?: string | null;
  direction: 'inbound' | 'outbound';
  grossAmountCents: Money;
  netAmountCents: Money;
  recordType: ReconRecordType;
  counterpartyRef?: string | null;
  effectiveDate: string; // YYYY-MM-DD
}

export interface OpenExpectation {
  id: string;
  refId: string;
  railReference?: string | null;
  batchReference?: string | null;
  direction: 'inbound' | 'outbound';
  amountCents: Money;
  counterpartyRef?: string | null;
  initiatedAt: Date;
  expectedBy: Date;
}

export interface MatchOutcome {
  matched: Array<{ recordIds: string[]; expectationIds: string[]; pass: MatchPass }>;
  breaks: Array<{
    classification: BreakClassification;
    recordId?: string;
    expectationId?: string;
    amountCents: Money;
    deltaCents?: Money; // amount_mismatch only, signed: record − expectation
  }>;
}

export interface IngestResult {
  fileId: string;
  runId: string;
  outcome: 'completed' | 'no_op' | 'failed';
  recordsParsed: number;
  recordsMatched: number;
  breaksOpened: number;
  postingsMade: number; // 0 on every attempt after the first. This is the contract.
}

// ── errors (§4) ─────────────────────────────────────────────────────────────────────────────

export class FileUnparsable extends AppError {
  constructor(message: string) {
    super({ code: 'settlement_file_unparsable', httpStatus: 422, message });
  }
}

export class FileTruncated extends AppError {
  constructor(message: string) {
    super({ code: 'settlement_file_truncated', httpStatus: 422, message });
  }
}

/** Split 15 plan V5: an issuer report without a valid signature is refused before parsing. */
export class FileUnauthenticated extends AppError {
  constructor(message: string) {
    super({ code: 'settlement_file_unauthenticated', httpStatus: 422, message });
  }
}

/** Not an error at the HTTP edge — carries the prior result for the no_op reply. */
export class FileAlreadyIngested extends AppError {
  readonly prior: IngestResult;
  constructor(prior: IngestResult) {
    super({ code: 'file_already_ingested', httpStatus: 200, message: 'file already ingested' });
    this.prior = prior;
  }
}

export class RailReferenceConflict extends AppError {
  constructor(refId: string, existing: string, attempted: string) {
    super({
      code: 'rail_reference_conflict',
      httpStatus: 409,
      message: `expectation for ${refId} already carries rail reference ${existing}`,
      details: { refId, existing, attempted },
    });
  }
}

export class RunInProgress extends AppError {
  constructor(fileId: string) {
    super({ code: 'run_in_progress', httpStatus: 409, message: `a run is already active for ${fileId}` });
  }
}

export class BreakVersionConflict extends AppError {
  constructor(breakId: string) {
    super({ code: 'break_version_conflict', httpStatus: 409, message: `stale version for ${breakId}` });
  }
}

export class BreakAlreadyResolved extends AppError {
  constructor(breakId: string) {
    super({ code: 'break_already_resolved', httpStatus: 409, message: `${breakId} is already resolved` });
  }
}

export class ResolutionActionInvalidForClass extends AppError {
  constructor(action: string, classification: string) {
    super({
      code: 'resolution_action_invalid_for_class',
      httpStatus: 422,
      message: `${action} is not legal for a ${classification} break`,
    });
  }
}

export class ApprovalRequired extends AppError {
  constructor(breakId: string) {
    super({ code: 'approval_required', httpStatus: 202, message: `${breakId} needs a second operator` });
  }
}

export class ApproverMustDiffer extends AppError {
  constructor() {
    super({ code: 'approver_must_differ', httpStatus: 422, message: 'the approver must be a second operator' });
  }
}
