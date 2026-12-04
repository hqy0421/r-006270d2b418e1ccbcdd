import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Share, StyleSheet, Text, TextInput, View } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { ObjectRecord } from "../assessment/evidence.ts";
import type { Session, Workbook } from "../journal/workbook.ts";
import type { DeviceIdentity, ExchangePackage, CandidateCase, CandidateSide } from "../exchange/model.ts";
import { packageToText } from "../exchange/model.ts";
import { buildPackage } from "../exchange/package.ts";
import { evidenceLineage, exchangeOverview } from "../exchange/reconcile.ts";
import type { ImportReport } from "../exchange/reconcile.ts";
import { loadOrCreateDevice, saveDeviceLabel } from "../exchange/device.ts";
import { Action, Entry, Panel, colors, errorText, timeLabel, ui } from "./design.tsx";
import { EvidencePhoto } from "./Review.tsx";

type RowExpansion = { photo?: boolean; lineage?: boolean };

export function HandoverExchange({ object, book, session }: {
  object: ObjectRecord;
  book: Workbook;
  session: Session;
}) {
  const [device, setDevice] = useState<DeviceIdentity | null>(null);
  const [labelDraft, setLabelDraft] = useState("");
  const [deviceNotice, setDeviceNotice] = useState("");

  const [exportPkg, setExportPkg] = useState<ExchangePackage | null>(null);
  const [exportError, setExportError] = useState("");

  const [packageDraft, setPackageDraft] = useState("");
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState("");
  const [report, setReport] = useState<ImportReport | null>(null);
  const [notice, setNotice] = useState("");

  const [busyCase, setBusyCase] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [expanded, setExpanded] = useState<Record<string, RowExpansion>>({});
  const [lineageObsId, setLineageObsId] = useState("");

  useEffect(() => {
    let active = true;
    loadOrCreateDevice(AsyncStorage)
      .then((value) => { if (active) { setDevice(value); setLabelDraft(value.label); } })
      .catch((error) => { if (active) setActionError(errorText(error)); });
    return () => { active = false; };
  }, []);

  // The exported package is scoped to one catalogue object; drop it on switch.
  useEffect(() => {
    setExportPkg(null);
    setExportError("");
    setReport(null);
  }, [object.id]);

  const overview = useMemo(() => exchangeOverview(book), [book]);
  const candidates = book.exchange?.candidates ?? [];
  const openCount = candidates.filter(item => item.status === "open").length;
  const objectObservations = useMemo(
    () => book.observations.filter(item => item.objectId === object.id),
    [book.observations, object.id],
  );
  const lineageObs = objectObservations.find(item => item.id === lineageObsId) ?? objectObservations[0];

  async function ensureDevice(): Promise<DeviceIdentity | null> {
    if (device) return device;
    try {
      const loaded = await loadOrCreateDevice(AsyncStorage);
      setDevice(loaded);
      setLabelDraft(loaded.label);
      return loaded;
    } catch (error) {
      setActionError(errorText(error));
      return null;
    }
  }

  async function saveLabel() {
    if (!device) return;
    setDeviceNotice("");
    setActionError("");
    try {
      const saved = await saveDeviceLabel(AsyncStorage, device, labelDraft);
      setDevice(saved);
      setLabelDraft(saved.label);
      setDeviceNotice("Device label saved. New packages and sign-offs will use it.");
    } catch (error) {
      setActionError(errorText(error));
    }
  }

  function generatePackage() {
    setExportError("");
    setNotice("");
    const build = (identity: DeviceIdentity) => {
      try {
        const pkg = buildPackage(book, identity, { objectId: object.id });
        setExportPkg(pkg);
        setNotice(`Package ${pkg.packageId} is ready to send for ${object.accession}.`);
      } catch (error) {
        setExportError(errorText(error));
      }
    };
    if (device) build(device);
    else void ensureDevice().then(identity => { if (identity) build(identity); });
  }

  async function sharePackage() {
    if (!exportPkg) return;
    setActionError("");
    try {
      await Share.share({
        title: `ConserveField handover ${object.accession}`,
        message: packageToText(exportPkg),
      });
    } catch (error) {
      setActionError(`Sharing is not available here (${errorText(error)}). Select the package text and copy it instead.`);
    }
  }

  async function copyPackage() {
    if (!exportPkg) return;
    const text = packageToText(exportPkg);
    try {
      const clipboard = (globalThis as { navigator?: { clipboard?: { writeText?: (value: string) => Promise<void> } } }).navigator?.clipboard;
      if (clipboard?.writeText) {
        await clipboard.writeText(text);
        setNotice("Package text copied to the clipboard.");
        return;
      }
      throw new Error("no clipboard");
    } catch {
      setNotice("Select the package text below and copy it manually (long-press on a device, or Ctrl/Cmd+C on the web).");
    }
  }

  async function importPackage() {
    setImportError("");
    setActionError("");
    setReport(null);
    setNotice("");
    if (!packageDraft.trim()) {
      setImportError("Paste a handover package from the other device first.");
      return;
    }
    const identity = await ensureDevice();
    if (!identity) return;
    setImportBusy(true);
    try {
      const result = await session.importExchange(packageDraft, identity);
      setReport(result.report);
      setPackageDraft("");
      setNotice(result.report.duplicatePackage
        ? "This package was already received on this device; the original records and sign-off are unchanged."
        : "Package reconciled. Field work can continue immediately.");
    } catch (error) {
      setImportError(errorText(error));
    } finally {
      setImportBusy(false);
    }
  }

  async function resolveCase(caseId: string, decision: "confirm" | "dismiss") {
    const identity = await ensureDevice();
    if (!identity) return;
    setActionError("");
    setBusyCase(caseId);
    try {
      await session.resolveExchange(caseId, decision, identity);
      setNotice(decision === "confirm"
        ? "The two sign-in candidates are confirmed as one handover and linked in the ledger."
        : "The candidates are kept as separate sign-offs; no link was created.");
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setBusyCase(null);
    }
  }

  function toggleRow(key: string, part: keyof RowExpansion) {
    setExpanded(previous => ({
      ...previous,
      [key]: { ...previous[key], [part]: !previous[key]?.[part] },
    }));
  }

  const sortedCandidates = [...candidates].sort((a, b) =>
    (a.status === "open" ? 0 : 1) - (b.status === "open" ? 0 : 1) || b.updatedAt - a.updatedAt);

  return <View style={ui.stack}>
    <View>
      <Text style={ui.title}>Handover exchange</Text>
      <Text style={ui.muted}>
        Pass the same collection item&apos;s dossier between offline devices as sealed packages —
        no network or account. Matching catalogue numbers recognise the original object; every
        import is idempotent and disputed sign-ins stay for a human decision.
      </Text>
    </View>

    {notice ? <View style={ui.standout} accessibilityLiveRegion="polite">
      <Text style={ui.body}>{notice}</Text>
    </View> : null}
    {actionError ? <View style={ui.warn} accessibilityRole="alert">
      <Text style={ui.error}>{actionError}</Text>
    </View> : null}

    <Panel title="This field device">
      {device ? <>
        <Text style={ui.muted}>Stable device identity · {device.id}</Text>
        <Entry label="Device label (attached to packages and review decisions)" value={labelDraft} onChange={setLabelDraft} />
        <View style={ui.row}>
          <Action text="Save device label" onPress={() => void saveLabel()} />
        </View>
        {deviceNotice ? <Text style={ui.muted}>{deviceNotice}</Text> : null}
        <Text style={ui.muted}>Packages are the only transport: share the text or a file/message between devices, even with no connectivity.</Text>
      </> : <ActivityIndicator accessibilityLabel="Loading device identity" color={colors.accent} />}
    </Panel>

    <Panel title={`Send · ${object.accession} ${object.title}`}>
      <Text style={ui.body}>
        Export this object&apos;s catalogue record, inspection points, evidence, readings, notes and
        handover history. The package carries the device provenance ledger so evidence can be traced
        through any number of relay devices.
      </Text>
      <Action primary text={exportPkg ? "Regenerate package" : "Generate handover package"} onPress={generatePackage} />
      {exportError ? <Text style={ui.error} accessibilityRole="alert">{exportError}</Text> : null}
      {exportPkg ? <>
        <View style={ui.row}>
          <Action text="Share package…" onPress={() => void sharePackage()} />
          <Action text="Copy package text" onPress={() => void copyPackage()} />
        </View>
        <Text style={ui.muted}>
          Package {exportPkg.packageId} · sealed {timeLabel(exportPkg.createdAt)} · {packageToText(exportPkg).length} characters
        </Text>
        <View style={styles.packageBox}>
          <Text selectable style={styles.packageText}>{packageToText(exportPkg)}</Text>
        </View>
      </> : <Text style={ui.muted}>Generate a package, then share or copy its full text to the receiving device.</Text>}
    </Panel>

    <Panel title="Receive a handover package">
      <Text style={ui.muted}>Paste the entire package, including the first line CONSERVEFIELD-HANDOVER/1. A damaged or foreign package is rejected without changing the workbook.</Text>
      <TextInput
        accessibilityLabel="Pasted handover package"
        multiline
        value={packageDraft}
        onChangeText={setPackageDraft}
        placeholder={"CONSERVEFIELD-HANDOVER/1\n{ ...sealed package JSON... }"}
        placeholderTextColor={colors.muted}
        style={[ui.input, styles.packageInput]}
      />
      <View style={ui.row}>
        <Action primary text={importBusy ? "Importing…" : "Import and reconcile"} disabled={importBusy} onPress={() => void importPackage()} />
      </View>
      {importError ? <Text style={ui.error} accessibilityRole="alert">{importError}</Text> : null}
      {report ? <ImportReportCard report={report} /> : null}
    </Panel>

    <Panel title={`Sign-off review · ${openCount} open`}>
      {candidates.length === 0
        ? <Text style={ui.body}>No review candidates yet. When two devices signed the same handover with different evidence, both candidate sign-ins appear here and are never auto-confirmed.</Text>
        : <View style={ui.stack}>
            {sortedCandidates.map(candidate => (
              <CandidateCard
                key={candidate.id}
                candidate={candidate}
                book={book}
                busy={busyCase === candidate.id}
                expanded={expanded}
                onToggle={toggleRow}
                onResolve={resolveCase}
              />
            ))}
          </View>}
    </Panel>

    <Panel title="Evidence lineage">
      <Text style={ui.muted}>Select evidence to explain which device originally captured it and which relay packages carried it.</Text>
      <View style={ui.row}>
        {objectObservations.map(item => (
          <Action
            key={item.id}
            text={`${item.id}${item.note ? ` · ${item.note.slice(0, 18)}` : ""}`}
            selected={lineageObs?.id === item.id}
            onPress={() => setLineageObsId(item.id)}
          />
        ))}
      </View>
      {lineageObs ? <LineageBlock book={book} observationId={lineageObs.id} /> : null}
    </Panel>

    <Panel title="Relay network">
      <Text style={ui.body}>
        {overview.packageCount} package receipt{overview.packageCount === 1 ? "" : "s"} · {overview.devices.length} device{overview.devices.length === 1 ? "" : "s"} seen · {overview.links.length} confirmed link{overview.links.length === 1 ? "" : "s"}
      </Text>
      <View style={ui.row}>
        {overview.devices.map(item => (
          <View key={item.id} style={styles.deviceChip}>
            <Text style={[ui.body, ui.bold]}>{item.label}</Text>
            <Text style={ui.muted}>{item.id}</Text>
          </View>
        ))}
      </View>
    </Panel>
  </View>;
}

