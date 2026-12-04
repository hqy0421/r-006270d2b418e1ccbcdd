import type { CareTask } from "../assessment/care-tasks.ts";
import type { InspectionRound } from "../assessment/rounds.ts";
import type { Observation, ObjectRecord } from "../assessment/evidence.ts";
import type { Explanation, Reading } from "../climate/conditions.ts";
import type { Transfer } from "../custody/transfer.ts";

/** A physical field device that owns a local workbook identity. */
export type DeviceIdentity = { id: string; label: string };

export type EntityKind =
  | "object" | "anchor" | "observation" | "reading" | "note"
  | "transfer" | "round" | "care";

/** One relay hop: a package exported by `from` was imported on `to`. */
export type ProvenanceHop = {
  packageId: string;
  at: number;
  from: DeviceIdentity;
  to: DeviceIdentity;
};

/**
 * Cross-device identity for one record. The key is always
 * `${kind}:${originDeviceId}:${originRecordId}` so the same evidence can be
 * recognised after any number of relays even when local ids were namespaced.
 */
export type ProvenanceEntry = {
  key: string;
  kind: EntityKind;
  originDeviceId: string;
  originLabel: string;
  originId: string;
  /** Id of this record inside the workbook that owns the ledger. */
  localId: string;
  chain: ProvenanceHop[];
};

export type PackageReceipt = {
  packageId: string;
  at: number;
  origin: DeviceIdentity;
};

export type CandidateEvidence = {
  anchorId: string;
  anchorLabel: string;
  /** Observation id inside the reviewing (merged) workbook, when available. */
  observationLocalId: string | null;
  fingerprint: string | null;
  capturedAt: number | null;
  note: string;
};

/** One of the two sign-ins that may describe the same handover. */
export type CandidateSide = {
  /** The device that produced this sign-in (attributed from its evidence). */
  device: DeviceIdentity;
  /** The transfer record as it exists in the merged workbook, if kept separate. */
  transferLocalId: string | null;
  originDeviceId: string;
  originLabel: string;
  originTransferId: string;
  stage: "dispatch" | "receipt";
  at: number;
  place: string;
  evidence: CandidateEvidence[];
};

export type CandidateStatus = "open" | "confirmed" | "dismissed";

export type CandidateCase = {
  id: string;
  /** Same transfer lineage, but both ends signed with different evidence. */
  kind: "conflicting-signoff" | "duplicate-handover";
  status: CandidateStatus;
  createdAt: number;
  updatedAt: number;
  objectLocalId: string;
  accession: string;
  title: string;
  signals: string[];
  reason: string;
  sides: [CandidateSide, CandidateSide];
  resolution?: { decision: "confirm" | "dismiss"; at: number; by: string };
};

export type TransferLink = {
  id: string;
  caseId: string;
  transferLocalIds: string[];
  confirmedAt: number;
  by: string;
};

/** Persisted inside Workbook.exchange; travels inside every package. */
export type ExchangeLedger = {
  device: DeviceIdentity;
  packages: Record<string, PackageReceipt>;
  provenance: Record<string, ProvenanceEntry>;
  candidates: CandidateCase[];
  links: TransferLink[];
};

export type PackagePayload = {
  object: ObjectRecord;
  observations: Observation[];
  readings: Reading[];
  notes: Explanation[];
  transfers: Transfer[];
  rounds: InspectionRound[];
  care: CareTask[];
};

export type ExchangePackage = {
  magic: "conservefield/exchange";
  format: 1;
  packageId: string;
  createdAt: number;
  /** Device that exported this package (the last relay in the chain). */
  origin: DeviceIdentity;
  scope: { objectId: string; accession: string };
  /** Exporter ledger, carrying provenance chains and open review cases. */
  ledger: ExchangeLedger;
  payload: PackagePayload;
  checksum: string;
};

export const PACKAGE_MAGIC = "conservefield/exchange";
export const PACKAGE_FORMAT = 1;
export const PACKAGE_HEADER = "CONSERVEFIELD-HANDOVER/1";

let idCounter = 0;

/** Deterministic non-cryptographic hash (FNV-1a, base36). */
export function stableHash(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** JSON with object keys sorted recursively, so fingerprints are order-free. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      return Object.keys(item).sort().reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = (item as Record<string, unknown>)[key];
        return acc;
      }, {});
    }
    return item;
  });
}

