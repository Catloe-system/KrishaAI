/**
 * whatsappWebRecipe.ts
 * ---------------------------------------------------------------------------
 * Deterministic routine for "send this exact file to this exact chat on
 * WhatsApp Web" (the goal written by the `whatsapp.send_file` tool):
 *
 *   open Chrome -> https://web.whatsapp.com -> check login -> search the chat
 *   -> open the chat -> Attach -> Document -> type the full path in the file
 *   dialog -> Enter -> Send -> verify the chat shows the file name.
 *
 * Zero model calls. Success is reported ONLY after the Send click was
 * performed without error AND the chat text really shows the recipient and the
 * file name. A QR/login screen stops with "login needed: ..." so the tool can
 * report it without wasting a vision call. Anything else that does not fit
 * (missing controls, no dialog) ends as an honest failure and falls back to
 * the general vision loop.
 * ---------------------------------------------------------------------------
 */

import type { Action, Decider, DecideContext, Decision, DriverCapabilities, Recipe, RecipePlan, Verifier, VerifyResult } from './computerUseTypes';
import { includesCI } from './computerUseTypes';

export interface WhatsAppSendGoal {
  recipient: string;
  path: string;
  fileName: string;
}

export function parseWhatsAppSendGoal(goal: string): WhatsAppSendGoal | null {
  if (typeof goal !== 'string' || goal.length > 1200) return null;
  if (!/whatsapp/i.test(goal)) return null;
  const r = /chat named "([^"\r\n]{1,80})"/i.exec(goal);
  const p = /no other file:\s*"([^"\r\n]{1,300})"/i.exec(goal);
  if (!r || !p) return null;
  const recipient = r[1].trim();
  const path = p[1].trim();
  if (!recipient || !path || !/[\\/]/.test(path)) return null;
  const fileName = path.split(/[\\/]/).filter(Boolean).pop() ?? '';
  if (!fileName) return null;
  return { recipient, path, fileName };
}

const LOGIN_RE = /(scan(?:ning)?\s+(?:the\s+)?qr|qr\s+code|log\s+in\s+to\s+whatsapp|link\s+(?:a\s+)?device|use\s+whatsapp\s+on\s+your\s+phone)/i;
const SEARCH_NAMES = ['Search', 'Search input textbox', 'Search or start a new chat'];

function failedNote(ctx: DecideContext): boolean {
  return ctx.notes.some((n) => /no visible control|failed:/i.test(n));
}

function createWhatsAppVerifier(goal: WhatsAppSendGoal, isSent: () => boolean): Verifier {
  return {
    name: 'whatsapp-sent-file',
    async check(obs): Promise<VerifyResult> {
      if (!isSent()) return { ok: false, detail: 'the file has not been sent yet' };
      const title = obs.activeWindow?.title ?? '';
      if (!/chrome/i.test(title)) {
        return { ok: false, detail: `Chrome is not in front (the active window is "${title || 'unknown'}")` };
      }
      const text = obs.visibleText ?? '';
      if (!includesCI(text, goal.recipient)) {
        return { ok: false, detail: `the chat "${goal.recipient}" is not visible`, expected: goal.recipient };
      }
      if (!includesCI(text, goal.fileName)) {
        return { ok: false, detail: `the file "${goal.fileName}" is not visible in the chat`, expected: goal.fileName };
      }
      return {
        ok: true,
        detail: `the chat "${goal.recipient}" shows the sent file "${goal.fileName}"`,
        expected: `${goal.recipient}: ${goal.fileName}`,
        actual: goal.fileName,
      };
    },
  };
}

type Phase =
  | 'open'
  | 'url'
  | 'enter'
  | 'load'
  | 'search-click'
  | 'search-type'
  | 'search-wait'
  | 'chat-click'
  | 'chat-wait'
  | 'attach-click'
  | 'attach-wait'
  | 'doc-click'
  | 'dialog-wait'
  | 'dialog-type'
  | 'dialog-enter'
  | 'preview-wait'
  | 'send-click'
  | 'final-wait';

