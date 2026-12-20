// Bancs du pointage et de la section de la maquette (lot A) : sur la maison
// d'essai du package artlight, posée par la pose identité.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { couperMaquette, sectionDansProfil } from '../src/maquette/coupe.ts';
import { areteProche, construireIndex, lancerRayon, sommetProche } from '../src/maquette/pointage.ts';
import { lireSuperposition, versIfc } from '../src/maquette/superposition.ts';

const glb = new Uint8Array(readFileSync(new URL('./donnees/maison-releve.glb', import.meta.url)));
const { meta, categories } = lireSuperposition(glb);

// Toute la maquette, repère IFC, en un seul jeu (comme couche.ts).
const tout = () => {
    const nPos = categories.reduce((n, c) => n + c.positions.length, 0);
    const nTri = categories.reduce((n, c) => n + c.triangles.length, 0);
    const positions = new Float32Array(nPos);
    const elements = new Float32Array(nPos / 3);
    const triangles = new Uint32Array(nTri);
    let v = 0, t = 0;
    for (const c of categories) {
        for (let i = 0; i < c.positions.length / 3; i++) {
            positions.set(versIfc([c.positions[3 * i], c.positions[3 * i + 1], c.positions[3 * i + 2]], meta.origine), (v + i) * 3);
            elements[v + i] = c.elements[i];
        }
        for (let i = 0; i < c.triangles.length; i++) triangles[t + i] = c.triangles[i] + v;
        v += c.positions.length / 3;
        t += c.triangles.length;
    }
    return { positions, elements, triangles };
};

const { positions, elements, triangles } = tout();
const index = construireIndex(positions, triangles);
const element = tri => meta.elements[elements[triangles[tri * 3]]];

test('un rayon horizontal touche la façade sud à 3,25 m', () => {
    // Façade sud : y = −3,25 (intérieur 6 m + mur de 25 cm), vue du sud, à
    // hauteur d'yeux, hors des ouvertures (x = 3,5).
    const impact = lancerRayon(index, [3.5, -20, 1.0], [0, 1, 0]);
    assert.ok(impact);
    assert.ok(Math.abs(impact.point[1] + 3.25) < 1e-4, `y = ${impact.point[1]}`);
    assert.equal(element(impact.triangle).classe, 'IFCWALL');
    assert.deepEqual(impact.normale.map(x => Math.round(x)), [0, -1, 0]);
});

test('un rayon vertical touche le toit, puis le dallage sous le toit masqué', () => {
    const haut = lancerRayon(index, [1, 0.5, 50], [0, 0, -1]);
    assert.equal(element(haut.triangle).categorie, 'toitures');
    const masque = tri => element(tri).categorie !== 'toitures' && element(tri).categorie !== 'revetements';
    const bas = lancerRayon(index, [1, 0.5, 50], [0, 0, -1], masque);
    assert.equal(element(bas.triangle).categorie, 'dalles');
    assert.ok(Math.abs(bas.point[2]) < 1e-4, `sol à ${bas.point[2]}`);
    assert.equal(lancerRayon(index, [30, 30, 50], [0, 0, -1]), null);
});

test('un sommet proche s\'accroche au coin', () => {
    const impact = lancerRayon(index, [4.2, -20, 0.05], [0, 1, 0]);
    const coin = sommetProche(index, impact.point, 0.15);
    assert.ok(coin && coin.distance < 0.1);
    assert.equal(Math.round(coin.point[0] * 100), 425);
    assert.equal(Math.round(coin.point[1] * 100), -325);
    assert.equal(Math.round(coin.point[2] * 100), 0);
    assert.equal(sommetProche(index, [1, -3.25, 1.2], 0.05), null);
});

test('la section horizontale à 1 m donne le pourtour des murs', () => {
    const murs = new Set(meta.elements.map((e, i) => (e.classe === 'IFCWALL' ? i : -1)).filter(i => i >= 0));
    const segments = couperMaquette(positions, triangles, elements, [0, 0, 1], [0, 0, 1], e => murs.has(e));
    assert.ok(segments.length > 8);
    for (const s of segments) assert.ok(Math.abs(s.a[2] - 1) < 1e-6 && Math.abs(s.b[2] - 1) < 1e-6);
    let xMax = -Infinity;
    for (const s of segments) xMax = Math.max(xMax, s.a[0], s.b[0]);
    assert.ok(Math.abs(xMax - 4.25) < 1e-4, `nu extérieur à ${xMax}`);
});

test('arête vive la plus proche, sur l\'élément visé seulement', () => {
    const positions = new Float32Array([0, 0, 0, 2, 0, 0, 0, 0, 3, 5, 5, 5]);
    const aretes = new Uint32Array([0, 1, 0, 2, 3, 0]);
    const areteElement = new Uint32Array([7, 7, 8]);
    const r = areteProche(positions, aretes, areteElement, 7, [1, 0.1, 0.05], 0.3);
    assert.ok(r);
    assert.deepEqual(r.point.map(v => Math.round(v * 1000) / 1000), [1, 0, 0]);
    assert.equal(areteProche(positions, aretes, areteElement, 7, [1, 1, 1], 0.3), null);
    // L'arête de l'élément 8 ne compte pas pour l'élément 7.
    assert.equal(areteProche(positions, aretes, areteElement, 7, [2.5, 2.5, 2.5], 0.2), null);
});

test('la section passe dans le repère du profil, coupée au cadre', () => {
    // Profil vertical face au nord : s le long de x, t vers le haut.
    const segments = [
        { a: [-5, 2, 1], b: [5, 2, 1] },          // traverse le cadre en s
        { a: [0, 2, 10], b: [1, 2, 10] },         // au-dessus du cadre
        { a: [0.5, 2, -1], b: [0.5, 2, 3] }       // traverse en t
    ];
    const out = sectionDansProfil(segments, [0, 2, 0], [1, 0, 0], [0, 0, 1], { s0: -2, s1: 2, t0: 0, t1: 2 });
    assert.deepEqual(out.map(v => Math.round(v * 1000) / 1000), [-2, 1, 2, 1, 0.5, 0, 0.5, 2]);
});
