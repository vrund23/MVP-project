'use strict';

const { performance } = require('node:perf_hooks');

// Fixed labels only. Never keep paths, filters, identities or request bodies.
const samples = new Map();
function record(label, ms, failed = false) {
  if (!samples.has(label)) samples.set(label, { count: 0, failures: 0, times: [] });
  const bucket = samples.get(label);
  bucket.times[bucket.count++ % 256] = ms;
  if (failed) bucket.failures++;
}

async function timed(label, operation) {
  const start = performance.now();
  try {
    const result = await operation();
    record(label, performance.now() - start);
    return result;
  } catch (error) {
    record(label, performance.now() - start, true);
    throw error;
  }
}

function snapshot() {
  const metrics = {};
  for (const [label, { count, failures, times }] of samples) {
    const sorted = [...times].sort((a, b) => a - b);
    const percentile = fraction => Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2));
    metrics[label] = { count, failures, samples: times.length, p50Ms: percentile(.5), p95Ms: percentile(.95) };
  }
  const { user, system } = process.cpuUsage();
  return {
    uptimeSeconds: process.uptime(), cpuMs: (user + system) / 1000,
    rssBytes: process.memoryUsage.rss(), metrics,
  };
}

module.exports = { record, timed, snapshot };