function ImportReportCard({ report }: { report: ImportReport }) {
  const c = report.counts;
  return <View style={ui.standout}>
    <Text style={[ui.body, ui.bold]}>{report.duplicatePackage ? "Duplicate package ignored" : "Reconciliation report"}</Text>
    <Text style={ui.body}>{report.summary}</Text>
    {!report.duplicatePackage ? <Text style={ui.muted}>
      Object matched: {report.objectMatched ? "yes (local catalogue record kept)" : report.objectCreated ? "created" : "no"} ·
      {" "}evidence +{c.observationsAdded} new / {c.observationsMatched} recognised ·
      {" "}points +{c.anchorsAdded} · handovers +{c.transfersInserted} inserted / {c.transfersMerged} converged ·
      {" "}readings {c.readingsAdded + c.readingsMatched} · notes {c.notesAdded + c.notesMatched} · rounds +{c.roundsAdded} · care +{c.careAdded}
    </Text> : null}
    {report.warnings.map(warning => <Text key={warning} style={ui.error}>{warning}</Text>)}
  </View>;
}

function CandidateCard({ candidate, book, busy, expanded, onToggle, onResolve }: {
  candidate: CandidateCase;
  book: Workbook;
  busy: boolean;
  expanded: Record<string, RowExpansion>;
  onToggle: (key: string, part: keyof RowExpansion) => void;
  onResolve: (caseId: string, decision: "confirm" | "dismiss") => void;
}) {
  return <View style={candidate.status === "open" ? ui.warn : ui.standout}>
    <View style={ui.row}>
      <Text style={[ui.body, ui.bold]}>
        {candidate.kind === "conflicting-signoff" ? "Conflicting sign-off" : "Duplicate handover"}
      </Text>
      <StatusBadge status={candidate.status} />
    </View>
    <Text style={ui.muted}>{candidate.accession} · {candidate.title}</Text>
    <Text style={ui.body}>{candidate.reason}</Text>
    <View style={ui.row}>
      {candidate.signals.map(signal => <Text key={signal} style={styles.signal}>• {signal}</Text>)}
    </View>

    <View style={styles.sides}>
      {candidate.sides.map((side, sideIndex) => (
        <CandidateSideCard
          key={`${candidate.id}-side-${sideIndex}`}
          side={side}
          book={book}
          rowKeyPrefix={`${candidate.id}:${sideIndex}`}
          expanded={expanded}
          onToggle={onToggle}
        />
      ))}
    </View>

    {candidate.status === "open" ? <View style={ui.row}>
      <Action primary text="Confirm: these are one sign-off" disabled={busy} onPress={() => onResolve(candidate.id, "confirm")} />
      <Action text="Keep separate" disabled={busy} onPress={() => onResolve(candidate.id, "dismiss")} />
    </View> : (
      <Text style={ui.muted}>
        Reviewed {candidate.resolution?.decision === "confirm" ? "as one handover (confirmed)" : "as separate sign-offs (dismissed)"}
        {candidate.resolution ? ` by ${candidate.resolution.by} at ${timeLabel(candidate.resolution.at)}` : ""}.
      </Text>
    )}
  </View>;
}

