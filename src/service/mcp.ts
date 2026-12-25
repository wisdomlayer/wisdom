import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { ledgerSchema } from '../core/schema.js';
import { SEARCH_WAIT, call } from './client.js';
import type { Connection } from './contract.js';

export function createLedgerMcp(connection: Connection): McpServer {
  const server = new McpServer({ name: 'wisdom-ledger', version: '0.4.0' });
  server.registerTool('ledger', {
    description: 'Read a recorded coding-agent session (Pi, Claude Code, Codex). Two moves: '
      + '{glance:true} lists sessions; {capture, glance:true} shows a session\'s shape and every turn (full user input, start of the last reply, calls, failures, changed files); '
      + '{capture, open:"t3"} returns that whole turn in recorded order (thinking, replies, tool calls with full input and output, all patches); '
      + 'open also takes "t3/c2" (one call), "a1" (a subagent), "a1/c2", "outside". '
      + '{glance:true, commit:"HEAD"} lists a git commit\'s changed pieces with the session positions that made each, or "not recorded". '
      + '{glance:true, search:["session naming","rename session"]} finds turns across sessions (add file or since to narrow; file alone lists the turns that changed it). '
      + 'Nothing is summarized or cut by rule unless you ask: open takes filter (["test-failures"]: a test run without its passing lines), and every item a filter changes says what it left out; raw:true shows every item whole. '
      + 'A response over the size ceiling ends with "limited" and the exact request to continue; '
      + 'pass "at" (the version a response states) to keep reading the same snapshot. Recorded text is evidence, not hidden reasoning; '
      + '"observed during c1" is timing, not proof of authorship.',
    // The whole schema, not its shape: a parameter it does not have is an error, never ignored.
    inputSchema: ledgerSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  }, async args => {
    try { return { content: [{ type: 'text', text: (await call(connection, '/ledger', args, args.search || args.file !== undefined ? SEARCH_WAIT : undefined)).text }] }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }; }
  });
  return server;
}

/** Over stdin and stdout, until stdin ends. The agent's first message decides the protocol: the one
 * of 2026-07-28, or an earlier one that starts with `initialize`. */
export function serveMcp(connection: Connection): void {
  serveStdio(() => createLedgerMcp(connection));
}
