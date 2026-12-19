// Bancs de la zone (lot D) : surface, côtés, ouvertures, pente, et cubature
// d'un cône et d'une fosse synthétiques à 2 % (docs/outils-v2.md, §5.4,
// point 4). Nuages à graine fixe.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    aire, aireNette, aireVueDessus, cubature, longueursCotes, penteZone, perimetre, planAltitude, planSolAutour, planTroisPoints
} from '../src/tools/zone-math.ts';

const UP = [0, 1, 0];

let seed = 5;
const rand = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const gauss = sigma => sigma * Math.sqrt(-2 * Math.log(Math.max(rand(), 1e-12))) * Math.cos(2 * Math.PI * rand());

const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} ${a} ≠ ${b} (± ${tol})`);

// Terrasse de 6,00 × 2,60 m, à plat, à 2 cm.
const terrasse = [[-6, 0.02, 4.25], [0, 0.02, 4.25], [0, 0.02, 6.85], [-6, 0.02, 6.85]];

test('surface, périmètre et côtés d\'un rectangle', () => {
    close(aire(terrasse), 15.6, 1e-9);
    close(aireVueDessus(terrasse, UP), 15.6, 1e-9);
    close(perimetre(terrasse), 17.2, 1e-9);
    assert.deepEqual(longueursCotes(terrasse).map(l => Math.round(l * 100) / 100), [6, 2.6, 6, 2.6]);
    // ordre des sommets indifférent
    close(aire([...terrasse].reverse()), 15.6, 1e-9);
});

test('un pan incliné : surface réelle, vue de dessus et pente', () => {
    // 4 × 3 m en plan, monte de 1,5 m le long de z : pente 50 %
    const pan = [[0, 0, 0], [4, 0, 0], [4, 1.5, 3], [0, 1.5, 3]];
    close(aire(pan), 4 * Math.hypot(3, 1.5), 1e-9);
    close(aireVueDessus(pan, UP), 12, 1e-9);
    const p = penteZone(pan, UP);
    close(p.ratio, 0.5, 1e-9);
    close(p.angle * 180 / Math.PI, 26.565, 1e-3);
    // le bas de la pente est vers z négatif
    close(p.sens[2], -1, 1e-9);
    close(p.sens[1], 0, 1e-9);
    assert.equal(penteZone(terrasse, UP).sens, null);
    // un mur : pas de pente
    assert.equal(penteZone([[0, 0, 0], [4, 0, 0], [4, 2.5, 0], [0, 2.5, 0]], UP), null);
});

test('ouvertures retirées de la surface', () => {
    const trappe = [[-3, 0.02, 5], [-2, 0.02, 5], [-2, 0.02, 6], [-3, 0.02, 6]];
    close(aireNette(terrasse, [trappe], UP), 14.6, 1e-9);
    // une ouverture un peu au-dessus du plan compte par sa projection
    const haute = trappe.map(([x, , z]) => [x, 0.05, z]);
    close(aireNette(terrasse, [trappe, haute], UP), 13.6, 1e-9);
    // jamais négative
    assert.equal(aireNette(trappe, [terrasse], UP), 0);
});

// Nuage d'un sol plat (y = sol(x, z)) avec un relief h(x, z) par-dessus,
// échantillonné à `pas`, bruité de 3 mm. Le sol caché sous le relief est
// gardé, comme dans un vrai relevé où il manque seulement.
const nuage = (x0, x1, z0, z1, pas, sol, relief) => {
    const out = [];
    for (let z = z0; z < z1; z += pas) {
        for (let x = x0; x < x1; x += pas) {
            const px = x + (rand() - 0.5) * pas * 0.6;
            const pz = z + (rand() - 0.5) * pas * 0.6;
            const h = relief(px, pz);
            out.push(px, sol(px, pz) + h + gauss(0.003), pz);
        }
    }
    return new Float32Array(out);
};
const cercle = (cx, cz, r, n, y) => Array.from({ length: n }, (_, i) => {
    const a = 2 * Math.PI * i / n;
    return [cx + r * Math.cos(a), y(cx + r * Math.cos(a), cz + r * Math.sin(a)), cz + r * Math.sin(a)];
});

test('cubature d\'un cône sur un sol en pente : volume à 2 %', () => {
    const sol = (x, z) => 0.1 + 0.03 * x - 0.02 * z;
    const cone = (x, z) => Math.max(0, 1 - Math.hypot(x - 2, z - 1));    // h = 1, r = 1
    const pts = nuage(-1, 5, -2, 4, 0.03, sol, cone);
    const contour = cercle(2, 1, 1.4, 12, sol);
    const plan = planSolAutour(pts, contour, UP);
    assert.ok(plan, 'plan du sol');
    close(plan.n[0], -0.03 / Math.hypot(1, 0.03, 0.02), 2e-3, 'normale');
    const res = cubature(pts, contour, plan, UP);
    close(res.dessus, Math.PI / 3, Math.PI / 3 * 0.02, 'volume du cône');
    close(res.hauteurMax, 1, 0.05, 'hauteur');
    assert.ok(res.dessous < 0.01, `rien en dessous : ${res.dessous}`);
    assert.ok(res.cellule >= 0.02 && res.cellule <= 0.2);
    assert.equal(res.restes, 0);
});

test('cubature d\'une fosse : volume en dessous à 2 %', () => {
    // fosse de 2 × 1 m, 0,5 m de profondeur, à bords droits ; sol horizontal
    const sol = () => 0;
    const fosse = (x, z) => (x > 1 && x < 3 && z > 0 && z < 1 ? -0.5 : 0);
    const pts = nuage(-1, 5, -1.5, 2.5, 0.025, sol, fosse);
    const contour = [[0.6, 0, -0.4], [3.4, 0, -0.4], [3.4, 0, 1.4], [0.6, 0, 1.4]];
    const plan = planSolAutour(pts, contour, UP);
    const res = cubature(pts, contour, plan, UP);
    close(res.dessous, 1, 0.02, 'volume de la fosse');
    close(res.profondeurMax, 0.5, 0.02);
    assert.ok(res.dessus < 0.01);
});

test('plan par trois points et plan à une altitude', () => {
    const sol = () => 0;
    const tas = (x, z) => Math.max(0, 0.6 - 0.6 * Math.hypot(x, z) / 0.8);     // cône h = 0,6, r = 0,8
    const pts = nuage(-1.5, 1.5, -1.5, 1.5, 0.02, sol, tas);
    const contour = cercle(0, 0, 1.0, 10, sol);
    const trois = planTroisPoints([1, 0, 0], [-1, 0, 0.3], [0, 0, -1], UP);
    assert.ok(trois.n[1] > 0.99);
    const v = Math.PI * 0.8 ** 2 * 0.6 / 3;
    close(cubature(pts, contour, trois, UP).dessus, v, v * 0.02);
    // à 0,3 m : le haut du cône seulement (hauteur 0,3, rayon 0,4)
    const haut = cubature(pts, contour, planAltitude(0.3, UP), UP);
    close(haut.dessus, Math.PI * 0.4 ** 2 * 0.3 / 3, 0.003);
    assert.ok(haut.dessous > 0.5, 'le reste est sous le plan');
});

test('sol autour : les objets dans la couronne sont écartés', () => {
    const sol = (x, z) => 0.05 * x;
    // un muret de 40 cm dans la couronne, à côté du tas
    const relief = (x, z) => (x > 1.15 && x < 1.25 ? 0.4 : Math.max(0, 0.5 - 0.5 * Math.hypot(x, z)));
    const pts = nuage(-2, 2, -2, 2, 0.03, sol, relief);
    const contour = cercle(0, 0, 1.05, 12, sol);
    const plan = planSolAutour(pts, contour, UP);
    // pente de 5 % retrouvée
    close(-plan.n[0] / plan.n[1], 0.05, 0.004, 'pente du sol');
    assert.ok(plan.ecartType < 0.01, `écart type ${plan.ecartType}`);
});

test('cubature : un contour vide ou plat ne rend rien', () => {
    const pts = new Float32Array([0, 0, 0, 1, 0, 0]);
    assert.equal(cubature(pts, [[5, 0, 5], [6, 0, 5], [6, 0, 6]], planAltitude(0, UP), UP), null);
    assert.equal(cubature(pts, [[0, 0, 0], [1, 0, 0]], planAltitude(0, UP), UP), null);
});
