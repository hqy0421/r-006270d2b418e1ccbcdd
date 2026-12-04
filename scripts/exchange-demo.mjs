#!/usr/bin/env node
/**
 * Offline handover exchange walkthrough for ConserveField.
 *
 * Deterministic, no network and no UI: three field devices (A origin tablet,
 * B receiving pad, C relay phone) exchange sealed packages for the same
 * collection item (CF 014). It demonstrates the five guarantees:
 *   1. offline A <-> B (and relay C) package transport;
 *   2. same catalogue number -> same object/anchors/evidence, never overwrite;
 *   3. repeated round trips converge on the original sign-off, idempotently;
 *   4. different first sign-in evidence -> two reviewable candidates, never
 *      auto-confirmed; a human confirms or keeps them separate;
 *   5. provenance chains explain exactly how evidence travelled.
 *
 * Run: npm run demo:exchange
 */
import assert from "node:assert/strict";
import { applyCommand } from "../src/journal/workbook.ts";
import { sampleWorkbook, sampleTime } from "../src/journal/sample.ts";
import { buildPackage } from "../src/exchange/package.ts";
import { packageToText, parsePackageText } from "../src/exchange/model.ts";
import { reconcilePackage, resolveCandidate, evidenceLineage } from "../src/exchange/reconcile.ts";

const hour = 3_600_000;
const T0 = sampleTime + 40 * hour;   // A dispatch
const T1 = T0 + 2 * hour;            // B arrival / receipt
const T3 = T0 + 3 * hour;            // A's own later receipt

const DEV_A = { id: "dev-a", label: "Origin tablet A" };
const DEV_B = { id: "dev-b", label: "Receiving pad B" };
const DEV_C = { id: "dev-c", label: "Relay phone C" };

const traceA = [{ x: 0.4, y: 0.32 }, { x: 0.45, y: 0.4 }, { x: 0.55, y: 0.48 }];
const traceB = [{ x: 0.42, y: 0.3 }, { x: 0.47, y: 0.37 }, { x: 0.5, y: 0.44 }, { x: 0.58, y: 0.5 }];

const rule = "─".repeat(72);
function header(title) {
  console.log(`\n${rule}\n${title}\n${rule}`);
}
function addObservation(book, patch) {
  const base = book.observations[0];
  const { id: _id, ...value } = base;
  const next = applyCommand(book, { kind: "observe", value: { ...value, ...patch } });
  return { book: next, observation: next.observations.at(-1) };
}
function exportPackage(book, device, now, packageId) {
  const text = packageToText(buildPackage(book, device, { objectId: "vessel", now, packageId }));
  return parsePackageText(text); // the wire format is exactly the pasted text
}
function chainText(lineage) {
  if (!lineage) return "  (no lineage)";
  if (lineage.native && lineage.chain.length === 0) {
    return `  origin ${lineage.origin.label} (${lineage.origin.id}) — created on this device`;
  }
  const hops = lineage.chain.map((hop, i) =>
    `  ${i + 1}. ${hop.packageId} @ ${new Date(hop.at).toISOString()}\n     ${hop.from.label} (${hop.from.id}) → ${hop.to.label} (${hop.to.id})`);
  return [`  origin ${lineage.origin.label} (${lineage.origin.id}), source record ${lineage.originId}`, ...hops].join("\n");
}

header("Act 1 · A dispatches CF 014 with its rim photograph");
let a = sampleWorkbook();
({ book: a } = addObservation(a, { capturedAt: T0, note: "A dispatch rim photo" }));
const aOut = a.observations.at(-1);
a = applyCommand(a, { kind: "dispatch", value: { objectId: "vessel", at: T0, place: "Study store" } });
const H = a.transfers.at(-1).id;
console.log(`A local evidence ${aOut.id} (${aOut.note}); open handover ${H} at ${new Date(T0).toISOString()} in Study store`);
const pkgA1 = exportPackage(a, DEV_A, T0 + 1_000, "pkg-a1");
console.log(`A seals ${pkgA1.packageId}: ${packageToText(pkgA1).length} chars, checksum ${pkgA1.checksum.slice(0, 10)}…`);

