# Stage 1 local screen OCR

## Changes

| File | Behaviour |
|---|---|
| `src/agent/vision/ocrFrame.ts` | Shared local endpoint transport, response mapping and typed OCR errors. |
| `src/agent/vision/screenObserver.ts` | Optional OCR dependency; merges text into local analysis and reports `local_ocr`. Auto stays local. |
| `src/agent/vision/screenTools.ts` | Returns explicit OCR failure details and rejects unreadable text. |
| `src/agent/vision/browserCapture.ts` | Adds 960 px reading capture and JPEG up to 1600 px. The watcher keeps its 240 px probe. |
| `src/agent/vision/screenUnderstanding.ts` | Uses the shared local OCR mapping without a duplicate OCR call. |
| `src/agent/bridge.ts` | Injects the existing local OCR transport into the tool observer. |
| `src/App.tsx` | Uses the observer's OCR result and labels a fallback as a picture summary. |
| `scripts/test-screen-routing.ts` | Covers two OCR lines, provider identity and typed failure. |
| `scripts/test-screen-ocr-path.ts` | Covers the local request, failure, cloud-call count and synthetic canvas dimensions. |
| `KRISHA_STAGE1_OCR_IMPLEMENTATION_REPORT.md` | This report. |

## Evidence

The focused tests use synthetic frames, providers and responses. They do not run Windows OCR.

| Command | Exit | Result |
|---|---:|---|
| `npx --no-install tsx scripts/test-screen-routing.ts` | 0 | Passed |
| `npx --no-install tsx scripts/test-screen-ocr-path.ts` | 0 | Passed |
| `npm run test:repairs` | 0 | 12 suites passed |
| `npm run lint` | 0 | Passed |
| `npm run build` | 0 | Passed with bundle-size and CommonJS warnings |

The combined `test-vision-live.ts` suite includes security-specific checks, so it and `test-spf.ts` were not run. No live screen capture or Windows OCR acceptance was performed.

## Limitations and preservation

The actual Windows OCR worker and real readable text still require a supervised check. Region-specific OCR is unavailable when the cropped frame has no encoded image. The existing capture source and permission flow remain in use.

The pre-existing working-tree changes and untracked files were preserved. No Git staging, commits, resets, pulls or pushes were performed.

PR-C1 remains open. Stage 2 and later stages were not started.
