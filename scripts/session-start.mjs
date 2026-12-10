import fs from 'node:fs';

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function main() {
  const raw = fs.readFileSync(0, 'utf8').trim();
  if (!raw) return;
  const payload = JSON.parse(raw);
  const id = payload?.conversationId;
  if (typeof id === 'string' && UUID_RE.test(id)) {
    process.stdout.write(`${JSON.stringify({
      injectSteps: [{
        systemMessage: {
          systemMessage: `For the Codex plugin MCP tools, always pass this exact agy conversation_id: ${id}`,
        },
      }],
    })}\n`);
  }
}

try {
  main();
} catch {
  // Never fail session startup on malformed hook input.
}