header("Act 2 · B is offline too: imports pkg-a1, photographs arrival and signs receipt");
let b = sampleWorkbook();
const rB1 = reconcilePackage(b, pkgA1, DEV_B, T0 + 2_000);
b = rB1.book;
console.log(`B reconciles pkg-a1: ${rB1.report.counts.observationsAdded} evidence added, ${rB1.report.counts.transfersInserted} handover inserted; candidates=${rB1.report.candidatesOpened.length}`);
({ book: b } = addObservation(b, { capturedAt: T1, note: "B arrival rim photo", trace: traceB }));
const bIn = b.observations.at(-1);
b = applyCommand(b, { kind: "receive", value: { objectId: "vessel", transferId: H, at: T1 + 60_000, place: "North gallery" } });
console.log(`B evidence ${bIn.id} (${bIn.note}); receipt on ${H} at ${new Date(T1 + 60_000).toISOString()} in North gallery`);
const pkgB2 = exportPackage(b, DEV_B, T1 + 120_000, "pkg-b2");
console.log(`B seals ${pkgB2.packageId} carrying the signed receipt back toward A`);

header("Act 3 · Relay device C carries the package onward (C never owns the item)");
let c = sampleWorkbook();
const rC2 = reconcilePackage(c, pkgB2, DEV_C, T1 + 180_000);
c = rC2.book;
console.log(`C reconciles pkg-b2: handovers now ${c.transfers.map(t => t.id).join(", ")}; open candidates=${c.exchange.candidates.length}`);
const pkgC3 = exportPackage(c, DEV_C, T1 + 300_000, "pkg-c3");
console.log(`C seals ${pkgC3.packageId} and relays it to A`);

header("Act 4 · Before convergence, A also signs its own receipt with different evidence");
({ book: a } = addObservation(a, { capturedAt: T3, note: "A own receipt rim photo", trace: traceA }));
const aIn = a.observations.at(-1);
a = applyCommand(a, { kind: "receive", value: { objectId: "vessel", transferId: H, at: T3 + 60_000, place: "North gallery" } });
console.log(`A own receipt evidence ${aIn.id} (${aIn.note}) — different trace and time from B's ${bIn.id}`);

header("Act 5 · A imports the relayed package: two candidates, never auto-confirmed");
const rA3 = reconcilePackage(a, pkgC3, DEV_A, T3 + 120_000);
a = rA3.book;
console.log(rA3.report.summary);
assert.equal(rA3.report.candidatesOpened.length, 1, "exactly one review case opens");
const candidate = a.exchange.candidates[0];
assert.equal(candidate.kind, "conflicting-signoff");
assert.equal(candidate.status, "open", "the engine must not resolve the conflict itself");
const [sideLocal, sideIncoming] = candidate.sides;
const bMappedId = a.observations.find(o => o.note === "B arrival rim photo").id;
console.log(`\nCandidate ${candidate.id} [${candidate.kind}] status=${candidate.status}`);
console.log(`Reason: ${candidate.reason}`);
for (const [name, side] of [["LOCAL A", sideLocal], ["INCOMING (via C)", sideIncoming]]) {
  const rim = side.evidence.find(e => e.anchorId === "rim");
  console.log(`\n  ${name}: ${side.device.label} (${side.device.id}) stage=${side.stage}`);
  console.log(`    transfer ${side.transferLocalId ?? "(merged into original)"} · ${new Date(side.at).toISOString()} · ${side.place}`);
  console.log(`    rim evidence local id=${rim.observationLocalId} fingerprint=${rim.fingerprint?.slice(0, 10)} note="${rim.note}"`);
}
assert.equal(sideLocal.evidence[0].observationLocalId, aIn.id);
assert.equal(sideIncoming.evidence[0].observationLocalId, bMappedId);
assert.notEqual(sideLocal.evidence[0].fingerprint, sideIncoming.evidence[0].fingerprint);
assert.equal(a.transfers.find(t => t.id === H).in.evidence[0].observationId, aIn.id, "A's original sign-off is untouched");

header("Act 6 · Provenance explains every evidence record's journey");
console.log("B's receipt photo as stored on A (" + bMappedId + "):");
console.log(chainText(evidenceLineage(a, bMappedId)));
assert.deepEqual(evidenceLineage(a, bMappedId).chain.map(h => h.packageId), ["pkg-b2", "pkg-c3"]);
console.log("\nA's dispatch photo " + aOut.id + " (looped A→B→C→A):");
console.log(chainText(evidenceLineage(a, aOut.id)));
assert.deepEqual(evidenceLineage(a, aOut.id).chain.map(h => h.packageId), ["pkg-a1", "pkg-b2", "pkg-c3"]);

