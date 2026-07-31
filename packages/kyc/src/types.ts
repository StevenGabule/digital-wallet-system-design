/** Split 03 §4 — the shared vocabulary. Types only; no runtime values beyond const arrays. */

export type SubjectId = string;
export type KycSubjectType = 'user' | 'merchant';
export type KycStatus =
  | 'unverified'
  | 'pending'
  | 'manual_review'
  | 'approved'
  | 'rejected'
  | 'suspended';

export type KycDocType =
  | 'government_id_front'
  | 'government_id_back'
  | 'passport'
  | 'selfie'
  | 'proof_of_address'
  | 'business_formation'
  | 'ownership_chart';

export const KYC_DOC_TYPES: readonly KycDocType[] = [
  'government_id_front',
  'government_id_back',
  'passport',
  'selfie',
  'proof_of_address',
  'business_formation',
  'ownership_chart',
];

export const DOC_CONTENT_TYPES = ['image/jpeg', 'image/png', 'application/pdf'] as const;
export type DocContentType = (typeof DOC_CONTENT_TYPES)[number];

export interface PresignedPost {
  url: string;
  fields: Readonly<Record<string, string>>;
}

export interface KycStatusView {
  subjectId: SubjectId;
  subjectType: KycSubjectType;
  status: KycStatus;
  canMoveFunds: boolean;
  attempt: number;
  requirements: readonly { code: string; state: 'missing' | 'satisfied' }[];
  updatedAt: Date;
}

// ── CIP / KYB payloads (§4) — these exist ONLY in memory and in ciphertext ───────────────

export interface CipPerson {
  legalFirstName: string;
  legalMiddleName?: string;
  legalLastName: string;
  dateOfBirth: string; // ISO 8601 date
  address: {
    line1: string;
    line2?: string;
    city: string;
    region: string;
    postalCode: string;
    country: 'US';
  };
  governmentId: {
    type: 'ssn' | 'itin' | 'passport' | 'drivers_license';
    value: string;
    issuingCountry: string;
    issuingRegion?: string;
  };
  phone: string;
  email: string;
}

export interface KybBusiness {
  legalName: string;
  dbaName?: string;
  entityType: 'llc' | 'corporation' | 'partnership' | 'sole_proprietorship';
  taxId: string;
  formationRegion: string;
  mcc: string;
  website?: string;
  address: CipPerson['address'];
  owners: readonly {
    role: 'beneficial_owner' | 'control_person';
    ownershipBps: number;
    person: CipPerson;
  }[];
}

// ── Provider boundary (§4) ────────────────────────────────────────────────────────────────

export interface SubmittedDocument {
  documentId: string;
  docType: KycDocType;
  s3Bucket: string;
  s3Key: string;
  sha256: string;
}

export interface KycSubmission {
  subjectId: SubjectId;
  subjectType: KycSubjectType;
  attempt: number;
  person?: CipPerson;
  business?: KybBusiness;
  documents: readonly SubmittedDocument[];
}

export interface KycSubmissionAck {
  providerRef: string;
  acceptedAt: Date;
}

export type KycRejectReason =
  | 'identity_not_verified'
  | 'document_unreadable'
  | 'document_expired'
  | 'data_mismatch'
  | 'deceased'
  | 'duplicate_identity';

export type KycPendReason =
  | 'document_quality'
  | 'address_mismatch'
  | 'name_variant'
  | 'age_verification';

export type KycVerdict =
  | { outcome: 'pending'; providerRef: string; verdictSeq: number }
  | { outcome: 'approved'; providerRef: string; verdictSeq: number; decidedAt: Date }
  | {
      outcome: 'rejected';
      providerRef: string;
      verdictSeq: number;
      decidedAt: Date;
      reasonCode: KycRejectReason;
    }
  | {
      outcome: 'manual_review';
      providerRef: string;
      verdictSeq: number;
      reasonCode: KycPendReason;
    };

export interface KycProvider {
  readonly name: string;
  submit(submission: KycSubmission): Promise<KycSubmissionAck>;
  poll(providerRef: string): Promise<KycVerdict>;
}

// ── Screener boundary (§4) ────────────────────────────────────────────────────────────────

export type ScreeningSubject =
  | { kind: 'user'; subjectId: SubjectId; fullName: string; dateOfBirth: string; country: string }
  | {
      kind: 'merchant';
      subjectId: SubjectId;
      legalName: string;
      taxIdFingerprint: string;
      country: string;
    }
  | {
      kind: 'beneficial_owner';
      ownerId: string;
      merchantId: SubjectId;
      fullName: string;
      dateOfBirth: string;
    }
  | {
      kind: 'external_bank';
      fundingSourceId: string;
      accountHolderName: string;
      routingNumber: string;
    }
  | { kind: 'card'; fundingSourceId: string; cardholderName: string };

export type ScreeningOutcome =
  | { decision: 'clear'; listVersion: string }
  | { decision: 'fuzzy'; listVersion: string; score: number; matchedList: string; matchedEntryId: string }
  | { decision: 'hit'; listVersion: string; score: number; matchedList: string; matchedEntryId: string };

export interface SanctionsScreener {
  readonly name: string;
  listVersion(): Promise<string>;
  screen(subject: ScreeningSubject, opts: { timeoutMs: number }): Promise<ScreeningOutcome>;
}

// ── Movement screening (§4) ───────────────────────────────────────────────────────────────

export type MovementCounterparty =
  | { kind: 'user'; subjectId: SubjectId }
  | { kind: 'merchant'; subjectId: SubjectId }
  | {
      kind: 'external_bank';
      fundingSourceId: string;
      accountHolderName: string;
      routingNumber: string;
    }
  | { kind: 'card'; fundingSourceId: string; cardholderName: string };

export interface MovementScreeningInput {
  refId: string;
  initiatorId: SubjectId;
  /** Every party to the movement, initiator included. */
  counterparties: readonly MovementCounterparty[];
  amountCents: number;
}

import type { Tx } from '@app/db';

export interface MovementScreening {
  readonly screeningIds: readonly string[];
  /** MUST be called inside the same withTransaction that posts the entries. */
  persist(tx: Tx): Promise<void>;
}
