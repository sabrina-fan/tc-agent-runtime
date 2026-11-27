import { InMemoryStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';

export function createStudioMemory(agentId: string) {
  return new Memory({
    storage: new InMemoryStore({ id: `scrm-studio-${agentId}` }),
    options: {
      lastMessages: 12,
      semanticRecall: false,
      workingMemory: { enabled: false },
      observationalMemory: false,
      generateTitle: false,
    },
  });
}
