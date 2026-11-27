import { closeRawChatSpaces, importRawChats } from './raw-chat-knowledge.js';
try {
  console.log(JSON.stringify(await importRawChats(), null, 2));
} catch {
  console.error('RAW_CHAT_IMPORT_FAILED');
  process.exitCode = 1;
} finally {
  await closeRawChatSpaces();
}
