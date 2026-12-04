import type { Workbook } from "../journal/workbook.ts";
import type { Anchor, ObjectRecord, Observation } from "../assessment/evidence.ts";
import type { InspectionRound } from "../assessment/rounds.ts";
import type { Checkpoint, EvidenceRef, Transfer } from "../custody/transfer.ts";
import {
  catalogueKey, evidenceFingerprint, noteFingerprint, readingFingerprint, stableHash,
} from "./model.ts";
import type {
  CandidateCase, CandidateEvidence, CandidateSide, DeviceIdentity, ExchangeLedger,
  ExchangePackage, ProvenanceEntry, ProvenanceHop,
} from "./model.ts";
import { cloneLedger } from "./package.ts";

const CORRELATE_THRESHOLD = 6;

export type CountBucket = {
  objectsAdded: number;
  anchorsAdded: number;
  observationsAdded: number;
  observationsMatched: number;
  readingsAdded: number;
  readingsMatched: number;
  notesAdded: number;
  notesMatched: number;
  transfersInserted: number;
  transfersMerged: number;
  roundsAdded: number;
  careAdded: number;
};

export type ImportReport = {
  packageId: string;
  duplicatePackage: boolean;
  origin: DeviceIdentity;
  accession: string;
  objectLocalId: string | null;
  objectMatched: boolean;
  objectCreated: boolean;
  counts: CountBucket;
  candidatesOpened: CandidateCase[];
  openCandidates: number;
  warnings: string[];
  summary: string;
};

export type ReconcileResult = { book: Workbook; report: ImportReport };

type IdKind = "object" | "observation" | "reading" | "note" | "transfer" | "round" | "care";
type OriginInfo = { keys: string[] };

function zeroCounts(): CountBucket {
  return {
    objectsAdded: 0, anchorsAdded: 0, observationsAdded: 0, observationsMatched: 0,
    readingsAdded: 0, readingsMatched: 0, notesAdded: 0, notesMatched: 0,
    transfersInserted: 0, transfersMerged: 0, roundsAdded: 0, careAdded: 0,
  };
}

function cloneCheckpoint(cp: Checkpoint | null): Checkpoint | null {
  return cp ? { ...cp, evidence: cp.evidence.map(ref => ({ ...ref })) } : null;
}

function cloneWorkbook(book: Workbook): Workbook {
  return {
    ...book,
    objects: book.objects.map(object => ({ ...object, anchors: object.anchors.map(anchor => ({ ...anchor })) })),
    observations: [...book.observations],
    readings: [...book.readings],
    notes: [...book.notes],
    transfers: book.transfers.map(transfer => ({
      ...transfer,
      out: { ...transfer.out, evidence: transfer.out.evidence.map(ref => ({ ...ref })) },
      in: cloneCheckpoint(transfer.in),
    })),
    rounds: (book.rounds ?? []).map(round => ({
      ...round, anchors: [...round.anchors],
      visits: round.visits.map(visit => ({ ...visit })),
      completion: round.completion ? { ...round.completion } : null,
    })),
    care: (book.care ?? []).map(task => ({ ...task, closure: task.closure ? { ...task.closure } : undefined })),
  };
}

function collectUsedIds(book: Workbook): Map<IdKind, Set<string>> {
  return new Map<IdKind, Set<string>>([
    ["object", new Set(book.objects.map(item => item.id))],
    ["observation", new Set(book.observations.map(item => item.id))],
    ["reading", new Set(book.readings.map(item => item.id))],
    ["note", new Set(book.notes.map(item => item.id))],
    ["transfer", new Set(book.transfers.map(item => item.id))],
    ["round", new Set((book.rounds ?? []).map(item => item.id))],
    ["care", new Set((book.care ?? []).map(item => item.id))],
  ]);
}

