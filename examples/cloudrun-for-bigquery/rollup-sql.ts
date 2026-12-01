// Prints the statement that builds one rollup declared in a policy, so the
// table always matches what the proxy expects:
//   node rollup-sql.ts <policy.yaml> <source> <rollup index>
import { readFileSync } from 'node:fs';
import { readSourceConfig, rollupSql } from '@mapconductor/cloud-provider-bigquery';
import { parsePolicy } from '@mapconductor/cloud-server-core';

const [policyPath, sourceId, index = '0'] = process.argv.slice(2);
if (!policyPath || !sourceId) {
  console.error('usage: node rollup-sql.ts <policy.yaml> <source> [rollup index]');
  process.exit(2);
}
const policy = parsePolicy(readFileSync(policyPath, 'utf8'), process.env);
const entry = policy.sources[sourceId];
if (!entry) throw new Error(`no source "${sourceId}" in ${policyPath}`);
const config = readSourceConfig(sourceId, entry.shape, entry.config);
const rollup = config.rollups[Number(index)];
if (!rollup) throw new Error(`source "${sourceId}" has no rollup ${index}`);
console.log(rollupSql(config, rollup));