function StatusBadge({ status }: { status: CandidateCase["status"] }) {
  const palette = status === "open"
    ? { bg: colors.rust, fg: colors.card }
    : status === "confirmed"
      ? { bg: colors.accent, fg: colors.card }
      : { bg: colors.muted, fg: colors.card };
  return <View style={[styles.badge, { backgroundColor: palette.bg }]}>
    <Text style={[styles.badgeText, { color: palette.fg }]}>{status}</Text>
  </View>;
}

function CandidateSideCard({ side, book, rowKeyPrefix, expanded, onToggle }: {
  side: CandidateSide;
  book: Workbook;
  rowKeyPrefix: string;
  expanded: Record<string, RowExpansion>;
  onToggle: (key: string, part: keyof RowExpansion) => void;
}) {
  return <View style={styles.sideCard}>
    <Text style={[ui.body, ui.bold]}>
      {side.stage === "receipt" ? "Receipt sign-in" : "Dispatch sign-in"} · {side.device.label}
    </Text>
    <Text style={ui.muted}>{side.device.id} · origin record {side.originDeviceId}/{side.originTransferId}</Text>
    <Text style={ui.muted}>{timeLabel(side.at)} · {side.place || "location not recorded"}</Text>
    {side.transferLocalId ? <Text style={ui.muted}>Local transfer record · {side.transferLocalId}</Text>
      : <Text style={ui.muted}>Merged into the original transfer record</Text>}
    {side.evidence.length === 0 ? <Text style={ui.muted}>This checkpoint has no evidence rows.</Text> : null}
    {side.evidence.map((row, index) => {
      const key = `${rowKeyPrefix}:${row.anchorId}:${index}`;
      const observation = row.observationLocalId
        ? book.observations.find(item => item.id === row.observationLocalId)
        : undefined;
      const expansion = expanded[key] ?? {};
      return <View key={key} style={styles.evidenceRow}>
        <Text style={ui.body}>
          <Text style={ui.bold}>{row.anchorLabel}</Text>
          {row.capturedAt ? ` · ${timeLabel(row.capturedAt)}` : " · time unknown"}
        </Text>
        {row.note ? <Text style={ui.muted}>{row.note}</Text> : null}
        <View style={ui.row}>
          {row.observationLocalId ? <Action
            text={expansion.photo ? "Hide photo" : "View evidence photo"}
            selected={Boolean(expansion.photo)}
            onPress={() => onToggle(key, "photo")}
          /> : <Text style={ui.muted}>No linked observation id</Text>}
          {row.observationLocalId ? <Action
            text={expansion.lineage ? "Hide origin chain" : "Trace evidence origin"}
            selected={Boolean(expansion.lineage)}
            onPress={() => onToggle(key, "lineage")}
          /> : null}
        </View>
        {expansion.photo ? (
          observation ? <EvidencePhoto observation={observation} />
            : <Text style={ui.error}>The evidence record {row.observationLocalId} is not present in this workbook yet.</Text>
        ) : null}
        {expansion.lineage && row.observationLocalId
          ? <LineageBlock book={book} observationId={row.observationLocalId} /> : null}
      </View>;
    })}
  </View>;
}

