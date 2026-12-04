import { test } from "node:test";
import assert from "node:assert/strict";
import { applyCommand, openWorkbook } from "../src/journal/workbook.ts";
import { sampleWorkbook, sampleTime } from "../src/journal/sample.ts";
import { workbookAudit } from "../src/journal/notebook-audit.ts";
import { buildPackage } from "../src/exchange/package.ts";
import {
  PACKAGE_HEADER, packageToText, parsePackageText,
} from "../src/exchange/model.ts";
import { reconcilePackage, resolveCandidate, exchangeOverview, evidenceLineage } from "../src/exchange/reconcile.ts";

const hour = 3_600_000;
const T0 = sampleTime + 40 * hour;
const T1 = T0 + 2 * hour;
const T3 = T0 + 3 * hour;

const DEV_A = { id: "dev-a", label: "Origin tablet A" };
const DEV_B = { id: "dev-b", label: "Receiving pad B" };
const DEV_C = { id: "dev-c", label: "Relay phone C" };

function parseText(text) {
  return parsePackageText(text);
}
function exportText(book, device, now, packageId) {
  return packageToText(buildPackage(book, device, { objectId: "vessel", now, packageId }));
}
function memoryStorage() {
  let raw = null;
  return {
    getItem: async () => raw,
    setItem: async (_key, value) => { raw = value; },
  };
}
function addObservation(book, patch) {
  const base = book.observations[0];
  const { id: _id, ...value } = base;
  const next = applyCommand(book, { kind: "observe", value: { ...value, ...patch } });
  return { book: next, observation: next.observations.at(-1) };
}
function dispatch(book, { at, place }) {
  const next = applyCommand(book, { kind: "dispatch", value: { objectId: "vessel", at, place } });
  return { book: next, transfer: next.transfers.at(-1) };
}
function receive(book, transferId, { at, place }) {
  const next = applyCommand(book, { kind: "receive", value: { objectId: "vessel", transferId, at, place } });
  return { book: next, transfer: next.transfers.find(item => item.id === transferId) };
}
function craftObservation(id, patch = {}) {
  return { ...sampleWorkbook().observations[0], id, ...patch };
}
const traceA = [{ x: 0.4, y: 0.32 }, { x: 0.45, y: 0.4 }, { x: 0.55, y: 0.48 }];
const traceB = [{ x: 0.42, y: 0.3 }, { x: 0.47, y: 0.37 }, { x: 0.5, y: 0.44 }, { x: 0.58, y: 0.5 }];

/**
 * The headline scenario: A dispatches H; B signs receipt with B evidence;
 * the package relays through C; A has also signed its own receipt with A
 * evidence before convergence. Returns the converging package text plus ids.
 */
function conflictScenario() {
  let a = sampleWorkbook();
  ({ book: a } = addObservation(a, { capturedAt: T0, note: "A dispatch rim photo" }));
  const aOut = a.observations.at(-1);
  ({ book: a } = dispatch(a, { at: T0, place: "Study store" }));
  const H = a.transfers.at(-1).id;

  const p1 = exportText(a, DEV_A, T0 + 1_000, "pkg-a1");

  let b = sampleWorkbook();
  b = reconcilePackage(b, parseText(p1), DEV_B, T0 + 2_000).book;
  ({ book: b } = addObservation(b, { capturedAt: T1, note: "B arrival rim photo", trace: traceB }));
  const bIn = b.observations.at(-1);
  ({ book: b } = receive(b, H, { at: T1 + 60_000, place: "North gallery" }));
  const p2 = exportText(b, DEV_B, T1 + 120_000, "pkg-b2");

  let c = sampleWorkbook();
  c = reconcilePackage(c, parseText(p2), DEV_C, T1 + 180_000).book;
  const p3 = exportText(c, DEV_C, T1 + 300_000, "pkg-c3");

  ({ book: a } = addObservation(a, { capturedAt: T3, note: "A own receipt rim photo", trace: traceA }));
  const aIn = a.observations.at(-1);
  ({ book: a } = receive(a, H, { at: T3 + 60_000, place: "North gallery" }));

  return { p1, p2, p3, H, aInId: aIn.id, bInId: bIn.id, aOutId: aOut.id, aBook: a };
}

