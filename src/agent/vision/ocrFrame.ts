import type { Bounds, CapturedFrame, DetectedText, ObserverErrorKind } from './visionTypes';
import { ObserverError } from './visionTypes';

export type OcrFailure = Extract<ObserverErrorKind, 'provider_unavailable' | 'analysis_failed'> | 'no_text';

export class LocalOcrError extends ObserverError {
  constructor(public readonly ocrFailure: OcrFailure, public readonly ocrAttempted: boolean) {
    super(ocrFailure === 'provider_unavailable' ? 'provider_unavailable' : 'analysis_failed',
      `Local OCR ${ocrFailure === 'no_text' ? 'found no readable text' : 'was unavailable or failed'}.`);
  }
}

export interface LocalOcrResult {
  lines: DetectedText[];
  provider: string;
  summary?: string;
  redactedLines?: number;
  totalLines?: number;
  categories?: string[];
  ocrMs?: number;
}

export interface LocalOcrContext {
  activeWindowTitle?: string;
}

export type LocalOcr = (frame: CapturedFrame, context: LocalOcrContext) => Promise<LocalOcrResult>;
export type OcrFetch = (url: string, init?: {
  method?: string; headers?: Record<string, string>; body?: string;
}) => Promise<{ ok: boolean; status?: number; json(): Promise<unknown> }>;

interface OcrResponse {
  success?: boolean;
  result?: {
    status?: string; width?: number; height?: number; ocrMs?: number; totalLines?: number;
    lines?: Array<{ t: string; x: number; y: number; w: number; h: number }>;
    redactedLines?: number; categories?: string[];
  };
}

/** Map the existing local OCR response into normalized screen coordinates. */
export function mapOcrFrame(body: OcrResponse, cleanText: (text: string) => string): LocalOcrResult {
  const result = body.result;
  if (!body.success || result?.status !== 'ok' || !Array.isArray(result.lines) ||
      !Number.isFinite(result.width) || !Number.isFinite(result.height) ||
      !result.width || !result.height || result.width < 0 || result.height < 0) {
    throw new LocalOcrError('analysis_failed', true);
  }
  const width = result.width;
  const height = result.height;
  const lines: DetectedText[] = [];
  for (const line of result.lines.slice(0, 40)) {
    if (typeof line.t !== 'string' || ![line.x, line.y, line.w, line.h].every(Number.isFinite)) continue;
    const text = cleanText(line.t);
    if (!text) continue;
    const bounds: Bounds = {
      x: line.x / width, y: line.y / height,
      width: line.w / width, height: line.h / height,
    };
    lines.push({ text, kind: 'content', bounds, confidence: 0.8 });
  }
  return {
    lines, provider: 'local_ocr', redactedLines: result.redactedLines ?? 0,
    totalLines: result.totalLines ?? lines.length, categories: result.categories, ocrMs: result.ocrMs,
  };
}

/** The existing on-device OCR endpoint is the only transport used here. */
export async function readLocalOcr(
  frame: Pick<CapturedFrame, 'dataUrl'>,
  context: LocalOcrContext = {},
  fetchFn: OcrFetch = (url, init) => fetch(url, init as RequestInit),
  cleanText: (text: string) => string = text => text,
): Promise<LocalOcrResult> {
  if (!frame.dataUrl) throw new LocalOcrError('provider_unavailable', false);
  try {
    const response = await fetchFn('/api/screen/understand', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: frame.dataUrl, activeWindowTitle: context.activeWindowTitle }),
    });
    if (!response.ok) throw new LocalOcrError('provider_unavailable', true);
    return mapOcrFrame(await response.json() as OcrResponse, cleanText);
  } catch (error) {
    if (error instanceof LocalOcrError) throw error;
    throw new LocalOcrError('analysis_failed', true);
  }
}
