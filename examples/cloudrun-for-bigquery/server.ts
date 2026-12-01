import { readFileSync } from 'node:fs';
import { bigqueryProvider } from '@mapconductor/cloud-provider-bigquery';
import { createHandler, lastForwardedFor, parsePolicy, serveNode } from '@mapconductor/cloud-server-core';

const policy = parsePolicy(readFileSync(process.env.MC_POLICY ?? new URL('./policy.yaml', import.meta.url), 'utf8'), process.env);

if (!process.env.MC_CURSOR_SECRET) {
  console.warn('MC_CURSOR_SECRET is not set: paging cursors only work on the instance that issued them.');
}

const handler = createHandler({
  policy,
  providers: { bigquery: bigqueryProvider() },
  ...(process.env.MC_CURSOR_SECRET && { cursorSecret: process.env.MC_CURSOR_SECRET }),
  clientAddress: lastForwardedFor,
});

const port = Number(process.env.PORT ?? 8080);
serveNode(handler, { port });
console.log(JSON.stringify({ level: 'info', message: `listening on ${port}`, sources: Object.keys(policy.sources) }));
