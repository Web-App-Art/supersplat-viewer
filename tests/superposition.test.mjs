// Banc du lecteur de superposition (lot A) : le fichier écrit par le package
// du dépôt artlight (`pnpm --filter @repo/visualisateur-bim superposer
// --maison`, maison d'essai 8 × 6 m) se relit ici comme là-bas.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { ErreurSuperposition, lireSuperposition, versGltf, versIfc } from '../src/maquette/superposition.ts';

const glb = new Uint8Array(readFileSync(new URL('./donnees/maison-releve.glb', import.meta.url)));
const resume = JSON.parse(readFileSync(new URL('./donnees/maison-releve.json', import.meta.url), 'utf8'));

test('relit le fichier du package : même résumé', () => {
    const { meta, categories } = lireSuperposition(glb);
    assert.deepEqual(meta, resume);
    assert.equal(categories.reduce((n, c) => n + c.triangles.length / 3, 0), meta.triangles);
    assert.deepEqual(categories.map(c => c.cle).sort(), ['dalles', 'fenetres', 'murs', 'portes', 'revetements', 'toitures']);
});

test('cotes de la maison au millimètre (repère IFC)', () => {
    const { meta, categories } = lireSuperposition(glb);
    const murs = categories.find(c => c.cle === 'murs');
    const iM1 = meta.elements.findIndex(e => e.tag === 'M1');
    assert.ok(iM1 >= 0);
    let zMin = Infinity, zMax = -Infinity;
    for (let v = 0; v < murs.elements.length; v++) {
        if (murs.elements[v] !== iM1) continue;
        const p = versIfc([murs.positions[3 * v], murs.positions[3 * v + 1], murs.positions[3 * v + 2]], meta.origine);
        zMin = Math.min(zMin, p[2]);
        zMax = Math.max(zMax, p[2]);
    }
    assert.equal(Math.round(zMin * 1000), 0);
    assert.equal(Math.round(zMax * 1000), 2600, 'égout à 2,60 m');
    assert.ok(meta.georef && meta.georef.crs === 'EPSG:2154');
});

test('repères : aller-retour', () => {
    const o = [10, -4, 1.95];
    const p = [3.25, 7.5, -0.2];
    const q = versIfc(versGltf(p, o), o);
    assert.ok(Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) < 1e-12);
});

test('refuse ce qui n\'est pas une superposition', () => {
    assert.throws(() => lireSuperposition(new Uint8Array(8)), ErreurSuperposition);
    const autre = new Uint8Array(glb);
    autre[0] = 0;
    assert.throws(() => lireSuperposition(autre), /GLB/);
    // GLB valide, autre format.
    const json = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0', extras: { format: 'autre' } } }).padEnd(64, ' '));
    const f = new Uint8Array(20 + json.length);
    const dv = new DataView(f.buffer);
    dv.setUint32(0, 0x46546c67, true);
    dv.setUint32(4, 2, true);
    dv.setUint32(8, f.length, true);
    dv.setUint32(12, json.length, true);
    dv.setUint32(16, 0x4e4f534a, true);
    f.set(json, 20);
    assert.throws(() => lireSuperposition(f), /format inconnu/);
});