test("package text seals, round-trips through text and rejects damage or foreign text", () => {
  const book = sampleWorkbook();
  const pkg = buildPackage(book, DEV_A, { objectId: "vessel", now: 1000, packageId: "pkg-codec" });
  const text = packageToText(pkg);
  assert.ok(text.startsWith(PACKAGE_HEADER));
  const back = parseText(text);
  assert.equal(back.packageId, "pkg-codec");
  assert.equal(back.origin.id, "dev-a");
  assert.equal(back.payload.transfers.length, 1);
  assert.equal(back.payload.observations.length, 4);
  assert.throws(() => parseText(""), /Paste a handover package/);
  assert.throws(() => parseText("just a note"), /not readable/);
  assert.throws(() => parseText("not a package at all {"), /not readable/);
  assert.throws(() => parseText(PACKAGE_HEADER + "\n" + JSON.stringify({ magic: "something-else", format: 1 })), /not a ConserveField/);
  assert.throws(() => parseText(text.replace("CF 014", "CF 999")), /damaged or incomplete/);
});

test("same local catalogue number recognises the incoming object, points and evidence", () => {
  const a = sampleWorkbook();
  const pkg = buildPackage(a, DEV_A, { objectId: "vessel", now: T0, packageId: "pkg-match" });

  // Receiver already holds CF 014 under a completely different local object id,
  // with its own local title and anchor wording that must survive.
  const b = sampleWorkbook();
  const localJar = b.objects[0];
  localJar.id = "cf014-local";
  localJar.title = "本地编号 CF 014 陶罐";
  localJar.anchors[0].label = "口沿 Rim";
  // Only the CF 014 jar's rows move to the local id; the CF 028 plate keeps "plate".
  for (const list of [b.observations, b.transfers, b.readings, b.notes]) {
    for (const row of list) {
      if (row.objectId === "vessel") row.objectId = "cf014-local";
    }
  }

  const result = reconcilePackage(b, pkg, DEV_B, T0 + 1);
  const book = result.book;
  assert.equal(result.report.objectMatched, true);
  assert.equal(result.report.objectCreated, false);
  assert.equal(book.objects.length, 2, "the incoming object is not duplicated");
  const jar = book.objects.find(item => item.accession === "CF 014");
  assert.equal(jar.id, "cf014-local", "the local object id is kept");
  assert.equal(jar.title, "本地编号 CF 014 陶罐", "local catalogue wording is not overwritten");
  assert.equal(jar.anchors[0].label, "口沿 Rim", "local anchor wording is not overwritten");
  assert.deepEqual(jar.anchors.map(item => item.id), ["rim", "foot"], "no duplicate inspection points");
  assert.equal(book.observations.some(item => item.objectId === "vessel"), false, "all evidence is remapped to the local object");
  assert.equal(book.observations.filter(item => item.objectId === "cf014-local").length, 4);
  assert.equal(result.report.counts.observationsAdded, 0, "identical evidence is recognised, not copied");
  assert.equal(result.report.counts.observationsMatched, 4);
  assert.equal(book.objects.find(item => item.id === "plate").accession, "CF 028");
  assert.equal(workbookAudit(book).needsReview, 0);
});

