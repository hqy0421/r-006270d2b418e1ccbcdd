import type { Workbook } from "../journal/workbook.ts";
import type {
  CandidateCase, CandidateSide, DeviceIdentity, ExchangeLedger, ExchangePackage,
  EntityKind, ProvenanceEntry,
} from "./model.ts";
import { emptyLedger, sealPackage } from "./model.ts";

function cloneSide(side: CandidateSide): CandidateSide {
  return { ...side, evidence: side.evidence.map(row => ({ ...row })) };
}

function cloneCandidate(candidate: CandidateCase): CandidateCase {
  return { ...candidate, sides: [cloneSide(candidate.sides[0]), cloneSide(candidate.sides[1])] };
}

export function cloneLedger(source: ExchangeLedger | undefined, device: DeviceIdentity): ExchangeLedger {
  if (!source) return emptyLedger(device);
  const entries: Record<string, ProvenanceEntry> = {};
  for (const [key, entry] of Object.entries(source.provenance)) {
    entries[key] = { ...entry, chain: entry.chain.map(hop => ({ ...hop, from: { ...hop.from }, to: { ...hop.to } })) };
  }
  return {
    device: { ...device },
    packages: { ...source.packages },
    provenance: entries,
    candidates: source.candidates.map(cloneCandidate),
    links: source.links.map(link => ({ ...link, transferLocalIds: [...link.transferLocalIds] })),
  };
}

/**
 * Build the scoped handover package for one object. The ledger embedded in
 * the package carries the exporter's cross-device identity map and review
 * cases, so provenance chains survive every relay. The local workbook is not
 * mutated; native provenance entries for the exported slice are added to a
 * ledger copy.
 */
export function buildPackage(
  book: Workbook,
  device: DeviceIdentity,
  options: { objectId?: string; now?: number; packageId?: string } = {},
): ExchangePackage {
  const now = options.now ?? Date.now();
  const objectId = options.objectId ?? book.objects[0]?.id;
  const object = book.objects.find(item => item.id === objectId);
  if (!object) throw new Error("Select an object that exists on this device before exporting.");

  const ledger = prepareExportLedger(book, device);
  const payload = {
    object,
    observations: book.observations.filter(item => item.objectId === object.id),
    readings: book.readings.filter(item => item.objectId === object.id),
    notes: book.notes.filter(item => item.objectId === object.id),
    transfers: book.transfers.filter(item => item.objectId === object.id),
    rounds: (book.rounds ?? []).filter(item => item.objectId === object.id),
    care: (book.care ?? []).filter(item => item.objectId === object.id),
  };

  const body = {
    magic: "conservefield/exchange" as const,
    format: 1 as const,
    packageId: options.packageId ?? `pkg-${now.toString(36)}-${Math.floor(Math.random() * 0xffffff).toString(36)}`,
    createdAt: now,
    origin: { ...device },
    scope: { objectId: object.id, accession: object.accession },
    ledger,
    payload,
  };
  return sealPackage(body);
}

/** Copy the workbook ledger and make sure every exported record has an origin. */
export function prepareExportLedger(book: Workbook, device: DeviceIdentity): ExchangeLedger {
  const ledger = cloneLedger(book.exchange, device);
  ledger.device = { ...device };

  const rememberNative = (kind: EntityKind, id: string) => {
    const key = `${kind}:${device.id}:${id}`;
    if (!ledger.provenance[key]) {
      ledger.provenance[key] = {
        key, kind, originDeviceId: device.id, originLabel: device.label,
        originId: id, localId: id, chain: [],
      };
    }
  };

  for (const object of book.objects) {
    rememberNative("object", object.id);
    for (const anchor of object.anchors) rememberNative("anchor", `${object.id}:${anchor.id}`);
  }
  for (const item of book.observations) rememberNative("observation", item.id);
  for (const item of book.readings) rememberNative("reading", item.id);
  for (const item of book.notes) rememberNative("note", item.id);
  for (const item of book.transfers) rememberNative("transfer", item.id);
  for (const item of book.rounds ?? []) rememberNative("round", item.id);
  for (const item of book.care ?? []) rememberNative("care", item.id);
  return ledger;
}
