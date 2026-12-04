# ConserveField

ConserveField is an offline condition workbook for collection staff who need to compare one physical inspection point across installation and transport. The glazed jar, paper study, inspection photographs and case history are synthetic.

## Run

Use Node 22.18 or newer and npm. Install the Expo toolchain once, then use the bundled evidence offline.

```sh
npm install --no-audit --no-fund
npm run typecheck
npm test
npm run demo
npm run demo:exchange
npm run build:web
npm run web
```

The core tests and replays can also run on a clean checkout using `node --test tests/*.test.mjs`, `node scripts/replay.mjs` and `node scripts/exchange-demo.mjs` (the exchange suite is included in `npm test`). Build output is in `dist/`. Use `npm start` with a compatible Expo SDK 54 client or native development build for camera capture. The web app uses bundled photos for offline practice. Native captures go in the app document directory. Browser and native workbooks use local storage provided by AsyncStorage and are independent. There is no network sync.

## Walk through the workbook

1. Open **Reinspect**, select **Rim**, then choose **Before obs-2** and **After obs-3**. The view changed and the old ruler was unverified. The app retains both photos and shows an uncertain change with no difference in millimeters. Choose **Before obs-1** and **After obs-4** to see the measurable front-on follow-up.
2. Open **Transfer**. The seeded transfer from Study store to North gallery still refers to observations 2 and 3. The foot ring has no paired evidence, and the Loading bay humidity reading is out of limits during transit.
3. Open **Capture**, select the inspection point and a sample or native photo, then mark two ruler positions and enter their actual distance. Use **Crack points** to mark the path in order. In the sample jar photos the prominent ruler ticks around image x=60 and x=180 are 20 mm apart. Verify the ruler only when its marks are in the same plane as the crack. Save observations with uncertain rulers to retain the visual evidence.
4. Sign a new dispatch, take and save a later observation for the rim, then sign receipt. Open each frozen photograph from the dossier. Add a temperature and humidity reading or a change explanation in **Conditions**. Leave the time empty for the device clock or enter a UTC minute. Only readings and explanations within the checkpoint window contribute to the transfer environment summary.

## Offline handover exchange (device-to-device reconciliation)

The **Handover** tab implements the round-trip dossier exchange between fully offline devices (origin tablet, receiving pad, relay phones). Packages are sealed text envelopes (`CONSERVEFIELD-HANDOVER/1` header + canonical JSON + FNV-1a checksum) transported by Share, messaging, file or manual copy-paste — there is no server and no network sync. The engine lives in `src/exchange/` (`model.ts` codecs/identity, `package.ts` export, `device.ts` stable device id, `reconcile.ts` merge/candidates/lineage) and is covered by `tests/exchange.test.mjs` and the narrated `npm run demo:exchange` script.

Field workflow:

1. Each install gets a stable device identity (persisted under `conservefield/device`); edit its label in the **This field device** panel. The label is attached to packages and human review decisions.
2. On the sending device choose the catalogue object in the top object switcher, open **Handover**, press **Generate handover package**, then **Share package…** or **Copy package text** and send the whole envelope (including the header line). The package contains the scoped object record, anchors, evidence, readings, notes, transfers, rounds, care and the exporter's provenance ledger.
3. On the receiving device paste the envelope into **Receive a handover package** and press **Import and reconcile**. A damaged, truncated or foreign envelope is rejected with a readable error and the workbook is untouched. The report summarizes matched/recognised/added records; field work can continue immediately on the updated local workbook.
4. Re-importing the same package id is a no-op (per-package receipt). Repeated A→B→C→A trips converge on the original transfer/sign-off via global provenance keys (`kind:originDeviceId:originRecordId`), content fingerprints and collision-free id minting; local ids, titles and anchor wording are never overwritten.
5. If two ends first signed the same handover with **different evidence**, reconciliation keeps both sign-in records and opens one deterministic review case (`conflicting-signoff` for the same lineage, `duplicate-handover` for independent look-alike movements) with two side cards, each showing device attribution, time/place, per-anchor evidence notes and an expandable photo. The system **never** auto-confirms: the field user presses **Confirm: these are one sign-off** (records a persisted `link` in the ledger) or **Keep separate** (dismissed, no link). Decisions persist through the same serialized workbook queue and travel inside later packages.
6. **Evidence lineage** (and the **Trace evidence origin** action on any candidate photo) shows the originating device, its original record id and every relay hop with package id, timestamp and device-to-device path. The **Relay network** panel lists every device and package receipt seen.

Merge rules worth knowing: catalogue number normalisation (`CF 014` ↔ `cf014-local`) identifies the same collection item; incoming anchors match by id → normalised label → normalised id → description and new points are appended without changing local wording; observations/readings/notes match by ledger identity then canonical content fingerprint before minting a fresh id; transfer correlation requires a score threshold **and** a hard link (within-24h time window or fingerprint-identical shared evidence), so same-object seed transfers with a generic "Study store" roster never produce false candidates. Every reconciliation and review decision is audit-clean.

中文要点：两端离线时通过可搬运的密封交接包来回传递同一件藏品的资料；接收端按本机编号（如 CF 014）认回同一对象、部位与证据并合并，绝不覆盖本机 id/标题/部位措辞；同一交接多次往返按全局来源键与内容指纹幂等收敛到原签收；两端初次签入证据不同时生成两个可查看的候选，系统不会自动确认，由人工"确认同一签收"或"保持分开"；证据血缘展示每条证据从原设备经各中继包流转的完整路径。

## Evidence rules

- A photo carries original dimensions, object and anchor identity, direction, timestamp, ordered crack points and an optional ruler. In locally verified calibration, the photo's pixel-space polyline length is converted to millimeters by the ruler.
- The baseline only permits comparison between two chronological observations of the same anchor with the same direction, verified scales and usable traces. An absolute difference of up to 0.50 mm is stable. Environment flags give context.
- Dispatch freezes a list of anchor and observation IDs from its cutoff. Receipt uses the same anchor list and evidence captured during the journey, excluding the dispatch observation itself. Missing checkpoint evidence stays visible. New observations do not replace signed IDs.
- The app stores a version-one workbook and serializes writes before exposing each new snapshot. Active form drafts are held in memory while their screen remains open.

## Workbook tools

The **Tools** tab opens the photo library, consecutive-condition comparisons, climate series, excursion groups, the custody register, journey stations and workbook activity. Open an inspection round to check off selected points with their original photographs and notes. In **Care actions**, assign a follow-up from a specific photograph, find work by due date and record its completion. Both workflows persist locally and appear in the activity register. The custody register can share the selected transfer report as text.
