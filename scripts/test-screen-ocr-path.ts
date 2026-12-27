/** Synthetic capture and transport only. No desktop or remote service is used. */
import assert from 'node:assert/strict';
import { ScreenObserver } from '../src/agent/vision/screenObserver';
import { createScreenTools } from '../src/agent/vision/screenTools';
import { readLocalOcr } from '../src/agent/vision/ocrFrame';
import type { CaptureSource, VisionProvider } from '../src/agent/vision/visionTypes';
import { BrowserCaptureSource, READ_ANALYSIS_WIDTH } from '../src/agent/vision/browserCapture';

let readingCaptures = 0;
let analysisCaptures = 0;
const frame = () => ({
  width: 2, height: 2, data: new Uint8ClampedArray(16),
  dataUrl: 'data:image/jpeg;base64,fixture', capturedAt: Date.now(),
});
const capture: CaptureSource & { captureForReading(): Promise<ReturnType<typeof frame>> } = {
  capture: async () => { throw new Error('unexpected capture path'); },
  captureForReading: async () => { readingCaptures++; return frame(); },
  captureAnalysis: async () => { analysisCaptures++; return { ...frame(), dataUrl: undefined }; },
  getActiveWindowInfo: () => ({ available: false, source: 'unavailable' }),
  stop: () => {},
};
let cloudCalls = 0;
const local: VisionProvider = {
  name: 'local_pixel_heuristics', available: () => true,
  analyze: async () => ({ provider: 'local_pixel_heuristics', summary: 'Picture', texts: [],
    elements: [], dialogs: [], errors: [], warnings: [], confidence: 0 }),
};
const cloud: VisionProvider = {
  name: 'cloud', available: () => true,
  analyze: async () => { cloudCalls++; throw new Error('unexpected cloud analysis'); },
};
const urls: string[] = [];
let fail = false;
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request) => {
  urls.push(String(url));
  return {
    ok: !fail,
    json: async () => ({ success: true, result: {
      status: 'ok', width: 100, height: 50,
      lines: [{ t: 'Synthetic line', x: 10, y: 5, w: 40, h: 10 }],
    } }),
  };
}) as typeof fetch;
try {
  const observer = new ScreenObserver({
    captureSource: capture, providers: [local, cloud], offlineVision: true,
    ocr: (image, context) => readLocalOcr(image, context),
  });
  const tool = createScreenTools(observer).find(item => item.name === 'screen.observe')!;
  const result = await tool.execute({ analyze: 'cloud', maxAgeMs: 0 }, {} as never);
  assert.equal(result.success, true);
  const output = result.output as { provider: string; texts: { text: string; bounds: unknown }[] };
  assert.equal(output.provider, 'local_ocr');
  assert.equal(output.texts[0].text, 'Synthetic line');
  assert.deepEqual(output.texts[0].bounds, { x: 0.1, y: 0.1, width: 0.4, height: 0.2 });
  assert.deepEqual(urls, ['/api/screen/understand']);
  assert.equal(cloudCalls, 0);
  assert.equal(readingCaptures, 1);

  fail = true;
  const failed = await tool.execute({ maxAgeMs: 0 }, {} as never);
  assert.equal(failed.success, false);
  assert.deepEqual(failed.output, { ocrAttempted: true, ocrFailure: 'provider_unavailable' });
  assert.deepEqual(urls, ['/api/screen/understand', '/api/screen/understand']);
  assert.equal(cloudCalls, 0);
  await observer.detectChanges();
  assert.equal(analysisCaptures, 1);
  assert.equal(readingCaptures, 2);
} finally {
  globalThis.fetch = originalFetch;
}
console.log('Local OCR transport, failure and lightweight watcher paths passed.');

// Exercise the browser frame sizing code with synthetic canvas/video objects.
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
const encodedSizes: number[][] = [];
const track = { readyState: 'live', getSettings: () => ({ width: 1920, height: 1080 }), addEventListener: () => {}, stop: () => {} };
const stream = { getVideoTracks: () => [track], getTracks: () => [track] };
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
  mediaDevices: { getDisplayMedia: async () => stream },
} });
Object.defineProperty(globalThis, 'document', { configurable: true, value: {
  createElement: (tag: string) => {
    if (tag === 'video') return { readyState: 2, play: async () => {}, srcObject: null };
    const canvas = {
      width: 0, height: 0,
      getContext: () => ({
        drawImage: () => {},
        getImageData: () => ({ data: new Uint8ClampedArray(canvas.width * canvas.height * 4) }),
      }),
      toDataURL: () => { encodedSizes.push([canvas.width, canvas.height]); return 'data:image/jpeg;base64,fixture'; },
    };
    return canvas;
  },
} });
try {
  const browser = new BrowserCaptureSource();
  const reading = await browser.captureForReading();
  assert.equal(reading.width, READ_ANALYSIS_WIDTH);
  assert.equal(reading.height, 540);
  assert.deepEqual(encodedSizes, [[1600, 900]]);
  const probe = await browser.captureAnalysis();
  assert.equal(probe.width, 240);
  assert.equal(probe.dataUrl, undefined);
  assert.equal(encodedSizes.length, 1);
  browser.stop();
} finally {
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  else Reflect.deleteProperty(globalThis, 'navigator');
  if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
  else Reflect.deleteProperty(globalThis, 'document');
}
console.log('Reading frame and 240 px watcher dimensions passed with synthetic canvas.');
