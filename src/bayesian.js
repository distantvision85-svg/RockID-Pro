/**
 * Hybrid Bayesian Rock & Mineral Identification Engine.
 * Combines:
 *   1. On-device visual likelihood (Canvas CV + optional ONNX)
 *   2. Physical field tests (Mohs scratch, acid fizz, magnet, grain, luster, heft, streak)
 *   3. Offline GPS regional geology prior (BC morphogeological belts)
 * Also computes the highest-information-gain next physical test to separate top candidates.
 */

import { scoreVisualMatch } from './vision.js';

export const HARDNESS_BUCKETS = {
  fingernail: { label: 'Scratched by fingernail (< 2.5)', min: 1.0, max: 2.5 },
  copper: { label: 'Scratched by copper coin (2.5 - 3.5)', min: 2.5, max: 3.8 },
  steel: { label: 'Scratched by steel knife (3.5 - 5.5)', min: 3.5, max: 5.5 },
  glass: { label: 'Scratches glass / steel (> 5.5)', min: 5.5, max: 7.5 },
};

/**
 * Rank all rocks in the offline database given visual features, field tests, and GPS context.
 */
export function identifyRockOffline(rocks, { visualFeatures = null, fieldTests = {}, gpsContext = null } = {}) {
  const activeTests = Object.entries(fieldTests).filter(([, v]) => v && v !== 'any');

  const scored = rocks.map((rock) => {
    const visualScore = visualFeatures ? scoreVisualMatch(rock, visualFeatures) : 0.65;
    const { score: fieldScore, matchedTests, conflicts } = scoreFieldTests(rock, fieldTests);
    const geoScore = scoreGeologyPrior(rock, gpsContext);

    // Log-space Bayesian combination with calibrated weights:
    // Physical field tests carry the highest diagnostic weight when provided.
    const visualWeight = activeTests.length >= 2 ? 0.9 : 1.35;
    const fieldWeight = activeTests.length > 0 ? 1.85 : 0.0;
    const geoWeight = gpsContext && gpsContext.inRegion ? 0.35 : 0.0;

    const logPosterior =
      visualWeight * Math.log(Math.max(visualScore, 0.04)) +
      fieldWeight * Math.log(Math.max(fieldScore, 0.015)) +
      geoWeight * Math.log(Math.max(geoScore, 0.25));

    return {
      rock,
      logPosterior,
      visualScore,
      fieldScore,
      geoScore,
      matchedTests,
      conflicts,
    };
  });

  // Softmax normalization with temperature to avoid overconfident 99% on ambiguous photos
  const maxLog = Math.max(...scored.map((s) => s.logPosterior));
  const temp = activeTests.length >= 3 ? 0.65 : activeTests.length >= 1 ? 0.85 : 1.15;
  const exps = scored.map((s) => Math.exp((s.logPosterior - maxLog) / temp));
  const sumExp = exps.reduce((a, b) => a + b, 0);

  const ranked = scored
    .map((item, i) => {
      const rawProb = exps[i] / sumExp;
      // Cap confidence honestly when zero physical tests are provided
      const cap = activeTests.length === 0 ? 0.78 : activeTests.length === 1 ? 0.88 : 0.96;
      const confidence = Math.round(Math.min(rawProb * (activeTests.length === 0 ? 1.6 : 1.25), cap) * 100);
      return {
        ...item,
        probability: rawProb,
        confidence: Math.max(5, Math.min(96, confidence)),
      };
    })
    .sort((a, b) => b.probability - a.probability);

  const top5 = ranked.slice(0, 5);
  const nextBestTest = recommendNextTest(top5, fieldTests);

  return {
    topMatch: top5[0],
    candidates: top5,
    activeTestCount: activeTests.length,
    nextBestTest,
    timestamp: new Date().toISOString(),
  };
}

