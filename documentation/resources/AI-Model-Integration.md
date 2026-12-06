# AI Model Integration

> **Related**: [File-Transfer-Protocol.md](File-Transfer-Protocol.md) (BLE file transfer), [04-ENGINEER-CONSOLE.md](../onboarding/04-ENGINEER-CONSOLE.md) (OP parameters, `loadmodel` command).
>
> **Where this fits:** the mobile app owns **deployment** (stage 5) of the end-to-end
> Embedded Model Lifecycle (`documentation/resources/embedded-model-lifecycle.md` in the
> [ww-website](https://github.com/wildlifeai/ww-website) repo)
> — models are uploaded, converted, and label-mapped on the website, then this app transfers a
> `validated` model to the device over BLE (or the user copies the SD-card manifest). On-device
> inference and the resulting EXIF predictions are downstream.

## Architecture

The backend uses a **family + version** model for AI models with lifecycle tracking.

| Concept | DB Table | Firmware Relevance |
|---------|----------|-------------------|
| **Model Family** | `ai_model_families` | Owns `firmware_model_id` (stable integer for OP 14) |
| **Model Version** | `ai_models` | Each row = one binary. Has `version_number` (integer for OP 15) |
| **Lifecycle Status** | `ai_models.status` | Only `validated` and `deployed` models are synced to devices |

### Firmware ID Mapping

The device loads models using two integers from `CONFIG.TXT`:

| Firmware OP | DB Column | Example |
|-------------|-----------|---------|
| OP 14 (`project_id`) | `ai_model_families.firmware_model_id` | `42` |
| OP 15 (`deploy_version`) | `ai_models.version_number` | `2` |

These produce the SD card filename: `42V2.TFL` (8.3 format under `/MANIFEST/`).

**Exact construction** ([`deploymentPipeline.ts`](../../src/ble/workflows/deploymentPipeline.ts)):

```typescript
`${firmwareModelId}V${versionNumber}.${ext}`.toUpperCase()
```

- **Not zero-padded** — id 1, version 1 gives `1V1.TFL`, not `0001V1.TFL`. The firmware parses with `%4dV%d`, where `4` is a *maximum* field width, so short names are fine.
- **Uppercased**, extension included. A lowercase extension (`1V1.tfl`) fails the app's own 8.3 validator *before* any transfer, so the model silently never reaches the SD card (bench-confirmed 21 Jul 2026). FAT is case-insensitive, so `loadmodel` finds either.
- Extensions are derived from the storage paths (`modelPath` → default `tflite`, `labelsPath` → default `txt`), not hard-coded.

### Storage Path Convention

```
ai-models/{org_id}/{firmware_model_id}/{version_number}/model.tfl
```

Each version is a unique, immutable path.

---

## WatermelonDB Schema

The firmware's two ids live on two models: `firmware_model_id`, op14, on the family
([AiModelFamily.ts](../../src/database/models/AiModelFamily.ts)), and `version_number`, op15, on
the version ([AiModel.ts](../../src/database/models/AiModel.ts)), which links to its family by
`model_family_id`. The other fields are in the files.

### Sync Filtering

Only models with `status IN ('validated', 'deployed')` are synced. Draft, uploading, or failed models never appear in the model picker.

---

## BLE Transfer Safety Protocol

When transferring a model to a device, the app follows this exact sequence:

```
1. Transfer file       → runFileTransferPipeline (CRC verified at packet level)
2. List /MANIFEST/     → AI dir (confirm filename exists on SD card)
3. Verify presence     → check targetFilename appears in dir listing
4. Load model          → loadmodel <id> <version>
5. Read back OP 14     → getop 14
6. Read back OP 15     → getop 15
7. Confirm match       → compare readback to expected values
```

Steps 2–3 are critical — before issuing `loadmodel`, the app confirms the file actually exists on the SD card to prevent silent corruption from interrupted transfers.

### Reusing a file already on the card: the contents are checked, not the name

`syncAiModel` skips transferring a file the card already holds, which turns minutes of BLE
transfer into nothing at all. Until 5 September 2026 that decision was made on the filename
alone, and by substring match on the `dir` listing at that, so a file with the right name and
the wrong bytes was used as if it were correct.

That was not hypothetical. A card still holding the one-line `unknown` labels file from before
[ww-website#139](https://github.com/wildlifeai/ww-website/pull/139) kept those labels through
every later deployment: the sync sent only what was missing, `loadmodel` picked up the stale
file, and the device named one class as an empty string on every capture. The documented
workaround was to delete the file or reformat the card by hand.

The app now compares contents. The device computes CRC16-CCITT over a file with `AI crc
<filename>`, which replies `CRC 0x1234 (487424 bytes)`; the app computes the same over the
bytes it would have sent, with `crc16ccitt` from the file-transfer protocol. A file whose
checksum or size differs is treated as missing and replaced.

Two deliberate limits. Verifying needs the real bytes, so it downloads them, where the old
code downloaded only when something was missing; if that download fails, or the device is too
old to have `crc`, the check is skipped and the old name-only behaviour applies. A deployment
in the field is not blocked by a check that could not run. And the earlier exit above, where
`OP 14` and `OP 15` already match the target and the function returns "AI model up to date",
does not reach this: a matching pair means the model and its labels are already in flash, so
the card copy no longer decides anything.

### Defensive Guards

```typescript
const modelId = selectedModel.firmwareModelId;
const versionId = selectedModel.versionNumber;

// Guard: reject invalid IDs
if (!modelId || modelId <= 0 || !versionId || versionId <= 0) {
    throw new Error(
        `Invalid firmware IDs: modelId=${modelId}, versionId=${versionId}. `
        + `Sync may be stale — pull latest data.`
    );
}

const targetFilename = `${modelId}V${versionId}.TFL`;
```

---

## File Format Handling

The backend normalises all model formats before storage:

| Input Format | Backend Action |
|---|---|
| `.tflite` (raw TFLite) | Rename to `{id}V{ver}.TFL`, store directly |
| `.zip` (Edge Impulse) | Extract `trained.tflite`, run Vela conversion, rename |
| `.cc` (C hex array) | Parse hex array → raw bytes → store as `.TFL` |

The mobile app expects a ready-to-deploy `.TFL` binary from storage and converts nothing.

It does not take that on trust. A TFLite model is a FlatBuffer whose bytes 4 to 7 read `TFL3`,
and Vela's output keeps them. `syncAiModel` checks the phone's copy with `isTfliteModel`
([`src/utils/tfliteModel.ts`](../../src/utils/tfliteModel.ts)) before sending any of it, and
stops the deployment when it fails, naming the model and saying what the file is instead. On
the bench on 8 October 2026 the dev backend's model `d0000000-0000-4000-8000-0000000000a1` was a
ZIP archive: the app sent it as `7V1.TFL`, the Himax copied it to flash, could not parse it and
halted (Seeed #241), and the deployment started on a camera that recorded nothing (#428). The
phone's cache cannot catch this, since it checks its copy against the row and the row describes
the file in storage: a new download brings the same file, and the fix is the file in storage.
For the same reason a `loadmodel` the camera never answers stops the deployment and asks for a
power cycle, rather than warning and starting it anyway.

---

## Labels

Every model carries a label set — the class names it predicts (e.g. `not rat`, `rat`).
The app deploys these **alongside** the `.TFL` binary; both are needed for the device to
turn output class indices into named predictions.

### Where labels live

Labels are tracked on the `ai_models` row (created/owned by the website + backend):

| Field | What it is | Synced to mobile? |
|---|---|---|
| `detection_capabilities` | the **ordered class list** (canonical record) | ✅ (`detection_capabilities`, optional) |
| `labels_path` | storage path to the deployable **`.TXT`** labels file (one label per line, in class order) | ✅ (`labels_path`) |
| `label_map` | website-side mapping of each class → a species/taxon or "background" | ❌ (website-only; used to reflect predictions on the website, not needed on-device) |

### What the app does with them

`AiModelService.ensureFilesDownloaded` ([`src/services/AiModelService.ts`](../../src/services/AiModelService.ts))
downloads **both** files from storage when preparing a model:

```typescript
// model binary
const modelUri  = await this.downloadFileIfMissing(model.modelPath, …)
// labels file (model.labelsPath → labels_<cacheKey>.txt)
const labelsUri = model.labelsPath
    ? await this.downloadFileIfMissing(model.labelsPath, …)  // no size check for labels
    : null
```

The labels file is then transferred to the SD card `/MANIFEST/` next to the `.TFL`
(same BLE file-transfer pipeline), so the firmware can write named NN scores into each
photo's EXIF.

Both files land under `documentDirectory/aimodels/`, under names fixed per row
(`model_<server id>.<ext>`), so a new file at the same `model_path` lands under the old one's
name. Each is written to a `.part` name and moved into place once complete, so a file under its
final name is always whole: the labels have no size to check them against. A copy already there
is used without touching the network, which is how a deployment finds its model offline, when
the row says it is the right file (#531):

| The `ai_models` row has | The binary on the phone is used when |
|---|---|
| `file_hash` (SHA-256, hex) | its SHA-256 matches, and its size is within 100 bytes of `file_size_bytes` when there is one |
| `file_size_bytes` only | its size is within 100 bytes |
| neither | this app session downloaded it, or no download is possible |

A binary that fails its check is deleted and downloaded again, and a download that fails it is
not kept, so offline such a model is treated as missing. With neither, "no download is possible"
means NetInfo reports no connection or one that reaches nothing (`isKnownWithoutInternet`), or
the download fails: a copy from an earlier session, or one Android Auto Backup put back on a
reinstall, may be a file storage has since replaced, as the ZIP Rat Detection held before
1 October 2026 was on cloud dev. The labels are used whenever a whole copy is there.
`AiModelService.isDownloaded` makes the same check without the network, so the pre-download
replaces such a copy while it has a connection.

`OfflinePrefetchService` fills this cache after each sync with the model of every project kept
in Settings, Offline, and removes the files of a model no kept project uses (#345). A project
nobody has set is kept once this phone has seen it with an active deployment, and after that
deployment ends. `syncAiModel` holds the cache while it runs, and stops a deployment whose
model is on neither the camera nor the card when the files are not in it and cannot be
downloaded (#333). See
[Files for the field](../onboarding/03-DATA-AND-SYNC.md#files-for-the-field).

> [!IMPORTANT]
> On the SD card the labels file shares the model's **basename**, differing only in
> extension — `42V2.TFL` pairs with `42V2.TXT`. It is *not* called `labels.txt`; the
> firmware derives the name from the model's. (`labels_<cacheKey>.txt` is only the
> phone-side download cache name.)

The label **order must match** the model's output tensor — the website writes the labels
file in the model's class order to guarantee this.

> The full label lifecycle (origin → website mapping → device → EXIF) is in
> `documentation/resources/embedded-model-lifecycle.md` in the
> [ww-website](https://github.com/wildlifeai/ww-website) repo.

---

## Key Source Files

| File | Purpose |
|------|---------|
| `src/database/models/AiModel.ts`, `src/database/models/AiModelFamily.ts` | The version (op15) and the family (op14) |
| `src/services/AiModelService.ts` | AI model metadata, label + binary download, registration |
| `src/services/OfflinePrefetchService.ts` | Downloads the model of each project kept offline after a sync, so a deployment needs no signal (#333, #345) |
| `src/ble/workflows/deploymentPipeline.ts` | `syncAiModel` owns model state during a deployment. The Engineer Console's Model Validation test (`ModelValidationTestScreen.tsx`) also transfers a model, on the bench |
| `src/ble/protocol/fileTransfer/` | File transfer pipeline |
| `src/ble/protocol/commandRegistry.ts` | `loadmodel`, `erasemodel`, `getop` commands |

---

*Last Updated: October 10, 2026*