header("Act 7 · Idempotency: the same package again is a no-op");
const rAgain = reconcilePackage(a, pkgC3, DEV_A, T3 + 130_000);
assert.equal(rAgain.report.duplicatePackage, true);
assert.equal(rAgain.book, a);
console.log(`Re-importing ${pkgC3.packageId} returns duplicatePackage=true and the identical workbook; candidates still ${a.exchange.candidates.length}.`);

header("Act 8 · Human review resolves the candidate (confirm) and records the link");
const resolved = resolveCandidate(a, candidate.id, "confirm", DEV_A, T3 + 200_000);
const link = resolved.exchange.links.at(-1);
console.log(`Candidate → ${resolved.exchange.candidates[0].status}; link ${link.id} by ${link.by} at ${new Date(link.confirmedAt).toISOString()}`);
console.log(`Linked transfer records: ${link.transferLocalIds.join(", ")}`);
assert.equal(resolved.exchange.candidates[0].status, "confirmed");
assert.ok(link.transferLocalIds.includes(H));
assert.throws(() => resolveCandidate(resolved, candidate.id, "confirm", DEV_A, T3 + 210_000), /already been reviewed/);

header("Act 9 · Separate movement, different sign-ins → duplicate candidate; human keeps them separate");
const dT0 = sampleTime + 70 * hour;
const dT1 = dT0 + 2 * hour;
const bookA2 = sampleWorkbook();
bookA2.observations.push(
  { ...sampleWorkbook().observations[0], id: "ha-out", capturedAt: dT0, note: "A independent dispatch", trace: traceA },
  { ...sampleWorkbook().observations[0], id: "ha-in", capturedAt: dT1, note: "A independent receipt", trace: traceA },
);
bookA2.transfers.push({
  id: "ha-1", objectId: "vessel",
  out: { at: dT0, place: "Study store", evidence: [{ anchorId: "rim", observationId: "ha-out" }, { anchorId: "foot", observationId: null }] },
  in: { at: dT1, place: "North gallery", evidence: [{ anchorId: "rim", observationId: "ha-in" }, { anchorId: "foot", observationId: null }] },
});
const bookB2 = sampleWorkbook();
bookB2.observations.push(
  { ...sampleWorkbook().observations[0], id: "hb-out", capturedAt: dT0, note: "B independent dispatch", trace: traceB },
  { ...sampleWorkbook().observations[0], id: "hb-in", capturedAt: dT1 + 60_000, note: "B independent receipt", trace: traceB },
);
bookB2.transfers.push({
  id: "hb-1", objectId: "vessel",
  out: { at: dT0, place: "Study store", evidence: [{ anchorId: "rim", observationId: "hb-out" }, { anchorId: "foot", observationId: null }] },
  in: { at: dT1 + 60_000, place: "North gallery", evidence: [{ anchorId: "rim", observationId: "hb-in" }, { anchorId: "foot", observationId: null }] },
});
const pkgDup = exportPackage(bookB2, DEV_B, dT1 + 120_000, "pkg-dup");
const rDup = reconcilePackage(bookA2, pkgDup, DEV_A, dT1 + 180_000);
assert.equal(rDup.report.candidatesOpened.length, 1);
const dupCase = rDup.book.exchange.candidates[0];
assert.equal(dupCase.kind, "duplicate-handover");
const dismissed = resolveCandidate(rDup.book, dupCase.id, "dismiss", DEV_A, dT1 + 200_000);
assert.equal(dismissed.exchange.candidates[0].status, "dismissed");
assert.equal(dismissed.exchange.links.length, 0);
assert.equal(dismissed.transfers.filter(t => ["ha-1", "hb-1"].includes(t.id)).length, 2, "both sign-offs stay live and separate");
console.log(`Duplicate case ${dupCase.id} [${dupCase.kind}] → dismissed by ${DEV_A.label}; ha-1 and hb-1 both remain as independent records; no link created.`);

header("Demo complete · all assertions passed");
console.log("The field workflow is offline-first: packages transport everything, identity survives id collisions,");
console.log("re-imports are idempotent, and conflicting evidence always reaches a human reviewer with full lineage.");