test("one handover crossing the devices repeatedly converges to the original sign-off", () => {
  let a = sampleWorkbook();
  ({ book: a } = addObservation(a, { capturedAt: T0, note: "A departure rim photo" }));
  const aOut = a.observations.at(-1);
  ({ book: a } = dispatch(a, { at: T0, place: "Study store" }));
  const H = a.transfers.at(-1).id;
  assert.equal(a.transfers.at(-1).out.evidence[0].observationId, aOut.id);

  const p1 = parseText(exportText(a, DEV_A, T0 + 1_000, "pkg-round-1"));
  let b = sampleWorkbook();
  const r1 = reconcilePackage(b, p1, DEV_B, T0 + 2_000);
  b = r1.book;
  assert.equal(r1.report.counts.observationsAdded, 1);
  assert.equal(r1.report.counts.transfersInserted, 1);
  assert.equal(b.observations.at(-1).id, "obs-11");
  const imported = b.transfers.find(item => item.id === H);
  assert.ok(imported && !imported.in, "the open dispatch arrives without a receipt");

  ({ book: b } = addObservation(b, { capturedAt: T1, note: "B arrival rim photo", trace: traceB }));
  const bIn = b.observations.at(-1);
  // The shared id counter was advanced by the imported transfer-12 suffix, so
  // the new evidence mints obs-13 (never colliding with an existing id).
  assert.equal(bIn.id, "obs-13");
  ({ book: b } = receive(b, H, { at: T1 + 60_000, place: "North gallery" }));
  const signedOnB = b.transfers.find(item => item.id === H);
  assert.equal(signedOnB.in.evidence.find(ref => ref.anchorId === "rim").observationId, bIn.id);

  // B sends the signed handover back; A finds the original transfer and receipt.
  const p2 = parseText(exportText(b, DEV_B, T1 + 120_000, "pkg-round-2"));
  const r2 = reconcilePackage(a, p2, DEV_A, T1 + 180_000);
  a = r2.book;
  const signedOnA = a.transfers.find(item => item.id === H);
  assert.equal(signedOnA.in.evidence.find(ref => ref.anchorId === "rim").observationId, bIn.id);
  assert.ok(a.observations.find(item => item.id === bIn.id && item.note === "B arrival rim photo"));
  assert.equal(r2.report.candidatesOpened.length, 0);
  // p2 carries both the shared sample seed transfer-6 and the round-tripping H;
  // both converge onto A's original records (H finds its original sign-off).
  assert.equal(r2.report.counts.transfersMerged, 2);
  assert.equal(r2.report.counts.transfersInserted, 0);

  // The very same package text arriving again is a no-op.
  const r3 = reconcilePackage(a, p2, DEV_A, T1 + 200_000);
  assert.equal(r3.report.duplicatePackage, true);
  assert.equal(r3.book, a);

  // A exports a fresh package after convergence; B re-imports and keeps its receipt.
  const p3 = parseText(exportText(a, DEV_A, T1 + 300_000, "pkg-round-3"));
  const transferCount = b.transfers.length;
  const r4 = reconcilePackage(b, p3, DEV_B, T1 + 360_000);
  b = r4.book;
  assert.equal(b.transfers.length, transferCount, "no duplicate handover is created");
  const stillOriginal = b.transfers.find(item => item.id === H);
  assert.equal(stillOriginal.in.evidence.find(ref => ref.anchorId === "rim").observationId, bIn.id);
  assert.equal(b.observations.filter(item => item.id === bIn.id).length, 1);
  assert.equal(r4.report.candidatesOpened.length, 0);
  assert.equal(workbookAudit(b).needsReview, 0);
});

test("different first sign-in evidence produces two viewable candidates that stay unconfirmed", () => {
  const scene = conflictScenario();
  const merged = reconcilePackage(scene.aBook, parseText(scene.p3), DEV_A, T3 + 120_000);
  const book = merged.book;
  assert.equal(merged.report.candidatesOpened.length, 1);
  const candidate = book.exchange.candidates[0];
  assert.ok(candidate, "a candidate case is recorded");
  assert.equal(candidate.status, "open", "the system never confirms the pair itself");
  assert.equal(candidate.kind, "conflicting-signoff");

  const rim = side => side.evidence.find(row => row.anchorId === "rim");
  const [sideLocal, sideIncoming] = candidate.sides;
  // B's arrival photo collides with A's own obs-13 id on the merged device, so
  // the engine mints a fresh local id and points the candidate at that mapping.
  const bEvidenceLocalId = book.observations.find(item => item.note === "B arrival rim photo")?.id;
  assert.ok(bEvidenceLocalId, "B's evidence is present in the merged workbook");
  assert.notEqual(bEvidenceLocalId, scene.bInId, "the colliding local id was not reused");
  assert.equal(rim(sideLocal).observationLocalId, scene.aInId);
  assert.equal(rim(sideIncoming).observationLocalId, bEvidenceLocalId);
  assert.notEqual(rim(sideLocal).fingerprint, rim(sideIncoming).fingerprint, "the two evidence sets differ");
  assert.equal(sideLocal.device.id, DEV_A.id);
  assert.equal(sideIncoming.device.id, DEV_B.id, "the incoming sign-in is attributed to the device that made it");

  // The local original sign-off survives untouched.
  const handover = book.transfers.find(item => item.id === scene.H);
  assert.equal(handover.in.evidence.find(ref => ref.anchorId === "rim").observationId, scene.aInId);
  assert.ok(book.observations.find(item => item.id === bEvidenceLocalId && item.note === "B arrival rim photo"));

  // A fresh re-convergence package from the relay re-opens the SAME case, not a second one.
  const cBook = reconcilePackage(sampleWorkbook(), parseText(scene.p2), DEV_C, T1 + 180_000).book;
  const p4Real = packageToText(buildPackage(cBook, DEV_C, { objectId: "vessel", now: T1 + 400_000, packageId: "pkg-c4" }));
  const reconverged = reconcilePackage(book, parseText(p4Real), DEV_A, T3 + 200_000);
  assert.equal(reconverged.report.candidatesOpened.length, 0);
  assert.equal(reconverged.book.exchange.candidates.length, 1);
  assert.equal(reconverged.book.exchange.candidates[0].status, "open");
  const stillA = reconverged.book.transfers.find(item => item.id === scene.H);
  assert.equal(stillA.in.evidence.find(ref => ref.anchorId === "rim").observationId, scene.aInId);
});

