/** Simulated frames and providers only. No desktop capture or network calls. */
import assert from 'node:assert/strict';
import { ScreenObserver } from '../src/agent/vision/screenObserver';
import { createScreenTools } from '../src/agent/vision/screenTools';
import type { CaptureSource, VisionProvider } from '../src/agent/vision/visionTypes';

const capture: CaptureSource = {
  capture: async () => ({ width: 2, height: 2, data: new Uint8ClampedArray(16), dataUrl: 'data:image/jpeg;base64,fixture', capturedAt: Date.now() }),
  getActiveWindowInfo: () => ({ available: false, source: 'unavailable' }),
  stop: () => {},
};
const provider = (name: string): VisionProvider => ({
  name, available: () => true,
  analyze: async () => ({
    provider: name, summary: 'Fixture', texts: [], elements: [], dialogs: [],
    errors: [], warnings: [], confidence: 0,
  }),
});
const observer = new ScreenObserver({ captureSource: capture, providers: [provider('local_pixel_heuristics'), provider('fixture_cloud')], offlineVision: false });
assert.equal((await observer.getCurrentState({ analyze: 'auto', maxAgeMs: 0 })).analysis.provider, 'local_pixel_heuristics');
assert.equal((await observer.getCurrentState({ analyze: 'cloud', maxAgeMs: 0 })).analysis.provider, 'fixture_cloud');
assert.equal((await observer.getCurrentState({ analyze: 'local', maxAgeMs: 0 })).analysis.provider, 'local_pixel_heuristics');
const observe = createScreenTools(observer).find(tool => tool.name === 'screen.observe')!;
assert.equal((await observe.execute({ analyze: 'local' }, {} as never)).success, false);

const withOcr = new ScreenObserver({
  captureSource: capture, providers: [provider('local_pixel_heuristics'), provider('fixture_cloud')],
  offlineVision: true,
  ocr: async () => ({ provider: 'fixture', lines: [{ text: 'First line', confidence: 0.8 }, { text: 'Second line', confidence: 0.8 }] }),
});
const read = createScreenTools(withOcr).find(tool => tool.name === 'screen.observe')!;
const result = await read.execute({}, {} as never);
assert.equal(result.success, true);
assert.equal((result.output as { provider: string }).provider, 'local_ocr');
assert.equal((result.output as { texts: unknown[] }).texts.length, 2);

const failing = new ScreenObserver({
  captureSource: capture, providers: [provider('local_pixel_heuristics'), provider('fixture_cloud')],
  ocr: async () => { throw new Error('fixture failure'); },
});
const failure = await createScreenTools(failing).find(tool => tool.name === 'screen.observe')!.execute({}, {} as never);
assert.equal(failure.success, false);
assert.deepEqual(failure.output, { ocrAttempted: true, ocrFailure: 'analysis_failed' });
console.log('Screen routing: local and explicit cloud selection, two OCR lines and typed failure passed.');
