#!/usr/bin/env node
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { identifyRockOffline } from '../src/bayesian.js';
import { lookupGeologicalBelts } from '../src/geology.js';

const rocksDb = JSON.parse(fs.readFileSync(new URL('../data/rocks-db.json', import.meta.url), 'utf8'));
const geoDb = JSON.parse(fs.readFileSync(new URL('../data/bc-geology.json', import.meta.url), 'utf8'));

assert.ok(Array.isArray(rocksDb.rocks) && rocksDb.rocks.length >= 25, 'Expected >= 25 rock entries');
for (const r of rocksDb.rocks) {
  for (const field of ['id', 'name', 'category', 'mohs_min', 'mohs_max', 'acid_reaction', 'magnetic', 'rgb_prototypes', 'chemical_formula']) {
    assert.ok(r[field] !== undefined, `Missing ${field} on ${r.id}`);
  }
}

// 1. Offline GPS lookup test: Prince George, BC (53.9171, -122.7497) -> Intermontane Belt
const pgGeo = lookupGeologicalBelts(53.9171, -122.7497, geoDb);
assert.equal(pgGeo.inRegion, true, 'Prince George should be inside BC geology map');
assert.ok(pgGeo.beltIds.includes('intermontane'), 'Prince George should match Intermontane Belt');

// 2. Dark rock + scratches glass + no fizz -> Basalt (not Limestone)
const basaltRes = identifyRockOffline(rocksDb.rocks, {
  visualFeatures: { meanRgb: [42, 44, 48], edgeLevel: 'medium', varianceLevel: 'low', bandingCue: false, specularCue: false },
  fieldTests: { hardness: 'glass', acid: 'none', grain: 'aphanitic', magnetic: 'weak' },
  gpsContext: pgGeo,
});
assert.equal(basaltRes.topMatch.rock.id, 'basalt', `Expected basalt, got ${basaltRes.topMatch.rock.id}`);

// 3. Dark rock + copper coin scratch + strong acid fizz -> Limestone
const limestoneRes = identifyRockOffline(rocksDb.rocks, {
  visualFeatures: { meanRgb: [120, 120, 118], edgeLevel: 'low', varianceLevel: 'low', bandingCue: false, specularCue: false },
  fieldTests: { hardness: 'copper', acid: 'strong', grain: 'aphanitic' },
  gpsContext: pgGeo,
});
assert.equal(limestoneRes.topMatch.rock.id, 'limestone', `Expected limestone, got ${limestoneRes.topMatch.rock.id}`);

// 4. Green waxy rock: steel knife scratches -> Serpentinite; scratches glass -> Nephrite Jade
const serpRes = identifyRockOffline(rocksDb.rocks, {
  visualFeatures: { meanRgb: [70, 102, 68], edgeLevel: 'low', varianceLevel: 'low', bandingCue: false, specularCue: true },
  fieldTests: { hardness: 'steel', luster: 'waxy', acid: 'none' },
  gpsContext: pgGeo,
});
assert.equal(serpRes.topMatch.rock.id, 'serpentinite', `Expected serpentinite, got ${serpRes.topMatch.rock.id}`);

const jadeRes = identifyRockOffline(rocksDb.rocks, {
  visualFeatures: { meanRgb: [64, 108, 74], edgeLevel: 'low', varianceLevel: 'low', bandingCue: false, specularCue: true },
  fieldTests: { hardness: 'glass', luster: 'waxy', acid: 'none', grain: 'aphanitic' },
  gpsContext: pgGeo,
});
assert.equal(jadeRes.topMatch.rock.id, 'jade_nephrite', `Expected jade_nephrite, got ${jadeRes.topMatch.rock.id}`);

// 5. Metallic brass: scratches glass -> Pyrite; scratched by steel -> Chalcopyrite
const pyriteRes = identifyRockOffline(rocksDb.rocks, {
  visualFeatures: { meanRgb: [184, 162, 110], edgeLevel: 'medium', varianceLevel: 'medium', bandingCue: false, specularCue: true },
  fieldTests: { hardness: 'glass', luster: 'metallic', streak: 'green_black' },
});
assert.equal(pyriteRes.topMatch.rock.id, 'pyrite', `Expected pyrite, got ${pyriteRes.topMatch.rock.id}`);

const chalcoRes = identifyRockOffline(rocksDb.rocks, {
  visualFeatures: { meanRgb: [180, 148, 66], edgeLevel: 'medium', varianceLevel: 'high', bandingCue: false, specularCue: true },
  fieldTests: { hardness: 'steel', luster: 'metallic', streak: 'green_black' },
});
assert.equal(chalcoRes.topMatch.rock.id, 'chalcopyrite', `Expected chalcopyrite, got ${chalcoRes.topMatch.rock.id}`);

// 6. Metallic black + strong magnet -> Magnetite; red-brown streak -> Hematite
const magRes = identifyRockOffline(rocksDb.rocks, {
  visualFeatures: { meanRgb: [40, 42, 46], edgeLevel: 'medium', varianceLevel: 'low', bandingCue: false, specularCue: true },
  fieldTests: { luster: 'metallic', magnetic: 'strong', streak: 'black' },
});
assert.equal(magRes.topMatch.rock.id, 'magnetite', `Expected magnetite, got ${magRes.topMatch.rock.id}`);

const hemRes = identifyRockOffline(rocksDb.rocks, {
  visualFeatures: { meanRgb: [90, 84, 86], edgeLevel: 'low', varianceLevel: 'low', bandingCue: false, specularCue: true },
  fieldTests: { luster: 'metallic', magnetic: 'none', streak: 'red_brown' },
});
assert.equal(hemRes.topMatch.rock.id, 'hematite', `Expected hematite, got ${hemRes.topMatch.rock.id}`);

console.log(`ALL VALIDATION CHECKS PASSED (${rocksDb.rocks.length} rocks, 8 diagnostic identification tests, GPS belt lookup).`);