test("provenance explains how evidence travelled from the original device through relays", () => {
  const scene = conflictScenario();
  const book = reconcilePackage(scene.aBook, parseText(scene.p3), DEV_A, T3 + 120_000).book;

  // B's receipt photo was remapped to a minted id on A (collision with A's own obs-13).
  const bEvidenceLocalId = book.observations.find(item => item.note === "B arrival rim photo")?.id;
  const bLineage = evidenceLineage(book, bEvidenceLocalId);
  assert.ok(bLineage, "lineage is available for the imported evidence");
  assert.equal(bLineage.origin.id, DEV_B.id);
  assert.equal(bLineage.originId, scene.bInId, "the origin record id is the one B minted");
  assert.deepEqual(bLineage.chain.map(hop => hop.packageId), ["pkg-b2", "pkg-c3"]);
  assert.equal(bLineage.chain[0].from.id, DEV_B.id);
  assert.equal(bLineage.chain[0].to.id, DEV_C.id);
  assert.equal(bLineage.chain[1].to.id, DEV_A.id);

  // A's own dispatch photo looped A -> B -> C -> A.
  const aLineage = evidenceLineage(book, scene.aOutId);
  assert.equal(aLineage.origin.id, DEV_A.id);
  assert.deepEqual(aLineage.chain.map(hop => hop.packageId), ["pkg-a1", "pkg-b2", "pkg-c3"]);

  const native = evidenceLineage(sampleWorkbook(), "obs-1");
  assert.equal(native.native, true);
  assert.equal(native.chain.length, 0);
});

test("two independently created sign-ins for one movement become a duplicate candidate", () => {
  // Its own timeline, well after the seed transfer-6 window, so the two crafted
  // handovers correlate with each other and never with the sample seed.
  const dT0 = sampleTime + 70 * hour;
  const dT1 = dT0 + 2 * hour;
  const bookA = sampleWorkbook();
  bookA.observations.push(
    craftObservation("a-out", { capturedAt: dT0, note: "A dispatch photograph", trace: traceA }),
    craftObservation("a-in", { capturedAt: dT1, note: "A receipt photograph", trace: traceA }),
  );
  bookA.transfers.push({
    id: "ha-1", objectId: "vessel",
    out: { at: dT0, place: "Study store", evidence: [{ anchorId: "rim", observationId: "a-out" }, { anchorId: "foot", observationId: null }] },
    in: { at: dT1, place: "North gallery", evidence: [{ anchorId: "rim", observationId: "a-in" }, { anchorId: "foot", observationId: null }] },
  });

  const bookB = sampleWorkbook();
  bookB.observations.push(
    craftObservation("b-out", { capturedAt: dT0, note: "B dispatch photograph", trace: traceB }),
    craftObservation("b-in", { capturedAt: dT1 + 60_000, note: "B receipt photograph", trace: traceB }),
  );
  bookB.transfers.push({
    id: "hb-1", objectId: "vessel",
    out: { at: dT0, place: "Study store", evidence: [{ anchorId: "rim", observationId: "b-out" }, { anchorId: "foot", observationId: null }] },
    in: { at: dT1 + 60_000, place: "North gallery", evidence: [{ anchorId: "rim", observationId: "b-in" }, { anchorId: "foot", observationId: null }] },
  });

  const pkg = buildPackage(bookB, DEV_B, { objectId: "vessel", now: dT1 + 120_000, packageId: "pkg-dup" });
  const result = reconcilePackage(bookA, pkg, DEV_A, dT1 + 180_000);
  const book = result.book;
  assert.equal(result.report.candidatesOpened.length, 1);
  const candidate = book.exchange.candidates[0];
  assert.equal(candidate.kind, "duplicate-handover");
  assert.equal(candidate.status, "open");
  assert.ok(candidate.signals.some(signal => signal.includes("same receipt location")));
  const [sideA, sideB] = candidate.sides;
  assert.equal(sideA.transferLocalId, "ha-1");
  assert.equal(sideB.transferLocalId, "hb-1");
  assert.equal(sideA.evidence[0].observationLocalId, "a-in");
  assert.equal(sideB.evidence[0].observationLocalId, "b-in");
  // Both records stay live and neither overwrote the other.
  assert.equal(book.transfers.filter(item => ["ha-1", "hb-1"].includes(item.id)).length, 2);
  assert.equal(book.transfers.find(item => item.id === "ha-1").in.evidence[0].observationId, "a-in");
  assert.equal(book.transfers.find(item => item.id === "hb-1").in.evidence[0].observationId, "b-in");
  assert.equal(workbookAudit(book).needsReview, 0);

  // Dismiss keeps them as separate sign-offs and creates no link.
  const dismissed = resolveCandidate(book, candidate.id, "dismiss", DEV_A, dT1 + 200_000);
  assert.equal(dismissed.exchange.candidates[0].status, "dismissed");
  assert.equal(dismissed.exchange.links.length, 0);
  assert.throws(() => resolveCandidate(dismissed, candidate.id, "confirm", DEV_A, dT1 + 210_000), /already been reviewed/);

  // A fresh convergence on an untouched merge can confirm the pair and link them.
  const fresh = reconcilePackage(bookA, pkg, DEV_A, dT1 + 180_000).book;
  const openCase = fresh.exchange.candidates[0];
  const confirmed = resolveCandidate(fresh, openCase.id, "confirm", DEV_A, dT1 + 220_000);
  assert.equal(confirmed.exchange.candidates[0].status, "confirmed");
  assert.deepEqual(confirmed.exchange.links[0].transferLocalIds.sort(), ["ha-1", "hb-1"]);
});