function scoreFieldTests(rock, tests) {
  let score = 1.0;
  const matchedTests = [];
  const conflicts = [];

  if (tests.hardness && tests.hardness !== 'any') {
    const bucket = HARDNESS_BUCKETS[tests.hardness];
    if (bucket) {
      const overlaps = rock.mohs_min <= bucket.max + 0.3 && rock.mohs_max >= bucket.min - 0.3;
      const near = rock.mohs_min <= bucket.max + 1.0 && rock.mohs_max >= bucket.min - 1.0;
      if (overlaps) {
        score *= 1.0;
        matchedTests.push(`Hardness (${rock.hardness_label})`);
      } else if (near) {
        score *= 0.38;
      } else {
        score *= 0.06;
        conflicts.push(`Expected Mohs ${rock.hardness_label}`);
      }
    }
  }

  if (tests.acid && tests.acid !== 'any') {
    if (rock.acid_reaction === tests.acid) {
      score *= 1.0;
      matchedTests.push(tests.acid === 'none' ? 'No acid fizz' : 'Acid fizz match');
    } else if (tests.acid === 'weak_powder' && rock.acid_reaction === 'strong') {
      score *= 0.55;
    } else {
      score *= 0.05;
      conflicts.push(`Acid reaction is ${rock.acid_reaction}`);
    }
  }

  if (tests.magnetic && tests.magnetic !== 'any') {
    if (rock.magnetic === tests.magnetic) {
      score *= 1.0;
      matchedTests.push(`Magnetism: ${rock.magnetic}`);
    } else if (
      (tests.magnetic === 'weak' && rock.magnetic === 'strong') ||
      (tests.magnetic === 'strong' && rock.magnetic === 'weak')
    ) {
      score *= 0.45;
    } else {
      score *= 0.1;
      conflicts.push(`Magnetism is ${rock.magnetic}`);
    }
  }

  if (tests.grain && tests.grain !== 'any') {
    const grains = rock.grain_size || [];
    if (grains.includes(tests.grain)) {
      score *= 1.0;
      matchedTests.push(`Texture: ${tests.grain}`);
    } else {
      score *= 0.18;
      conflicts.push(`Texture is usually ${grains.join('/')}`);
    }
  }

  if (tests.luster && tests.luster !== 'any') {
    const lusters = rock.luster || [];
    if (lusters.includes(tests.luster)) {
      score *= 1.0;
      matchedTests.push(`Luster: ${tests.luster}`);
    } else {
      score *= 0.22;
      conflicts.push(`Luster is usually ${lusters.join('/')}`);
    }
  }

  if (tests.heft && tests.heft !== 'any') {
    if (rock.heft === tests.heft) {
      score *= 1.0;
      matchedTests.push(`Heft: ${tests.heft}`);
    } else if (
      (tests.heft === 'heavy' && rock.heft === 'very_heavy') ||
      (tests.heft === 'very_heavy' && rock.heft === 'heavy')
    ) {
      score *= 0.65;
    } else {
      score *= 0.25;
      conflicts.push(`Heft is usually ${rock.heft}`);
    }
  }

  if (tests.streak && tests.streak !== 'any') {
    if (rock.streak === tests.streak) {
      score *= 1.0;
      matchedTests.push(`Streak: ${tests.streak}`);
    } else {
      score *= 0.1;
      conflicts.push(`Streak is ${rock.streak}`);
    }
  }

  return { score, matchedTests, conflicts };
}

function scoreGeologyPrior(rock, gpsContext) {
  if (!gpsContext || !gpsContext.inRegion || !Array.isArray(gpsContext.beltIds)) return 0.7;
  const zones = rock.bc_zones || [];
  if (gpsContext.primaryBelt && zones.includes(gpsContext.primaryBelt.id)) return 1.0;
  if (gpsContext.beltIds.some((id) => zones.includes(id))) return 0.78;
  return 0.42;
}

/**
 * Determine which untested physical property best discriminates between the top 3 candidates.
 */
function recommendNextTest(topCandidates, currentTests) {
  if (!topCandidates || topCandidates.length < 2) return null;
  const top3 = topCandidates.slice(0, 3).map((c) => c.rock);

  const testCheckers = [
    {
      key: 'acid',
      title: 'Vinegar / Acid Fizz Test',
      action: 'Put a drop of vinegar on a fresh scratch to check for fizzing.',
      values: top3.map((r) => r.acid_reaction),
    },
    {
      key: 'hardness',
      title: 'Mohs Scratch Test',
      action: 'Test whether a fingernail, copper coin, or steel pocketknife scratches it.',
      values: top3.map((r) => (r.mohs_max <= 2.5 ? 'soft' : r.mohs_max <= 5.5 ? 'med' : 'hard')),
    },
    {
      key: 'magnetic',
      title: 'Magnet Test',
      action: 'Hold a magnet near the rock to check for weak or strong pull.',
      values: top3.map((r) => r.magnetic),
    },
    {
      key: 'grain',
      title: 'Grain & Layering Check',
      action: 'Look closely for glassy surfaces, visible crystals, sand grains, or wavy bands.',
      values: top3.map((r) => (r.grain_size || [])[0] || 'unknown'),
    },
    {
      key: 'streak',
      title: 'Streak Test',
      action: 'Rub the rock on unglazed white ceramic (bottom of a mug or tile) to check powder color.',
      values: top3.map((r) => r.streak),
    },
    {
      key: 'luster',
      title: 'Luster Check',
      action: 'Tilt the fresh surface in sunlight: metallic, glassy, waxy, pearly, or dull?',
      values: top3.map((r) => (r.luster || [])[0] || 'dull'),
    },
    {
      key: 'heft',
      title: 'Heft / Density Check',
      action: 'Judge if it feels unusually light, average, or noticeably heavy for its size.',
      values: top3.map((r) => r.heft),
    },
  ];

  let best = null;
  let bestDiversity = 1;

  for (const t of testCheckers) {
    if (currentTests[t.key] && currentTests[t.key] !== 'any') continue;
    const uniqueCount = new Set(t.values).size;
    if (uniqueCount > bestDiversity) {
      bestDiversity = uniqueCount;
      best = {
        key: t.key,
        title: t.title,
        reason: `${t.action} Separates ${top3[0].name} from ${top3[1].name}.`,
      };
    }
  }

  return best;
}
