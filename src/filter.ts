import { config } from './config.js';
import { logger } from './logger.js';

export interface FilterInput {
  headers: Record<string, string[]>;
  body: string;
  bodyEncoding?: 'utf8' | 'base64';
  method: string;
  url: string;
}

export interface FilterResult {
  forward: boolean;
  reason?: string;
}

export type FilterFunction = (input: FilterInput) => FilterResult | Promise<FilterResult>;

export interface FilterPlugin {
  filter: FilterFunction;
  default?: { filter: FilterFunction };
}

let filterFn: FilterFunction | null = null;

export async function loadFilter(): Promise<void> {
  if (!config.FILTER_PLUGIN_PATH) {
    return;
  }

  try {
    const mod = await import(config.FILTER_PLUGIN_PATH);
    const filter = typeof mod.default === 'function' ? mod.default : (mod.default?.filter ?? mod.filter);
    if (typeof filter !== 'function') {
      throw new Error('Filter must export a function as default or named "filter"');
    }
    filterFn = filter;
    logger.info({ path: config.FILTER_PLUGIN_PATH }, 'filter_plugin_loaded');
  } catch (err) {
    logger.error({ err: (err as Error).message, path: config.FILTER_PLUGIN_PATH }, 'filter_plugin_load_failed');
    throw err;
  }
}

export async function applyFilter(input: FilterInput): Promise<FilterResult> {
  if (!filterFn) {
    return { forward: true };
  }

  const result = await filterFn(input);

  if (result === null || result === undefined) {
    throw new Error('Filter returned null or undefined');
  }

  if (typeof result !== 'object') {
    throw new Error(`Filter returned invalid type: ${typeof result}`);
  }

  if (typeof result.forward !== 'boolean') {
    throw new Error('Filter result must have a boolean "forward" field');
  }

  return result;
}