test("import and candidate resolution persist through the serialized workbook storage", async () => {
  const scene = conflictScenario();
  const storage = memoryStorage();
  const session = await openWorkbook(storage, sampleWorkbook);

  // Replay device A's local sign-in steps on the session (same deterministic ids).
  let current = session.snapshot();
  const base = current.observations[0];
  const { id: _id, ...obsBase } = base;
  await session.submit({ kind: "observe", value: { ...obsBase, capturedAt: T0, note: "A dispatch rim photo" } });
  await session.submit({ kind: "dispatch", value: { objectId: "vessel", at: T0, place: "Study store" } });
  const H = session.snapshot().transfers.at(-1).id;
  await session.submit({ kind: "observe", value: { ...obsBase, capturedAt: T3, note: "A own receipt rim photo", trace: traceA } });
  const aInId = session.snapshot().observations.at(-1).id;
  await session.submit({ kind: "receive", value: { objectId: "vessel", transferId: H, at: T3 + 60_000, place: "North gallery" } });

  const imported = await session.importExchange(scene.p3, DEV_A);
  assert.equal(imported.report.candidatesOpened.length, 1);
  const caseId = session.snapshot().exchange.candidates[0].id;
  const rimLocal = session.snapshot().exchange.candidates[0].sides[0].evidence.find(row => row.anchorId === "rim");
  assert.equal(rimLocal.observationLocalId, aInId);

  await session.resolveExchange(caseId, "confirm", DEV_A, T3 + 300_000);
  const reopened = (await openWorkbook(storage, sampleWorkbook)).snapshot();
  assert.equal(reopened.exchange.device.id, DEV_A.id);
  assert.equal(reopened.exchange.candidates[0].status, "confirmed");
  assert.equal(reopened.exchange.links[0].caseId, caseId);
  assert.ok(reopened.exchange.packages["pkg-c3"]);
  const handover = reopened.transfers.find(item => item.id === H);
  assert.equal(handover.in.evidence.find(ref => ref.anchorId === "rim").observationId, aInId);
});

test("exchange overview lists every device seen across relays", () => {
  const scene = conflictScenario();
  const book = reconcilePackage(scene.aBook, parseText(scene.p3), DEV_A, T3 + 120_000).book;
  const overview = exchangeOverview(book);
  const ids = overview.devices.map(device => device.id);
  assert.ok(ids.includes("dev-a") && ids.includes("dev-b") && ids.includes("dev-c"));
  assert.equal(overview.openCandidates, 1);
  assert.ok(overview.packageCount >= 1);
});