function maxNumericSuffix(book: Workbook): number {
  let max = 0;
  const ids: string[] = [
    ...book.objects.map(item => item.id),
    ...book.observations.map(item => item.id),
    ...book.readings.map(item => item.id),
    ...book.notes.map(item => item.id),
    ...book.transfers.map(item => item.id),
    ...(book.rounds ?? []).map(item => item.id),
    ...(book.care ?? []).map(item => item.id),
  ];
  for (const id of ids) {
    const match = /(\d+)$/.exec(id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max;
}

/** Match an incoming inspection point to the local one by id, label or description. */
export function matchAnchor(incoming: Anchor, local: readonly Anchor[]): Anchor | undefined {
  const key = (value: string) => catalogueKey(value);
  return local.find(anchor => anchor.id === incoming.id)
    ?? local.find(anchor => key(anchor.label) === key(incoming.label) && key(incoming.label) !== "")
    ?? local.find(anchor => key(anchor.id) === key(incoming.id) && key(incoming.id) !== "")
    ?? local.find(anchor => Boolean(incoming.description) && key(anchor.description) === key(incoming.description));
}

function uniqueAnchorId(preferred: string, anchors: readonly Anchor[]): string {
  if (!anchors.some(anchor => anchor.id === preferred)) return preferred;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${preferred}-${i}`;
    if (!anchors.some(anchor => anchor.id === candidate)) return candidate;
  }
  return `${preferred}-${stableHash(preferred).slice(0, 6)}`;
}

function placeKey(place: string): string {
  return catalogueKey(place);
}

function cloneHop(hop: ProvenanceHop): ProvenanceHop {
  return { packageId: hop.packageId, at: hop.at, from: { ...hop.from }, to: { ...hop.to } };
}

function candidateKeys(pkg: ExchangePackage, kind: string, incomingId: string): string[] {
  const keys: string[] = [];
  for (const entry of Object.values(pkg.ledger.provenance)) {
    if (entry.kind === kind && entry.localId === incomingId && !keys.includes(entry.key)) keys.push(entry.key);
  }
  const fallback = `${kind}:${pkg.origin.id}:${incomingId}`;
  if (!keys.includes(fallback)) keys.push(fallback);
  return keys;
}

function parseOriginKey(key: string, kind: string): { deviceId: string; originId: string } {
  const rest = key.slice(kind.length + 1);
  const cut = rest.indexOf(":");
  if (cut < 0) return { deviceId: rest, originId: rest };
  return { deviceId: rest.slice(0, cut), originId: rest.slice(cut + 1) };
}

/** Merge the exporter's identity aliases into the local ledger for one record. */
function adoptProvenance(
  ledger: ExchangeLedger, pkg: ExchangePackage, localDevice: DeviceIdentity,
  kind: string, keys: string[], localId: string,
): void {
  for (const key of keys) {
    const carried = Object.values(pkg.ledger.provenance).find(entry => entry.key === key);
    const chain: ProvenanceHop[] = carried ? carried.chain.map(cloneHop) : [];
    if (!chain.some(hop => hop.packageId === pkg.packageId)) {
      chain.push({ packageId: pkg.packageId, at: pkg.createdAt, from: { ...pkg.origin }, to: { ...localDevice } });
    }
    chain.sort((a, b) => a.at - b.at || a.packageId.localeCompare(b.packageId));
    const existing = ledger.provenance[key];
    if (existing) {
      existing.localId = localId;
      for (const hop of chain) {
        if (!existing.chain.some(item => item.packageId === hop.packageId)) existing.chain.push(cloneHop(hop));
      }
      existing.chain.sort((a, b) => a.at - b.at || a.packageId.localeCompare(b.packageId));
      continue;
    }
    const parsed = parseOriginKey(key, kind);
    ledger.provenance[key] = {
      key,
      kind: kind as ProvenanceEntry["kind"],
      originDeviceId: carried?.originDeviceId ?? parsed.deviceId,
      originLabel: carried?.originLabel ?? pkg.origin.label,
      originId: carried?.originId ?? parsed.originId,
      localId,
      chain,
    };
  }
}

function ledgerRecordId(ledger: ExchangeLedger, kind: IdKind, key: string, book: Workbook): string | null {
  const entry = ledger.provenance[key];
  if (!entry) return null;
  const exists = (list: { id: string }[]) => list.some(item => item.id === entry.localId);
  const found = kind === "object" ? exists(book.objects)
    : kind === "observation" ? exists(book.observations)
    : kind === "reading" ? exists(book.readings)
    : kind === "note" ? exists(book.notes)
    : kind === "transfer" ? exists(book.transfers)
    : kind === "round" ? exists(book.rounds ?? [])
    : exists(book.care ?? []);
  return found ? entry.localId : null;
}

function evidenceRows(cp: Checkpoint, object: ObjectRecord, book: Workbook): CandidateEvidence[] {
  const labels = new Map(object.anchors.map(anchor => [anchor.id, anchor.label]));
  return cp.evidence.map((ref: EvidenceRef) => {
    const obs = ref.observationId ? book.observations.find(item => item.id === ref.observationId) : undefined;
    return {
      anchorId: ref.anchorId,
      anchorLabel: labels.get(ref.anchorId) ?? ref.anchorId,
      observationLocalId: ref.observationId ?? null,
      fingerprint: obs ? evidenceFingerprint(obs) : null,
      capturedAt: obs?.capturedAt ?? null,
      note: obs?.note ?? "",
    };
  });
}

function deviceForCheckpoint(cp: Checkpoint, book: Workbook, fallback: DeviceIdentity): DeviceIdentity {
  for (const ref of cp.evidence) {
    if (!ref.observationId) continue;
    const entry = Object.values(book.exchange?.provenance ?? {})
      .find(item => item.kind === "observation" && item.localId === ref.observationId);
    if (entry) return { id: entry.originDeviceId, label: entry.originLabel };
  }
  return { ...fallback };
}

function checkpointSignature(cp: Checkpoint | null): string {
  if (!cp) return "unsigned";
  return cp.evidence.map(ref => `${ref.anchorId}=${ref.observationId ?? "-"}`).sort().join("|");
}

/** Two signed checkpoints disagree when an anchor carries different evidence. */
function stageConflict(a: Checkpoint, b: Checkpoint, book: Workbook): boolean {
  for (const refA of a.evidence) {
    const refB = b.evidence.find(item => item.anchorId === refA.anchorId);
    if (!refB) return true;
    if (refA.observationId === refB.observationId) continue;
    const obsA = refA.observationId ? book.observations.find(item => item.id === refA.observationId) : undefined;
    const obsB = refB.observationId ? book.observations.find(item => item.id === refB.observationId) : undefined;
    const fpA = obsA ? evidenceFingerprint(obsA) : null;
    const fpB = obsB ? evidenceFingerprint(obsB) : null;
    if (fpA !== fpB) return true;
  }
  return false;
}

type Correlation = {
  score: number;
  signals: string[];
  dispatchSame: boolean;
  receiptSame: boolean;
  evidenceDiffers: boolean;
  /** Any dispatch/receipt time falls inside the same 24h movement window. */
  timeLinked: boolean;
  /** A shared inspection point carries fingerprint-identical evidence. */
  sharedEvidence: boolean;
};

const HOUR_MS = 3_600_000;

/**
 * Score whether two transfer records describe the same physical movement.
 * Generic hints (the shared rim/foot roster, a common room name like
 * "Study store") are weak on their own: unrelated handovers of the same
 * catalogue item share them. A correlation is only actionable when the score
 * reaches the threshold AND a strong link exists (a tight time window or
 * fingerprint-identical evidence).
 */
function correlateTransfers(u: Transfer, t: Transfer, book: Workbook): Correlation {
  const signals: string[] = [];
  let score = 0;
  const uAnchors = new Set(u.out.evidence.map(ref => ref.anchorId));
  const tAnchors = new Set(t.out.evidence.map(ref => ref.anchorId));
  const sharedAnchors = [...uAnchors].filter(anchor => tAnchors.has(anchor));
  if (sharedAnchors.length > 0) {
    score += Math.min(sharedAnchors.length, 2);
    signals.push(`same inspection points (${sharedAnchors.map(id => id).join(", ")})`);
  }
  const outGap = Math.abs(u.out.at - t.out.at);
  if (outGap === 0) {
    score += 4;
    signals.push("same dispatch time");
  } else if (outGap <= 2 * HOUR_MS) {
    score += 4;
    signals.push("dispatch times within two hours");
  } else if (outGap <= 24 * HOUR_MS) {
    score += 2;
    signals.push("dispatch times within 24 hours");
  }
  if (placeKey(u.out.place) === placeKey(t.out.place)) {
    score += 1;
    signals.push(`same dispatch location (${u.out.place})`);
  }
  let receiptGap: number | null = null;
  if (u.in && t.in) {
    receiptGap = Math.abs(u.in.at - t.in.at);
    if (receiptGap === 0 || receiptGap <= 2 * HOUR_MS) {
      score += 3;
      signals.push("receipt times close");
    } else if (receiptGap <= 24 * HOUR_MS) {
      score += 1;
      signals.push("receipt times within 24 hours");
    }
    if (placeKey(u.in.place) === placeKey(t.in.place)) {
      score += 1;
      signals.push(`same receipt location (${u.in.place})`);
    }
  }
  const dispatchSame = !stageConflict(u.out, t.out, book);
  const receiptSame = u.in && t.in ? !stageConflict(u.in, t.in, book) : false;
  const evidenceDiffers = (u.in && t.in && !receiptSame) || !dispatchSame;
  if (evidenceDiffers) signals.push("different evidence attached to the sign-ins");
  const sharedEvidence = transfersShareEvidence(u, t, book);
  const timeLinked = outGap <= 24 * HOUR_MS || (receiptGap !== null && receiptGap <= 24 * HOUR_MS);
  return { score, signals, dispatchSame, receiptSame, evidenceDiffers, timeLinked, sharedEvidence };
}

/** True when a shared anchor on either checkpoint references the same evidence. */
function transfersShareEvidence(u: Transfer, t: Transfer, book: Workbook): boolean {
  const stages: Array<[Checkpoint | null, Checkpoint | null]> = [[u.out, t.out], [u.in, t.in]];
  for (const [a, b] of stages) {
    if (!a || !b) continue;
    for (const refA of a.evidence) {
      const refB = b.evidence.find(ref => ref.anchorId === refA.anchorId);
      if (!refA.observationId || !refB?.observationId) continue;
      if (refA.observationId === refB.observationId) return true;
      const obsA = book.observations.find(item => item.id === refA.observationId);
      const obsB = book.observations.find(item => item.id === refB.observationId);
      if (obsA && obsB && evidenceFingerprint(obsA) === evidenceFingerprint(obsB)) return true;
    }
  }
  return false;
}

/** Threshold score plus a hard link: time window or shared evidence. */
function plausibleSameMovement(correlation: Correlation): boolean {
  return correlation.score >= CORRELATE_THRESHOLD
    && (correlation.timeLinked || correlation.sharedEvidence);
}

function localSide(
  transfer: Transfer, stage: "dispatch" | "receipt", object: ObjectRecord, book: Workbook,
  ledger: ExchangeLedger, localDevice: DeviceIdentity,
): CandidateSide {
  const cp = stage === "receipt" ? transfer.in : transfer.out;
  const originEntry = Object.values(ledger.provenance)
    .find(entry => entry.kind === "transfer" && entry.localId === transfer.id);
  const device = cp ? deviceForCheckpoint(cp, book, localDevice) : localDevice;
  return {
    device,
    transferLocalId: transfer.id,
    originDeviceId: originEntry?.originDeviceId ?? device.id,
    originLabel: originEntry?.originLabel ?? device.label,
    originTransferId: originEntry?.originId ?? transfer.id,
    stage,
    at: cp?.at ?? 0,
    place: cp?.place ?? "",
    evidence: cp ? evidenceRows(cp, object, book) : [],
  };
}

function incomingSide(
  transfer: Transfer, stage: "dispatch" | "receipt", object: ObjectRecord, book: Workbook,
  originId: string, originDevice: DeviceIdentity, transferLocalId: string | null,
): CandidateSide {
  const cp = stage === "receipt" ? transfer.in : transfer.out;
  const device = cp ? deviceForCheckpoint(cp, book, originDevice) : { ...originDevice };
  return {
    device,
    transferLocalId,
    originDeviceId: originDevice.id,
    originLabel: originDevice.label,
    originTransferId: originId,
    stage,
    at: cp?.at ?? 0,
    place: cp?.place ?? "",
    evidence: cp ? evidenceRows(cp, object, book) : [],
  };
}

function makeCandidateId(parts: string[]): string {
  return `cand_${stableHash(parts.join("|"))}`;
}

function upsertCandidate(ledger: ExchangeLedger, candidate: CandidateCase): { candidate: CandidateCase; created: boolean } {
  const existing = ledger.candidates.find(item => item.id === candidate.id);
  if (existing) return { candidate: existing, created: false };
  ledger.candidates.push(candidate);
  return { candidate, created: true };
}

function duplicateReport(local: Workbook, pkg: ExchangePackage): ImportReport {
  const open = local.exchange?.candidates.filter(item => item.status === "open").length ?? 0;
  return {
    packageId: pkg.packageId, duplicatePackage: true, origin: { ...pkg.origin },
    accession: pkg.scope.accession, objectLocalId: null, objectMatched: true, objectCreated: false,
    counts: zeroCounts(), candidatesOpened: [], openCandidates: open, warnings: [],
    summary: `Package ${pkg.packageId} was already received on this device; the original records and sign-offs are unchanged.`,
  };
}

/**
 * Merge one verified package into a local workbook. Pure except for the
 * caller-supplied `now`; returns the new workbook plus a structured report.
 */
export function reconcilePackage(
  local: Workbook, pkg: ExchangePackage, localDevice: DeviceIdentity, now: number,
): ReconcileResult {
  if (local.exchange?.packages[pkg.packageId]) return { book: local, report: duplicateReport(local, pkg) };

  const warnings: string[] = [];
  const book = cloneWorkbook(local);
  const ledger = cloneLedger(local.exchange, localDevice);
  book.exchange = ledger;

  const counts = zeroCounts();
  const openedCases: CandidateCase[] = [];
  const obsMap = new Map<string, string>();
  const anchorMap = new Map<string, string>();
  const objectMap = new Map<string, string>();
  const used = collectUsedIds(book);
  let nextId = Math.max(book.nextId, maxNumericSuffix(book) + 1);

  const takeId = (kind: IdKind, prefix: string, preferred: string | undefined): string => {
    const set = used.get(kind)!;
    if (preferred && !set.has(preferred)) {
      set.add(preferred);
      return preferred;
    }
    let id = `${prefix}-${nextId}`;
    while (set.has(id)) {
      nextId += 1;
      id = `${prefix}-${nextId}`;
    }
    nextId += 1;
    set.add(id);
    return id;
  };

  // 1) Object identity: same catalogue number is the same collection item.
  const incomingObject = pkg.payload.object;
  const accessionKey = catalogueKey(incomingObject.accession);
  const existingObject = book.objects.find(item => catalogueKey(item.accession) === accessionKey) ?? null;
  let object: ObjectRecord;
  let objectMatched = false;
  let objectCreated = false;
  if (existingObject) {
    objectMatched = true;
    object = existingObject;
    objectMap.set(incomingObject.id, existingObject.id);
    if (existingObject.material !== incomingObject.material) {
      warnings.push(`The incoming record lists material "${incomingObject.material}" but the local record uses "${existingObject.material}"; the local catalogue record was kept.`);
    }
    for (const incomingAnchor of incomingObject.anchors) {
      const match = matchAnchor(incomingAnchor, existingObject.anchors);
      if (match) {
        anchorMap.set(incomingAnchor.id, match.id);
      } else {
        const id = uniqueAnchorId(incomingAnchor.id, existingObject.anchors);
        existingObject.anchors.push({ id, label: incomingAnchor.label, description: incomingAnchor.description });
        anchorMap.set(incomingAnchor.id, id);
        counts.anchorsAdded += 1;
      }
    }
  } else {
    objectCreated = true;
    const localId = takeId("object", "obj", incomingObject.id);
    object = { ...incomingObject, id: localId, anchors: incomingObject.anchors.map(anchor => ({ ...anchor })) };
    book.objects.push(object);
    objectMap.set(incomingObject.id, localId);
    for (const anchor of object.anchors) anchorMap.set(anchor.id, anchor.id);
    counts.objectsAdded += 1;
  }

  // Bind the object's own cross-device identity to the local catalogue record.
  adoptProvenance(
    ledger, pkg, localDevice, "object",
    candidateKeys(pkg, "object", incomingObject.id), object.id,
  );

  const remapObjectId = (incomingId: string) => objectMap.get(incomingId) ?? object.id;
  const remapAnchorId = (incomingId: string) => anchorMap.get(incomingId) ?? incomingId;
  const remapRef = (ref: EvidenceRef): EvidenceRef => ({
    anchorId: remapAnchorId(ref.anchorId),
    observationId: ref.observationId ? obsMap.get(ref.observationId) ?? ref.observationId : null,
  });
  const remapCheckpoint = (cp: Checkpoint): Checkpoint => ({ ...cp, evidence: cp.evidence.map(remapRef) });
  const remapNullableCheckpoint = (cp: Checkpoint | null): Checkpoint | null =>
    cp ? remapCheckpoint(cp) : null;

  // 2) Evidence (observations): ledger identity first, content fingerprint second.
  for (const incoming of pkg.payload.observations) {
    const mapped: Observation = {
      ...incoming,
      objectId: remapObjectId(incoming.objectId),
      anchorId: remapAnchorId(incoming.anchorId),
    };
    const keys = candidateKeys(pkg, "observation", incoming.id);
    let targetId: string | null = null;
    for (const key of keys) {
      targetId = ledgerRecordId(ledger, "observation", key, book);
      if (targetId) break;
    }
    if (!targetId) {
      const fp = evidenceFingerprint(mapped);
      const twin = book.observations.find(item =>
        item.objectId === mapped.objectId && item.anchorId === mapped.anchorId
        && evidenceFingerprint(item) === fp);
      if (twin) targetId = twin.id;
    }
    if (targetId) {
      obsMap.set(incoming.id, targetId);
      counts.observationsMatched += 1;
      adoptProvenance(ledger, pkg, localDevice, "observation", keys, targetId);
    } else {
      const localId = takeId("observation", "obs", incoming.id);
      book.observations.push({ ...mapped, id: localId });
      obsMap.set(incoming.id, localId);
      counts.observationsAdded += 1;
      adoptProvenance(ledger, pkg, localDevice, "observation", keys, localId);
    }
  }

  // 3) Environmental readings and explanations.
  for (const incoming of pkg.payload.readings) {
    const mapped = { ...incoming, objectId: remapObjectId(incoming.objectId) };
    const keys = candidateKeys(pkg, "reading", incoming.id);
    let targetId: string | null = null;
    for (const key of keys) {
      targetId = ledgerRecordId(ledger, "reading", key, book);
      if (targetId) break;
    }
    if (!targetId) {
      const fp = readingFingerprint(mapped);
      const twin = book.readings.find(item => item.objectId === mapped.objectId && readingFingerprint(item) === fp);
      if (twin) targetId = twin.id;
    }
    if (targetId) {
      counts.readingsMatched += 1;
      adoptProvenance(ledger, pkg, localDevice, "reading", keys, targetId);
    } else {
      const localId = takeId("reading", "reading", incoming.id);
      book.readings.push({ ...mapped, id: localId });
      counts.readingsAdded += 1;
      adoptProvenance(ledger, pkg, localDevice, "reading", keys, localId);
    }
  }
  for (const incoming of pkg.payload.notes) {
    const mapped = { ...incoming, objectId: remapObjectId(incoming.objectId) };
    const keys = candidateKeys(pkg, "note", incoming.id);
    let targetId: string | null = null;
    for (const key of keys) {
      targetId = ledgerRecordId(ledger, "note", key, book);
      if (targetId) break;
    }
    if (!targetId) {
      const fp = noteFingerprint(mapped);
      const twin = book.notes.find(item => item.objectId === mapped.objectId && noteFingerprint(item) === fp);
      if (twin) targetId = twin.id;
    }
    if (targetId) {
      counts.notesMatched += 1;
      adoptProvenance(ledger, pkg, localDevice, "note", keys, targetId);
    } else {
      const localId = takeId("note", "note", incoming.id);
      book.notes.push({ ...mapped, id: localId });
      counts.notesAdded += 1;
      adoptProvenance(ledger, pkg, localDevice, "note", keys, localId);
    }
  }

  // 4) Transfers / sign-offs: stable identity, idempotent convergence, candidates.
  const openConflictCase = (
    u: Transfer, t: Transfer, stage: "dispatch" | "receipt",
    originKeys: string[], originDevice: DeviceIdentity, originTransferId: string,
    signals: string[], reason: string,
  ) => {
    const uCp = stage === "receipt" ? u.in : u.out;
    const tCp = stage === "receipt" ? t.in : t.out;
    if (!uCp || !tCp) return;
    const id = makeCandidateId(["conflicting-signoff", u.id, stage, checkpointSignature(uCp), checkpointSignature(tCp)]);
    const candidate: CandidateCase = {
      id, kind: "conflicting-signoff", status: "open", createdAt: now, updatedAt: now,
      objectLocalId: object.id, accession: object.accession, title: object.title,
      signals, reason,
      sides: [
        localSide(u, stage, object, book, ledger, localDevice),
        incomingSide(t, stage, object, book, originTransferId, originDevice, null),
      ],
    };
    const result = upsertCandidate(ledger, candidate);
    if (result.created) openedCases.push(result.candidate);
    else if (result.candidate.status === "open") {
      // Same conflict re-converging: keep the original case and its two candidates.
    }
    void originKeys;
  };

  const mergePair = (u: Transfer, t: Transfer, originKeys: string[]) => {
    if (!u.out && t.out) u.out = { ...t.out, evidence: t.out.evidence.map(ref => ({ ...ref })) };
    else if (u.out && t.out && stageConflict(u.out, t.out, book)) {
      openConflictCase(u, t, "dispatch", originKeys, pkg.origin, t.id,
        ["dispatch evidence differs"],
        `The dispatch sign-off for ${u.id} arrives with evidence that does not match the local dispatch record.`);
    }
      if (!u.in && t.in) {
        u.in = { ...t.in, evidence: t.in.evidence.map(ref => ({ ...ref })) };
      } else if (u.in && t.in && stageConflict(u.in, t.in, book)) {
      const originEntry = Object.values(pkg.ledger.provenance)
        .find(entry => entry.kind === "transfer" && entry.localId === t.id);
      const originDevice: DeviceIdentity = originEntry
        ? { id: originEntry.originDeviceId, label: originEntry.originLabel }
        : { ...pkg.origin };
      openConflictCase(u, t, "receipt", originKeys, originDevice, t.id,
        ["same handover lineage", "receipt evidence differs"],
        `Both ends signed receipt for the same handover ${u.id} but used different evidence. The two sign-in candidates are kept for review; nothing was overwritten.`);
    }
    adoptProvenance(ledger, pkg, localDevice, "transfer", originKeys, u.id);
  };

  for (const rawTransfer of pkg.payload.transfers) {
    const t: Transfer = {
      ...rawTransfer,
      objectId: remapObjectId(rawTransfer.objectId),
      out: remapCheckpoint(rawTransfer.out),
      in: remapNullableCheckpoint(rawTransfer.in),
    };
    const keys = candidateKeys(pkg, "transfer", rawTransfer.id);

    let counterpart: Transfer | null = null;
    let identity: "ledger" | "same-id" | null = null;
    for (const key of keys) {
      const localId = ledgerRecordId(ledger, "transfer", key, book);
      if (localId) {
        counterpart = book.transfers.find(item => item.id === localId) ?? null;
        if (counterpart) { identity = "ledger"; break; }
      }
    }
    const sameId = book.transfers.find(item => item.id === t.id && item.objectId === t.objectId) ?? null;
    if (!counterpart && sameId) {
      const correlation = correlateTransfers(sameId, t, book);
      if (identity === null && plausibleSameMovement(correlation)) {
        counterpart = sameId;
        identity = "same-id";
      }
    }

    if (counterpart && identity) {
      mergePair(counterpart, t, keys);
      counts.transfersMerged += 1;
      continue;
    }

    // No stable lineage: look for an independent record of the same movement.
    const ranked = book.transfers
      .filter(item => item.objectId === t.objectId)
      .map(u => ({ u, correlation: correlateTransfers(u, t, book) }))
      .sort((a, b) => b.correlation.score - a.correlation.score);
    const best = ranked[0];

    if (best && plausibleSameMovement(best.correlation) && best.correlation.evidenceDiffers) {
      // Two independent first sign-ins with different evidence -> candidates, never auto-merge.
      const localId = takeId("transfer", "transfer", t.id);
      t.id = localId;
      book.transfers.push(t);
      counts.transfersInserted += 1;
      adoptProvenance(ledger, pkg, localDevice, "transfer", keys, localId);

      const stage: "dispatch" | "receipt" = t.in && best.u.in && best.correlation.receiptSame === false ? "receipt" : "dispatch";
      const originEntry = Object.values(pkg.ledger.provenance)
        .find(entry => entry.kind === "transfer" && entry.localId === rawTransfer.id);
      const originDevice: DeviceIdentity = originEntry
        ? { id: originEntry.originDeviceId, label: originEntry.originLabel }
        : { ...pkg.origin };
      const id = makeCandidateId(["duplicate-handover", best.u.id, localId, stage,
        checkpointSignature(stage === "receipt" ? best.u.in : best.u.out),
        checkpointSignature(stage === "receipt" ? t.in : t.out)]);
      const candidate: CandidateCase = {
        id, kind: "duplicate-handover", status: "open", createdAt: now, updatedAt: now,
        objectLocalId: object.id, accession: object.accession, title: object.title,
        signals: best.correlation.signals,
        reason: `A local transfer ${best.u.id} and the incoming transfer ${rawTransfer.id} look like the same movement but their sign-in evidence differs. Review both candidates and decide whether they are one signed handover.`,
        sides: [
          localSide(best.u, stage, object, book, ledger, localDevice),
          incomingSide(t, stage, object, book, rawTransfer.id, originDevice, localId),
        ],
      };
      const result = upsertCandidate(ledger, candidate);
      if (result.created) openedCases.push(result.candidate);
      continue;
    }

    if (best && plausibleSameMovement(best.correlation) && !best.correlation.evidenceDiffers) {
      // Same event and same evidence content: safe to converge into the local record.
      mergePair(best.u, t, keys);
      counts.transfersMerged += 1;
      continue;
    }

    const localId = takeId("transfer", "transfer", t.id);
    t.id = localId;
    book.transfers.push(t);
    counts.transfersInserted += 1;
    adoptProvenance(ledger, pkg, localDevice, "transfer", keys, localId);
  }

  // 5) Inspection rounds and care actions reference the remapped evidence.
  for (const incoming of pkg.payload.rounds) {
    const mappedAnchors = incoming.anchors.map(id => remapAnchorId(id));
    const mapped: InspectionRound = {
      ...incoming,
      objectId: remapObjectId(incoming.objectId),
      anchors: mappedAnchors,
      visits: incoming.visits.map(visit => ({
        ...visit,
        anchorId: remapAnchorId(visit.anchorId),
        observationId: obsMap.get(visit.observationId) ?? visit.observationId,
      })),
      completion: incoming.completion ? { ...incoming.completion } : null,
    };
    const keys = candidateKeys(pkg, "round", incoming.id);
    let targetId: string | null = null;
    for (const key of keys) {
      targetId = ledgerRecordId(ledger, "round", key, book);
      if (targetId) break;
    }
    const existing = targetId ? book.rounds?.find(item => item.id === targetId) : undefined;
    if (existing) {
      existing.anchors = [...new Set([...existing.anchors, ...mapped.anchors])];
      for (const visit of mapped.visits) {
        if (!existing.visits.some(item => item.anchorId === visit.anchorId)) existing.visits.push(visit);
      }
      if (!existing.completion && mapped.completion) existing.completion = mapped.completion;
      adoptProvenance(ledger, pkg, localDevice, "round", keys, existing.id);
    } else {
      const localId = takeId("round", "round", incoming.id);
      mapped.id = localId;
      book.rounds = [...(book.rounds ?? []), mapped];
      counts.roundsAdded += 1;
      adoptProvenance(ledger, pkg, localDevice, "round", keys, localId);
    }
  }

  for (const incoming of pkg.payload.care) {
    const mapped = {
      ...incoming,
      objectId: remapObjectId(incoming.objectId),
      anchorId: remapAnchorId(incoming.anchorId),
      evidenceId: obsMap.get(incoming.evidenceId) ?? incoming.evidenceId,
      closure: incoming.closure ? { ...incoming.closure } : undefined,
    };
    const keys = candidateKeys(pkg, "care", incoming.id);
    let targetId: string | null = null;
    for (const key of keys) {
      targetId = ledgerRecordId(ledger, "care", key, book);
      if (targetId) break;
    }
    const existing = targetId ? book.care?.find(item => item.id === targetId) : undefined;
    if (existing) {
      if (!existing.closure && mapped.closure) existing.closure = mapped.closure;
      adoptProvenance(ledger, pkg, localDevice, "care", keys, existing.id);
    } else {
      const localId = takeId("care", "care", incoming.id);
      mapped.id = localId;
      book.care = [...(book.care ?? []), mapped];
      counts.careAdded += 1;
      adoptProvenance(ledger, pkg, localDevice, "care", keys, localId);
    }
  }

  // 6) Merge the exporter's ledger state: package receipts, review cases and
  // confirmed links travel with every package. Provenance is intentionally NOT
  // copied verbatim: adoptProvenance() above binds every carried identity key
  // to the correct local id (merging the full relay chain), so foreign id
  // namespaces can never attach a foreign origin to a local record id.
  for (const [pid, receipt] of Object.entries(pkg.ledger.packages)) {
    if (!ledger.packages[pid]) ledger.packages[pid] = { ...receipt, origin: { ...receipt.origin } };
  }
  for (const incomingCase of pkg.ledger.candidates) {
    const existing = ledger.candidates.find(item => item.id === incomingCase.id);
    if (!existing) {
      ledger.candidates.push({
        ...incomingCase,
        sides: [{ ...incomingCase.sides[0], evidence: incomingCase.sides[0].evidence.map(row => ({ ...row })) },
          { ...incomingCase.sides[1], evidence: incomingCase.sides[1].evidence.map(row => ({ ...row })) }],
      });
    } else if (existing.status === "open" && incomingCase.status !== "open") {
      existing.status = incomingCase.status;
      existing.updatedAt = incomingCase.updatedAt;
      existing.resolution = incomingCase.resolution ? { ...incomingCase.resolution } : undefined;
    }
  }
  for (const link of pkg.ledger.links) {
    if (!ledger.links.some(item => item.id === link.id)) {
      ledger.links.push({ ...link, transferLocalIds: [...link.transferLocalIds] });
    }
  }
  ledger.packages[pkg.packageId] = { packageId: pkg.packageId, at: now, origin: { ...pkg.origin } };
  ledger.device = { ...localDevice };
  book.nextId = Math.max(book.nextId, maxNumericSuffix(book) + 1);

  const openCandidates = ledger.candidates.filter(item => item.status === "open").length;
  const summary = buildSummary(pkg, object, objectMatched, objectCreated, counts, openedCases.length);
  return {
    book,
    report: {
      packageId: pkg.packageId, duplicatePackage: false, origin: { ...pkg.origin },
      accession: object.accession, objectLocalId: object.id, objectMatched, objectCreated,
      counts, candidatesOpened: openedCases, openCandidates, warnings, summary,
    },
  };
}

function buildSummary(
  pkg: ExchangePackage, object: ObjectRecord, matched: boolean, created: boolean,
  counts: CountBucket, opened: number,
): string {
  const bits: string[] = [];
  bits.push(created
    ? `Added catalogue number ${object.accession} (${object.title}) from ${pkg.origin.label}.`
    : `Recognised local catalogue number ${object.accession} · ${object.title}${matched ? "" : ""}; local records were kept.`);
  if (counts.observationsMatched) bits.push(`${counts.observationsMatched} existing evidence record${counts.observationsMatched === 1 ? "" : "s"} recognised`);
  if (counts.observationsAdded) bits.push(`${counts.observationsAdded} new evidence record${counts.observationsAdded === 1 ? "" : "s"} imported`);
  if (counts.readingsAdded || counts.readingsMatched) bits.push(`environment readings ${counts.readingsAdded + counts.readingsMatched} (${counts.readingsAdded} new)`);
  if (counts.notesAdded || counts.notesMatched) bits.push(`explanations ${counts.notesAdded + counts.notesMatched} (${counts.notesAdded} new)`);
  if (counts.transfersMerged) bits.push(`${counts.transfersMerged} handover${counts.transfersMerged === 1 ? "" : "s"} converged to the original sign-off`);
  if (counts.transfersInserted) bits.push(`${counts.transfersInserted} handover${counts.transfersInserted === 1 ? "" : "s"} imported`);
  if (counts.anchorsAdded) bits.push(`${counts.anchorsAdded} new inspection point${counts.anchorsAdded === 1 ? "" : "s"} added`);
  if (opened) bits.push(`${opened} sign-off candidate${opened === 1 ? "" : "s"} need your review`);
  return bits.join(" · ");
}

/** Human decision on a candidate: confirm the two sign-ins are one, or keep them separate. */
export function resolveCandidate(
  book: Workbook, caseId: string, decision: "confirm" | "dismiss",
  device: DeviceIdentity, now: number,
): Workbook {
  const next = cloneWorkbook(book);
  const ledger = cloneLedger(book.exchange, device);
  next.exchange = ledger;
  const candidate = ledger.candidates.find(item => item.id === caseId);
  if (!candidate) throw new Error("No review candidate matches that reference.");
  if (candidate.status !== "open") throw new Error("This candidate has already been reviewed.");
  candidate.status = decision === "confirm" ? "confirmed" : "dismissed";
  candidate.updatedAt = now;
  candidate.resolution = { decision, at: now, by: device.label };
  if (decision === "confirm") {
    const transferLocalIds = [...new Set(
      candidate.sides.map(side => side.transferLocalId).filter((id): id is string => Boolean(id)),
    )];
    const linkId = `link-${candidate.id}`;
    if (!ledger.links.some(link => link.id === linkId)) {
      ledger.links.push({ id: linkId, caseId, transferLocalIds, confirmedAt: now, by: device.label });
    }
  }
  return next;
}

export type EvidenceLineage = {
  observationId: string;
  native: boolean;
  origin: DeviceIdentity;
  originId: string;
  chain: ProvenanceHop[];
  knownKeys: string[];
};

/** Explain where an evidence record came from: original device and every relay. */
export function evidenceLineage(book: Workbook, observationId: string): EvidenceLineage | null {
  const observation = book.observations.find(item => item.id === observationId);
  if (!observation) return null;
  const entries = Object.values(book.exchange?.provenance ?? {})
    .filter(entry => entry.kind === "observation" && entry.localId === observationId);
  const localDevice = book.exchange?.device ?? { id: "local", label: "This device" };
  if (entries.length === 0) {
    return { observationId, native: true, origin: { ...localDevice }, originId: observationId, chain: [], knownKeys: [] };
  }
  const primary = [...entries].sort((a, b) => b.chain.length - a.chain.length || a.key.localeCompare(b.key))[0]!;
  const chain = [...primary.chain].sort((a, b) => a.at - b.at || a.packageId.localeCompare(b.packageId));
  return {
    observationId,
    native: primary.originDeviceId === localDevice.id && chain.length === 0,
    origin: { id: primary.originDeviceId, label: primary.originLabel },
    originId: primary.originId,
    chain,
    knownKeys: entries.map(entry => entry.key),
  };
}

export type ExchangeOverview = {
  device: DeviceIdentity | null;
  packageCount: number;
  devices: DeviceIdentity[];
  openCandidates: number;
  candidates: CandidateCase[];
  links: ExchangeLedger["links"];
  provenanceEntries: number;
};

export function exchangeOverview(book: Workbook): ExchangeOverview {
  const ledger = book.exchange;
  const devices = new Map<string, DeviceIdentity>();
  if (ledger) {
    devices.set(ledger.device.id, { ...ledger.device });
    for (const entry of Object.values(ledger.provenance)) {
      devices.set(entry.originDeviceId, { id: entry.originDeviceId, label: entry.originLabel });
      for (const hop of entry.chain) {
        devices.set(hop.from.id, { ...hop.from });
        devices.set(hop.to.id, { ...hop.to });
      }
    }
    for (const receipt of Object.values(ledger.packages)) {
      devices.set(receipt.origin.id, { ...receipt.origin });
    }
  }
  return {
    device: ledger ? { ...ledger.device } : null,
    packageCount: ledger ? Object.keys(ledger.packages).length : 0,
    devices: [...devices.values()],
    openCandidates: ledger?.candidates.filter(item => item.status === "open").length ?? 0,
    candidates: ledger?.candidates ?? [],
    links: ledger?.links ?? [],
    provenanceEntries: ledger ? Object.keys(ledger.provenance).length : 0,
  };
}