export function makeId(prefix: string): string {
  idCounter = (idCounter + 1) % 1_000_000;
  const random = Math.floor(Math.random() * 0xffffff).toString(36);
  return `${prefix}-${Date.now().toString(36)}-${random}-${idCounter.toString(36)}`;
}

/** Normalise a catalogue number / label for cross-device matching. */
export function catalogueKey(value: string): string {
  return value.replace(/[^a-z0-9]+/gi, "").toUpperCase();
}

/** Content fingerprint of an observation after its ids have been remapped. */
export function evidenceFingerprint(obs: Pick<Observation, "anchorId" | "capturedAt" | "view" | "media" | "ruler" | "trace" | "note">): string {
  return stableHash(canonicalJson({
    anchor: obs.anchorId,
    at: obs.capturedAt,
    view: obs.view,
    media: { location: obs.media.location, ref: obs.media.ref, width: obs.media.width, height: obs.media.height },
    ruler: obs.ruler ? { from: obs.ruler.from, to: obs.ruler.to, mm: obs.ruler.millimeters, verified: obs.ruler.verified } : null,
    trace: obs.trace,
    note: obs.note,
  }));
}

export function readingFingerprint(row: Pick<Reading, "at" | "celsius" | "humidity" | "location">): string {
  return stableHash(canonicalJson({ at: row.at, c: row.celsius, rh: row.humidity, place: row.location.trim() }));
}

export function noteFingerprint(row: Pick<Explanation, "at" | "text">): string {
  return stableHash(canonicalJson({ at: row.at, text: row.text.trim() }));
}

export function emptyLedger(device: DeviceIdentity): ExchangeLedger {
  return { device: { ...device }, packages: {}, provenance: {}, candidates: [], links: [] };
}

/** Seal a package body with a checksum over its canonical JSON. */
export function sealPackage(body: Omit<ExchangePackage, "checksum">): ExchangePackage {
  return { ...body, checksum: stableHash(canonicalJson(body)) };
}

/** Human-shareable text envelope: one recognisable header line plus JSON. */
export function packageToText(pkg: ExchangePackage): string {
  const sealed = pkg.checksum ? pkg : sealPackage(pkg);
  return `${PACKAGE_HEADER}\n${JSON.stringify(sealed)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Parse and verify a package pasted or read from another device. */
export function parsePackageText(text: string): ExchangePackage {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Paste a handover package from another device first.");
  const jsonPart = trimmed.startsWith(PACKAGE_HEADER)
    ? trimmed.slice(PACKAGE_HEADER.length).trim()
    : trimmed;
  let data: unknown;
  try {
    data = JSON.parse(jsonPart);
  } catch {
    throw new Error("The package text is not readable. Copy the whole package, including its header line.");
  }
  if (!isRecord(data) || data.magic !== PACKAGE_MAGIC || data.format !== PACKAGE_FORMAT
      || typeof data.checksum !== "string" || !isRecord(data.payload) || !isRecord(data.ledger)) {
    throw new Error("This is not a ConserveField handover package.");
  }
  const { checksum, ...body } = data as Record<string, unknown> & { checksum: string };
  if (stableHash(canonicalJson(body)) !== checksum) {
    throw new Error("The handover package is damaged or incomplete; ask the sending device to export it again.");
  }
  const payload = data.payload as Record<string, unknown>;
  const object = payload.object;
  if (!isRecord(object) || typeof object.id !== "string" || typeof object.accession !== "string"
      || !Array.isArray(object.anchors)
      || !["observations", "readings", "notes", "transfers", "rounds", "care"].every(key => Array.isArray(payload[key]))) {
    throw new Error("The handover package is missing its object or evidence lists.");
  }
  const ledger = data.ledger as Record<string, unknown>;
  if (!isRecord(ledger.device) || typeof (ledger.device as Record<string, unknown>).id !== "string"
      || !isRecord(ledger.packages) || !isRecord(ledger.provenance) || !Array.isArray(ledger.candidates)
      || !Array.isArray(ledger.links)) {
    throw new Error("The handover package ledger is incomplete.");
  }
  return data as unknown as ExchangePackage;
}
