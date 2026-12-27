/** Connect explicit user memories to task context. Task history and learned
 * procedures are maintained by their own services. */
import type { AgentEvent } from '../events';
import type { AgentSystem } from '../bridge';
import type { MemoryService } from './memoryService';
import { formatMemoryEvidence } from './memoryTypes';

export interface MemoryAgentAttachment {
  detach: () => void;
}

export function attachMemoryToSystem(system: AgentSystem, memory: MemoryService): MemoryAgentAttachment {
  const off = system.bus.on('USER_MESSAGE', (event: AgentEvent) => {
    const input = String((event.payload as { input?: string } | undefined)?.input ?? '');
    const taskId = event.taskId;
    if (!input || !taskId) return;
    try {
      memory.recordUserInput(input);
      const relevant = memory.recall(input, { limit: 6 });
      if (relevant.length > 0) {
        system.core.store.update(taskId, (task) => {
          task.memoryRecords = relevant.map((record) => ({ ...record }));
          task.memoryContext = relevant.map(formatMemoryEvidence);
        });
      }
    } catch {
      // Memory must never break task execution.
    }
  });
  return { detach: off };
}
