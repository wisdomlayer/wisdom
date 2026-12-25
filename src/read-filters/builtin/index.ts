import type { Filter } from '../types.js';
import testFailures from './test-failures.js';

/** The filters shipped with Wisdom. */
export const BUILT_IN: readonly Filter[] = [testFailures];