function createWhatsAppDecider(goal: WhatsAppSendGoal): { decider: Decider; isSent: () => boolean } {
  let sent = false;
  let launched = false;
  let polls = 0;
  let searchTries = 0;
  let previewWaits = 0;
  let finalPolls = 0;
  let phase: Phase = 'open';
  const act = (action: Action, reason: string, extra: Partial<Extract<Decision, { kind: 'act' }>> = {}): Decision => ({
    kind: 'act',
    action,
    reason,
    ...extra,
  });
  const blocked = (reason: string): Decision => ({ kind: 'blocked', reason });
  const loginBlocked = (): Decision =>
    blocked(`login needed: WhatsApp Web in Chrome is not logged in. Log in to WhatsApp Web in Chrome, then ask again.`);

  const decider: Decider = {
    usesModel: false,
    async decide(ctx: DecideContext): Promise<Decision> {
      const title = ctx.obs.activeWindow?.title ?? '';
      const text = ctx.obs.visibleText ?? '';
      const isChrome = /chrome/i.test(title);
      const isDialog = !isChrome && /\b(open|save|save as)\b/i.test(title);

      for (;;) {
        switch (phase) {
          case 'open': {
            if (!isChrome) {
              if (!launched) {
                launched = true;
                return act({ type: 'launch', app: 'chrome' }, 'open Chrome', { expect: { windowTitleIncludes: 'Chrome' } });
              }
              if (polls < 20) {
                polls++;
                return act({ type: 'wait', ms: 300 }, 'wait for Chrome to open');
              }
              return blocked(`Chrome did not open (the active window is "${title || 'unknown'}")`);
            }
            phase = 'url';
            return act({ type: 'key', keys: 'ctrl+l' }, 'focus the Chrome address bar', { intoWindow: 'Chrome' });
          }
          case 'url': {
            if (!isChrome) return blocked(`Chrome is not in front (the active window is "${title || 'unknown'}")`);
            phase = 'enter';
            return act({ type: 'type', text: 'https://web.whatsapp.com' }, 'open WhatsApp Web', { intoWindow: 'Chrome' });
          }
          case 'enter': {
            if (!isChrome) return blocked(`Chrome is not in front (the active window is "${title || 'unknown'}")`);
            phase = 'load';
            polls = 0;
            return act({ type: 'key', keys: 'enter' }, 'load WhatsApp Web', { intoWindow: 'Chrome' });
          }
          case 'load': {
            if (!isChrome) return blocked(`Chrome is not in front (the active window is "${title || 'unknown'}")`);
            if (LOGIN_RE.test(text)) return loginBlocked();
            if (!/whatsapp|search|chats/i.test(text)) {
              if (polls < 30) {
                polls++;
                return act({ type: 'wait', ms: 300 }, 'wait for WhatsApp Web to load');
              }
              return blocked(`WhatsApp Web did not finish loading (the active window is "${title || 'unknown'}")`);
            }
            phase = 'search-click';
            searchTries = 0;
            continue;
          }
          case 'search-click': {
            if (!isChrome) return blocked(`Chrome is not in front (the active window is "${title || 'unknown'}")`);
            if (failedNote(ctx)) {
              searchTries++;
              if (searchTries >= SEARCH_NAMES.length) {
                return blocked(`I could not find the chat search box in WhatsApp Web`);
              }
            }
            const name = SEARCH_NAMES[Math.min(searchTries, SEARCH_NAMES.length - 1)];
            phase = 'search-type';
            return act({ type: 'click_text', text: name }, 'click the chat search box');
          }
          case 'search-type': {
            if (failedNote(ctx)) {
              phase = 'search-click';
              continue;
            }
            if (!isChrome) return blocked(`Chrome is not in front (the active window is "${title || 'unknown'}")`);
            if (LOGIN_RE.test(text)) return loginBlocked();
            phase = 'search-wait';
            return act({ type: 'type', text: goal.recipient }, `search for the chat "${goal.recipient}"`, { intoWindow: 'Chrome' });
          }
          case 'search-wait': {
            if (!isChrome) return blocked(`Chrome is not in front (the active window is "${title || 'unknown'}")`);
            phase = 'chat-click';
            return act({ type: 'wait', ms: 600 }, 'wait for the chat results');
          }
          case 'chat-click': {
            if (!isChrome) return blocked(`Chrome is not in front (the active window is "${title || 'unknown'}")`);
            if (failedNote(ctx)) return blocked(`I could not find the chat "${goal.recipient}" in WhatsApp Web`);
            phase = 'chat-wait';
            return act({ type: 'click_text', text: goal.recipient }, `open the chat "${goal.recipient}"`);
          }
          case 'chat-wait': {
            if (!isChrome) return blocked(`Chrome is not in front (the active window is "${title || 'unknown'}")`);
            if (failedNote(ctx)) return blocked(`I could not open the chat "${goal.recipient}" in WhatsApp Web`);
            phase = 'attach-click';
            return act({ type: 'wait', ms: 500 }, `wait for the chat "${goal.recipient}" to open`);
          }
          case 'attach-click': {
            if (!isChrome) return blocked(`Chrome is not in front (the active window is "${title || 'unknown'}")`);
            if (failedNote(ctx)) return blocked(`I could not find the attach button in WhatsApp Web`);
            phase = 'attach-wait';
            return act({ type: 'click_text', text: 'Attach' }, 'open the attachment menu');
          }
          case 'attach-wait': {
            if (failedNote(ctx)) return blocked(`I could not open the attachment menu in WhatsApp Web`);
            phase = 'doc-click';
            return act({ type: 'wait', ms: 400 }, 'wait for the attachment menu');
          }
          case 'doc-click': {
            if (failedNote(ctx)) return blocked(`I could not find Document in the attachment menu`);
            phase = 'dialog-wait';
            polls = 0;
            previewWaits = 0;
            return act({ type: 'click_text', text: 'Document' }, 'choose Document to attach the file');
          }
          case 'dialog-wait': {
            if (isDialog) {
              phase = 'dialog-type';
              continue;
            }
            if (polls < 20) {
              polls++;
              return act({ type: 'wait', ms: 300 }, 'wait for the file dialog');
            }
            return blocked(`the file open dialog did not appear after choosing Document`);
          }
          case 'dialog-type': {
            if (!isDialog) return blocked(`the file dialog closed before the file path was typed`);
            phase = 'dialog-enter';
            return act({ type: 'type', text: goal.path }, `type the full file path "${goal.path}"`, { intoWindow: 'Open' });
          }
          case 'dialog-enter': {
            phase = 'preview-wait';
            previewWaits = 0;
            return act({ type: 'key', keys: 'enter' }, 'confirm the file in the dialog');
          }
          case 'preview-wait': {
            if (isDialog) {
              if (polls < 10) {
                polls++;
                return act({ type: 'wait', ms: 200 }, 'wait for the dialog to close');
              }
              return blocked('the file dialog stayed open after pressing Enter, so the file was not attached');
            }
            if (previewWaits < 3) {
              previewWaits++;
              return act({ type: 'wait', ms: 500 }, 'wait for the file preview');
            }
            phase = 'send-click';
            continue;
          }
          case 'send-click': {
            if (failedNote(ctx)) return blocked(`I could not find the Send button for the file preview`);
            phase = 'final-wait';
            finalPolls = 0;
            return act({ type: 'click_text', text: 'Send' }, `send "${goal.fileName}" to "${goal.recipient}"`);
          }
          case 'final-wait': {
            if (!sent) {
              if (failedNote(ctx)) return blocked(`the Send button could not be clicked in WhatsApp Web`);
              sent = true;
            }
            if (!isChrome) return blocked(`Chrome is not in front (the active window is "${title || 'unknown'}")`);
            if (finalPolls < 15) {
              finalPolls++;
              return act({ type: 'wait', ms: 300 }, `wait for WhatsApp Web to show the sent file "${goal.fileName}"`);
            }
            return blocked(`the file "${goal.fileName}" was not confirmed as sent in the chat "${goal.recipient}"`);
          }
        }
      }
    },
  };
  return { decider, isSent: () => sent };
}

export const whatsappWebRecipe: Recipe = {
  id: 'whatsapp-web-file',
  match(goal: string, caps: DriverCapabilities): RecipePlan | null {
    if (!caps.activeWindow || !caps.visibleText || !caps.clickText) return null;
    const parsed = parseWhatsAppSendGoal(goal);
    if (!parsed) return null;
    const { decider, isSent } = createWhatsAppDecider(parsed);
    return {
      recipeId: 'whatsapp-web-file',
      description: `WhatsApp Web: send "${parsed.fileName}" to "${parsed.recipient}"`,
      decider,
      verifiers: [createWhatsAppVerifier(parsed, isSent)],
      allowedWindows: [],
      limits: { maxNoEffect: 8, maxSteps: 80, maxActions: 80, maxMs: 5 * 60_000 },
      describeSuccess: (results) => `I sent "${parsed.fileName}" to the WhatsApp chat "${parsed.recipient}" and verified it on screen: ${results[0].detail}.`,
    };
  },
};
