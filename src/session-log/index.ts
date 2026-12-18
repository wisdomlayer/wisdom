/** A session as a log that only grows: segments chained by hash, and markers on it (design
 * policy 10.12, 10.17, 11.11). The format is open source; where a log is kept is a store's. */
export * from './segment.js';
export * from './marker.js';
