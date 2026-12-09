/**
 * Unsupervised Learning Engine — Deterministic Pure-JS K-Means (k = 4)
 * Clusters trade market-context feature vectors into 4 intraday Gold regimes:
 *   x = [z(atr14), z(slAtrRatio), z(vwapZScore), z(emaSpread), sin(2*PI*h/24), cos(2*PI*h/24)]
 */

const MIN_CLUSTERING_SAMPLES = 32;
const NUM_CLUSTERS = 4;
const MAX_ITERATIONS = 25;

function rawVectorFromTrade(trade) {
  const atr14 = Number(trade?.atr14_at_entry ?? 3.0);
  const slAtr = Number(trade?.sl_atr_ratio ?? 1.0);
  const vwapZ = Number(trade?.vwap_zscore_at_entry ?? 0.0);
  const emaSpread = Number(trade?.ema_spread_at_entry ?? 0.0);
  const hour = ((Number(trade?.hour_utc ?? 12) % 24) + 24) % 24;
  const angle = (2 * Math.PI * hour) / 24;
  return [
    Number.isFinite(atr14) ? atr14 : 3.0,
    Number.isFinite(slAtr) ? slAtr : 1.0,
    Number.isFinite(vwapZ) ? vwapZ : 0.0,
    Number.isFinite(emaSpread) ? emaSpread : 0.0,
    Math.sin(angle),
    Math.cos(angle),
  ];
}

function sqDistance(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return sum;
}

function computeFeatureStats(rawVectors) {
  const dims = 6;
  const means = new Array(dims).fill(0);
  const stds = new Array(dims).fill(1);
  const n = Math.max(1, rawVectors.length);

  // Standardize dimensions 0..3; preserve trigonometric time coordinates [4..5] on unit scale
  for (let d = 0; d < 4; d += 1) {
    const mean = rawVectors.reduce((s, v) => s + v[d], 0) / n;
    const variance = rawVectors.reduce((s, v) => s + Math.pow(v[d] - mean, 2), 0) / n;
    means[d] = mean;
    stds[d] = Math.max(0.001, Math.sqrt(variance));
  }
  return { means, stds };
}

function standardizeVector(rawVec, stats) {
  return [
    (rawVec[0] - stats.means[0]) / stats.stds[0],
    (rawVec[1] - stats.means[1]) / stats.stds[1],
    (rawVec[2] - stats.means[2]) / stats.stds[2],
    (rawVec[3] - stats.means[3]) / stats.stds[3],
    rawVec[4],
    rawVec[5],
  ];
}

/**
 * Deterministic K-Means++ initialization (reproducible without Math.random drift).
 */
function deterministicKMeansPlusPlusInit(vectors, k) {
  const sortedIndices = vectors
    .map((v, idx) => ({ idx, norm: sqDistance(v, [0, 0, 0, 0, 0, 0]) }))
    .sort((a, b) => b.norm - a.norm);

  const centroids = [[...vectors[sortedIndices[0].idx]]];
  while (centroids.length < k && centroids.length < vectors.length) {
    let bestIdx = 0;
    let maxMinDist = -1;
    for (let i = 0; i < vectors.length; i += 1) {
      let minDist = Infinity;
      for (const c of centroids) {
        const d = sqDistance(vectors[i], c);
        if (d < minDist) minDist = d;
      }
      if (minDist > maxMinDist) {
        maxMinDist = minDist;
        bestIdx = i;
      }
    }
    centroids.push([...vectors[bestIdx]]);
  }
  return centroids;
}