function LineageBlock({ book, observationId }: {
  book: Workbook;
  observationId: string;
}) {
  const lineage = evidenceLineage(book, observationId);
  if (!lineage) return <Text style={ui.muted}>No lineage is recorded for this evidence.</Text>;
  if (lineage.native && lineage.chain.length === 0) {
    return <View style={ui.standout}>
      <Text style={ui.body}>This evidence originated on this device ({lineage.origin.label} · {lineage.origin.id}) and has not crossed a package yet.</Text>
    </View>;
  }
  return <View style={ui.standout}>
    <Text style={[ui.body, ui.bold]}>
      Original device · {lineage.origin.label} ({lineage.origin.id}) · record {lineage.originId}
    </Text>
    {lineage.chain.length === 0
      ? <Text style={ui.muted}>Origin known; no relay hops recorded.</Text>
      : lineage.chain.map((hop, index) => (
        <View key={`${hop.packageId}-${index}`} style={styles.hop}>
          <Text style={ui.body}>{index + 1}. Package {hop.packageId} · {timeLabel(hop.at)}</Text>
          <Text style={ui.muted}>{hop.from.label} ({hop.from.id}) → {hop.to.label} ({hop.to.id})</Text>
        </View>
      ))}
  </View>;
}

const styles = StyleSheet.create({
  packageBox: {
    borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.card,
    padding: 10,
  },
  packageInput: { minHeight: 150, fontFamily: "monospace", fontSize: 12 },
  packageText: { fontFamily: "monospace", fontSize: 11, lineHeight: 15, color: colors.ink },
  signal: { color: colors.muted, fontSize: 13, lineHeight: 18 },
  badge: { borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3, alignSelf: "flex-start" },
  badgeText: { fontSize: 12, fontWeight: "700", textTransform: "uppercase" },
  sides: { gap: 10 },
  sideCard: {
    borderWidth: 1, borderColor: colors.border, borderRadius: 10, backgroundColor: colors.card,
    padding: 12, gap: 7,
  },
  evidenceRow: { borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 8, gap: 6 },
  hop: { gap: 2, paddingVertical: 4 },
  deviceChip: {
    borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.card,
    paddingHorizontal: 10, paddingVertical: 6, gap: 1, maxWidth: 260,
  },
});
