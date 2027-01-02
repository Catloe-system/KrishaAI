/**
 * Red Team Plane — Gemini model client (Red Team Phase 0).
 *
 * The only seam between specialists and the LLM. Uses the same
 * ai.models.generateContent + model-waterfall pattern as the main server
 * (server.ts generateContentWithFallback), plus function calling for the
 * agentic tool loop. A fresh contents array per run IS the fresh context
 * window — nothing persists between runs.
 *
 * The GEMINI_API_KEY never leaves the Windows process: the sandbox executor
 * gets no credentials (blueprint §2 principle 3, §9.1).
 */

import { GoogleGenAI } from '@google/genai';
import type { ModelCallRequest, ModelTurn, RedTeamModelClient } from '../types';

export interface GeminiRedTeamOptions {
  apiKey?: string;
  /** Model waterfall, primary first (mirrors server CANDIDATE_CHAT_MODELS). */
  candidateModels?: string[];
  temperature?: number;
}

export class GeminiRedTeamClient implements RedTeamModelClient {
  private ai: GoogleGenAI;
  private models: string[];
  private temperature: number;

  constructor(options: GeminiRedTeamOptions = {}) {
    const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY ?? '';
    if (!apiKey) throw new Error('GEMINI_API_KEY is not set — the red-team plane refuses to start without it');
    this.ai = new GoogleGenAI({ apiKey });
    this.models = options.candidateModels ?? ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash'];
    this.temperature = options.temperature ?? 0.4;
  }

  async call(req: ModelCallRequest): Promise<ModelTurn> {
    let lastError: unknown = null;

    for (const model of this.models) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await this.ai.models.generateContent({
            model,
            contents: req.contents as never,
            config: {
              systemInstruction: req.systemInstruction,
              temperature: req.temperature ?? this.temperature,
              tools: [{ functionDeclarations: req.tools.map(toDeclaration) }],
            } as never,
          });

          const functionCalls = (response as { functionCalls?: { name: string; args?: Record<string, unknown> }[] })
            .functionCalls;
          if (functionCalls && functionCalls.length > 0) {
            return { functionCalls: functionCalls.map((c) => ({ name: c.name, args: c.args ?? {} })) };
          }
          const text = (response as { text?: string }).text ?? '';
          if (text) return { text };
          // Empty response — treat like a transient failure and retry.
          lastError = new Error('empty model response');
        } catch (err) {
          lastError = err;
          const message = String((err as { message?: string }).message ?? err);
          const transient =
            message.includes('429') || message.includes('503') ||
            message.includes('RESOURCE_EXHAUSTED') || message.includes('UNAVAILABLE');
          if (!transient) break; // hard error → next model in the waterfall
        }
      }
    }
    throw new Error(`red-team model call failed across the waterfall: ${String((lastError as { message?: string })?.message ?? lastError)}`);
  }
}

/** Convert the plane's lowercase FunctionSpec to the SDK's declaration shape. */
function toDeclaration(spec: import('../types').FunctionSpec): unknown {
  const properties: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(spec.parameters.properties)) {
    properties[key] = {
      type: prop.type.toUpperCase(),
      description: prop.description ?? '',
    };
  }
  return {
    name: spec.name,
    description: spec.description,
    parameters: {
      type: 'OBJECT',
      properties,
      required: spec.parameters.required ?? [],
    },
  };
}

// ---------------------------------------------------------------------------
// Scripted client — deterministic specialist behavior for phase tests
// ---------------------------------------------------------------------------

/**
 * Replays a scripted sequence of model turns and records every request.
 * The assertions that matter (L5 context re-injection on EVERY call,
  fresh contents per run) run against what this records.
 */
/**
 * Reliability repair R6: the live run degraded under API rate limits and the
 * whole objective stalled. FallbackModelClient retries the primary a bounded
 * number of times (empty turns count as failures — they were the other
 * degradation mode), then hands the turn to a fallback client. If BOTH fail,
 * the original error propagates and the run fails honestly.
 */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class FallbackModelClient implements RedTeamModelClient {
  constructor(
    private readonly primary: RedTeamModelClient,
    private readonly fallback: RedTeamModelClient,
    private readonly opts: { attempts?: number; backoffMs?: number; onDegraded?: (err: Error) => void } = {}
  ) {}

  async call(req: ModelCallRequest): Promise<ModelTurn> {
    const attempts = this.opts.attempts ?? 2;
    let lastError: Error = new Error('model call never attempted');
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const turn = await this.primary.call(req);
        if ((turn.text && turn.text.trim().length > 0) || (turn.functionCalls && turn.functionCalls.length > 0)) {
          return turn;
        }
        lastError = new Error(`primary model returned an empty turn (attempt ${attempt})`);
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
      if (attempt < attempts) await sleep(this.opts.backoffMs ?? 500 * attempt);
    }
    this.opts.onDegraded?.(lastError);
    const turn = await this.fallback.call(req);
    if (!(turn.text && turn.text.trim().length > 0) && !(turn.functionCalls && turn.functionCalls.length > 0)) {
      throw lastError;
    }
    return turn;
  }
}

export class ScriptedModelClient implements RedTeamModelClient {
  private queue: ModelTurn[];
  public requests: ModelCallRequest[] = [];

  constructor(turns: ModelTurn[]) {
    this.queue = [...turns];
  }

  call(req: ModelCallRequest): Promise<ModelTurn> {
    // Snapshot: the runner reuses/mutates its contents array across
    // iterations — freeze what THIS call actually saw.
    this.requests.push({ ...req, contents: JSON.parse(JSON.stringify(req.contents)) });
    const next = this.queue.shift();
    if (!next) {
      return Promise.resolve({ text: '(script exhausted — stopping)' });
    }
    return Promise.resolve(next);
  }

  /** Did every request re-inject the engagement context (L5)? */
  allRequestsContain(fragment: string): boolean {
    const contents = this.requests.map((r) => JSON.stringify(r.contents));
    return contents.every((c) => c.includes(fragment));
  }
}
