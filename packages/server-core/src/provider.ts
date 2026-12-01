import type { Capabilities, Feature, SourceShape, ValidatedQuery } from '@mapconductor/cloud-protocol';

export interface SourceResult {
  features: Feature[];
  truncated: boolean;
  filteredAfterLimit?: boolean;
  /** Provider state for the next page. The core signs it into an opaque cursor. */
  next?: unknown;
  stats?: { bytesProcessed?: number; bytesBilled?: number };
  /** Required on results of aggregate queries. */
  aggregate?: { approximate: string[]; spatial: 'cells' | 'exact' };
}

export interface Source {
  /** What requests are validated against; a provider adds `aggregate` if it can aggregate. */
  readonly shape: SourceShape;
  readonly capabilities: Capabilities;
  /** `page` is the `next` value of the previous result, already verified by the core. */
  query(query: ValidatedQuery, page: unknown, signal: AbortSignal): Promise<SourceResult>;
}

export interface Provider {
  /**
   * Builds a source from its policy entry. `config` holds the provider's own
   * keys; the core has already read `provider`, `columns`, `maxLimit` and
   * `defaultLimit` into `shape`. Throw on invalid configuration.
   */
  createSource(id: string, shape: SourceShape, config: Record<string, unknown>): Source;
}
