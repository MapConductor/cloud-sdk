import { DEFAULT_FILTER_LIMITS, type ColumnType, type FilterLimits, type SourceShape } from '@mapconductor/cloud-protocol';
import { parse as parseYaml } from 'yaml';

export interface Policy {
  attestation: {
    appCheck?: { projectNumber: string; appIds: string[] };
    allowUnattested: boolean;
  };
  cors: { origins: string[] };
  limits: {
    requestsPerMinute: number;
    maxBodyBytes: number;
    filter: FilterLimits;
  };
  sources: Record<string, SourcePolicy>;
}

export interface SourcePolicy {
  provider: string;
  shape: SourceShape;
  /** Every key of the entry, for the provider to read its own. */
  config: Record<string, unknown>;
}

export class PolicyError extends Error {
  constructor(message: string) {
    super(`policy: ${message}`);
    this.name = 'PolicyError';
  }
}

const COLUMN_TYPES = new Set<string>(['string', 'number', 'boolean']);

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function obj(v: unknown, path: string): Obj {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) throw new PolicyError(`${path} must be a mapping`);
  return v;
}

function positiveInt(v: unknown, path: string, fallback?: number): number {
  if (v === undefined && fallback !== undefined) return fallback;
  if (!Number.isInteger(v) || (v as number) < 1) throw new PolicyError(`${path} must be a positive integer`);
  return v as number;
}

function strings(v: unknown, path: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some(s => typeof s !== 'string' || s === '')) {
    throw new PolicyError(`${path} must be a list of strings`);
  }
  return v as string[];
}

/**
 * Parses a YAML policy. `${NAME}` is replaced with `env.NAME` before parsing,
 * so one file can serve several deployments; a missing variable is an error.
 * Comment lines are left alone, so they can mention `${NAME}` themselves.
 */
export function parsePolicy(text: string, env: Record<string, string | undefined> = {}): Policy {
  const expanded = text
    .split('\n')
    .map(line => line.trimStart().startsWith('#')
      ? line
      : line.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
        const value = env[name];
        if (value === undefined || value === '') throw new PolicyError(`environment variable ${name} is not set`);
        return value;
      }))
    .join('\n');
  return readPolicy(parseYaml(expanded));
}

export function readPolicy(raw: unknown): Policy {
  const root = obj(raw, 'the policy');

  const att = obj(root.attestation, 'attestation');
  let appCheck: Policy['attestation']['appCheck'];
  if (att.appCheck !== undefined) {
    const ac = obj(att.appCheck, 'attestation.appCheck');
    const projectNumber = String(ac.projectNumber ?? '');
    if (!/^\d+$/.test(projectNumber)) throw new PolicyError('attestation.appCheck.projectNumber must be the numeric project number');
    const appIds = strings(ac.appIds, 'attestation.appCheck.appIds');
    if (appIds.length === 0) throw new PolicyError('attestation.appCheck.appIds must list at least one app');
    appCheck = { projectNumber, appIds };
  }
  const allowUnattested = att.allowUnattested === true;
  if (!appCheck && !allowUnattested) {
    throw new PolicyError('configure attestation.appCheck, or set attestation.allowUnattested: true for local development');
  }

  const cors = obj(root.cors, 'cors');
  const origins = strings(cors.origins, 'cors.origins');

  const limits = obj(root.limits, 'limits');
  const filter = obj(limits.filter, 'limits.filter');

  const sources: Record<string, SourcePolicy> = {};
  for (const [id, entry] of Object.entries(obj(root.sources, 'sources'))) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new PolicyError(`source id "${id}" may only use letters, digits, _ and -`);
    const path = `sources.${id}`;
    const config = obj(entry, path);
    if (typeof config.provider !== 'string') throw new PolicyError(`${path}.provider is required`);
    const columns: Record<string, ColumnType> = Object.create(null);
    for (const [name, type] of Object.entries(obj(config.columns, `${path}.columns`))) {
      if (typeof type !== 'string' || !COLUMN_TYPES.has(type)) {
        throw new PolicyError(`${path}.columns.${name} must be string, number or boolean`);
      }
      columns[name] = type as ColumnType;
    }
    const maxLimit = positiveInt(config.maxLimit, `${path}.maxLimit`, 1000);
    const defaultLimit = positiveInt(config.defaultLimit, `${path}.defaultLimit`, Math.min(100, maxLimit));
    sources[id] = { provider: config.provider, shape: { columns, maxLimit, defaultLimit: Math.min(defaultLimit, maxLimit) }, config };
  }

  return {
    attestation: { ...(appCheck && { appCheck }), allowUnattested },
    cors: { origins },
    limits: {
      requestsPerMinute: positiveInt(limits.requestsPerMinute, 'limits.requestsPerMinute', 60),
      maxBodyBytes: positiveInt(limits.maxBodyBytes, 'limits.maxBodyBytes', 64 * 1024),
      filter: {
        maxDepth: positiveInt(filter.maxDepth, 'limits.filter.maxDepth', DEFAULT_FILTER_LIMITS.maxDepth),
        maxNodes: positiveInt(filter.maxNodes, 'limits.filter.maxNodes', DEFAULT_FILTER_LIMITS.maxNodes),
        maxInValues: positiveInt(filter.maxInValues, 'limits.filter.maxInValues', DEFAULT_FILTER_LIMITS.maxInValues),
      },
    },
    sources,
  };
}
