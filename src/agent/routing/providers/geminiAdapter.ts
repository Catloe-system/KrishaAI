/**
 * Gemini adapter over the EXISTING GoogleGenAI client.
 *
 * Preserves the exact request shape of server.ts's original waterfall:
 * only declared options are placed in `config`, and an empty response is
 * returned as `{ text: '' }` for the executor's honest empty-response path.
 * SPF gates, identity blocks and emergency stop continue to run in the
 * server routes before this adapter is ever reached.
 */
import type { GeminiGenerateClient, NormalizedModelRequest, NormalizedModelResponse, ProviderAdapter } from './types';

export function createGeminiAdapter(
  client: GeminiGenerateClient | (() => GeminiGenerateClient)
): ProviderAdapter {
  const resolveClient = typeof client === 'function' ? client : () => client;
  return {
    id: 'gemini',
    isHealthy(): boolean {
      try {
        return Boolean(resolveClient()?.models);
      } catch {
        return false;
      }
    },
    async generate(model: string, request: NormalizedModelRequest): Promise<NormalizedModelResponse> {
      const config: Record<string, unknown> = {};
      if (request.systemInstruction) config.systemInstruction = request.systemInstruction;
      if (request.temperature !== undefined) config.temperature = request.temperature;
      if (request.topP !== undefined) config.topP = request.topP;
      if (request.responseMimeType) config.responseMimeType = request.responseMimeType;

      const response = await resolveClient().models.generateContent({
        model,
        contents: request.contents,
        config,
      });
      return { text: typeof response?.text === 'string' ? response.text : '', model, raw: response };
    },
  };
}
