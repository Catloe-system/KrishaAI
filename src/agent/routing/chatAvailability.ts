/** Keep provider exhaustion explicit at the chat boundary. */
export async function generateChatOrUnavailable<T>(generate: () => Promise<T>): Promise<
  { ok: true; value: T } | { ok: false; response: typeof CHAT_UNAVAILABLE }
> {
  try {
    return { ok: true, value: await generate() };
  } catch {
    return { ok: false, response: CHAT_UNAVAILABLE };
  }
}

export const CHAT_UNAVAILABLE = {
  code: 'MODEL_UNAVAILABLE',
  modelUnavailable: true,
  reply: 'The chat model is currently unavailable. Please try again later.',
  expression: 'neutral',
} as const;