function describeClusterCentroid(members, globalMeanAtr) {
  if (!members || members.length === 0) return 'Empty Regime Cluster';
  const avgAtr = members.reduce((s, t) => s + Number(t.atr14_at_entry || 3), 0) / members.length;
  const avgVwapZ = members.reduce((s, t) => s + Number(t.vwap_zscore_at_entry || 0), 0) / members.length;
  const avgEmaAbs = members.reduce((s, t) => s + Math.abs(Number(t.ema_spread_at_entry || 0)), 0) / members.length;

  const sessionCounts = {};
  for (const t of members) {
    const tag = t.session_tag || 'ASIAN';
    sessionCounts[tag] = (sessionCounts[tag] || 0) + 1;
  }
  const topSession = Object.entries(sessionCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'MIXED';
  const sessNice = {
    ASIAN: 'Asian',
    LONDON: 'London',
    LDN_NY_OVERLAP: 'LDN-NY Overlap',
    NEW_YORK: 'New York',
    OFF_HOURS: 'Rollover',
  }[topSession] || 'Intraday';

  const volLabel = avgAtr < globalMeanAtr * 0.85
    ? 'Low-ATR'
    : avgAtr > globalMeanAtr * 1.15
      ? 'High-Volatility'
      : 'Balanced-ATR';

  if (Math.abs(avgVwapZ) >= 1.35) {
    return `${volLabel} ${sessNice} Extended VWAP Zone`;
  }
  if (avgAtr < globalMeanAtr * 0.85 && avgEmaAbs < 0.8) {
    return `${volLabel} ${sessNice} Compression`;
  }
  if (avgAtr > globalMeanAtr * 1.15) {
    return `${volLabel} ${sessNice} Expansion`;
  }
  return `${volLabel} ${sessNice} Trend Regime`;
}

export function discoverRegimeClusters(closedTrades = []) {
  const validClosed = Array.isArray(closedTrades)
    ? closedTrades.filter((t) => t && t.status && t.status !== 'OPEN')
    : [];

  // Deduplicate by signal_id so shadow + live rows don't double-weight a single setup
  const dedupMap = new Map();
  for (const t of validClosed) {
    const key = t.signal_id || t.id;
    const prev = dedupMap.get(key);
    if (!prev || (t.track === 'LIVE_PAPER_FUND' && prev.track !== 'LIVE_PAPER_FUND')) {
      dedupMap.set(key, t);
    }
  }
  const sampleTrades = Array.from(dedupMap.values());

  if (sampleTrades.length < MIN_CLUSTERING_SAMPLES) {
    return {
      status: 'COLLECTING',
      sampleCount: sampleTrades.length,
      requiredSamples: MIN_CLUSTERING_SAMPLES,
      stats: null,
      clusters: [],
      assignments: new Map(),
      toxicClusterIds: [],
    };
  }

  const rawVectors = sampleTrades.map(rawVectorFromTrade);
  const stats = computeFeatureStats(rawVectors);
  const vectors = rawVectors.map((rv) => standardizeVector(rv, stats));
  const centroids = deterministicKMeansPlusPlusInit(vectors, NUM_CLUSTERS);
  const assignments = new Array(vectors.length).fill(0);

  for (let iter = 0; iter < MAX_ITERATIONS; iter += 1) {
    let changed = false;
    for (let i = 0; i < vectors.length; i += 1) {
      let bestK = 0;
      let bestDist = Infinity;
      for (let k = 0; k < centroids.length; k += 1) {
        const d = sqDistance(vectors[i], centroids[k]);
        if (d < bestDist) {
          bestDist = d;
          bestK = k;
        }
      }
      if (assignments[i] !== bestK) {
        assignments[i] = bestK;
        changed = true;
      }
    }
    if (!changed && iter > 0) break;

    const sums = Array.from({ length: centroids.length }, () => new Array(6).fill(0));
    const counts = new Array(centroids.length).fill(0);
    for (let i = 0; i < vectors.length; i += 1) {
      const k = assignments[i];
      counts[k] += 1;
      for (let d = 0; d < 6; d += 1) {
        sums[k][d] += vectors[i][d];
      }
    }
    for (let k = 0; k < centroids.length; k += 1) {
      if (counts[k] > 0) {
        centroids[k] = sums[k].map((val) => Number((val / counts[k]).toFixed(4)));
      }
    }
  }

  const globalMeanAtr = stats.means[0] || 3.0;
  const assignmentBySignal = new Map();
  const grouped = Array.from({ length: NUM_CLUSTERS }, () => []);

  for (let i = 0; i < sampleTrades.length; i += 1) {
    const cid = assignments[i];
    const sigKey = sampleTrades[i].signal_id || sampleTrades[i].id;
    assignmentBySignal.set(sigKey, cid);
    grouped[cid].push(sampleTrades[i]);
  }

  const toxicClusterIds = [];
  const clusters = grouped.map((members, cid) => {
    const n = members.length;
    const wins = members.filter((t) => Number(t.realized_r) > 0 || String(t.status).startsWith('TP')).length;
    const slHits = members.filter((t) => t.status === 'SL_HIT').length;
    const sumR = members.reduce((s, t) => s + Number(t.realized_r || 0), 0);
    const expectancyR = n > 0 ? Number((sumR / n).toFixed(3)) : 0;
    const slHitRate = n > 0 ? Number(((slHits / n) * 100).toFixed(1)) : 0;
    const winRatePct = n > 0 ? Number(((wins / n) * 100).toFixed(1)) : 0;
    const isToxic = n >= 10 && slHitRate >= 75 && expectancyR <= -0.30;
    if (isToxic) toxicClusterIds.push(cid);

    const avgAtr = n > 0 ? Number((members.reduce((s, t) => s + Number(t.atr14_at_entry || 3), 0) / n).toFixed(2)) : 0;
    const avgVwapZ = n > 0 ? Number((members.reduce((s, t) => s + Number(t.vwap_zscore_at_entry || 0), 0) / n).toFixed(2)) : 0;

    return {
      cluster_id: cid,
      label: describeClusterCentroid(members, globalMeanAtr),
      centroid: centroids[cid] || [],
      sample_count: n,
      win_rate_pct: winRatePct,
      sl_hit_rate_pct: slHitRate,
      expectancy_r: expectancyR,
      avg_atr14: avgAtr,
      avg_vwap_zscore: avgVwapZ,
      is_toxic: isToxic,
    };
  });

  return {
    status: 'READY',
    sampleCount: sampleTrades.length,
    requiredSamples: MIN_CLUSTERING_SAMPLES,
    stats,
    clusters,
    assignments: assignmentBySignal,
    toxicClusterIds,
  };
}

export function classifyLiveTradeCluster(features, clusterModel) {
  if (!clusterModel || clusterModel.status !== 'READY' || !clusterModel.stats || !clusterModel.clusters?.length) {
    return null;
  }
  const vec = standardizeVector(rawVectorFromTrade(features), clusterModel.stats);
  let bestCid = 0;
  let bestDist = Infinity;
  for (const c of clusterModel.clusters) {
    if (!Array.isArray(c.centroid) || c.centroid.length !== 6) continue;
    const d = sqDistance(vec, c.centroid);
    if (d < bestDist) {
      bestDist = d;
      bestCid = c.cluster_id;
    }
  }
  return bestCid;
}
