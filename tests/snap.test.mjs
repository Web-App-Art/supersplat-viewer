// Bancs de la visée (lot B) : géométrie, plans, arêtes, angles, surface
// d'en face. Nuages bruités à graine fixe ; bruit de 5 mm : l'arête et l'angle
// doivent être retrouvés à 5 mm près (docs/outils-v2.md, §3.6, point 6).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    closestOnLineToRay, distance, distanceToLine, fitPlane, intersectPlanes2, intersectPlanes3, vectorAngle
} from '../src/tools/geometry.ts';
import { centersToWorld, findOppositeLayer, probe } from '../src/tools/probe.ts';
import { detectPlanes, detectSnapFeatures, snapTolerance } from '../src/tools/snap-detect.ts';

let seed = 11;
const rand = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const gauss = (sigma) => sigma * Math.sqrt(-2 * Math.log(Math.max(rand(), 1e-12))) * Math.cos(2 * Math.PI * rand());

// Points d'un rectangle (origine o, axes u et v), bruités le long de n.
const patch = (o, u, v, n, nu, nv, sigma, out) => {
    for (let i = 0; i < nu; i++) {
        for (let j = 0; j < nv; j++) {
            const a = (i + rand()) / nu, b = (j + rand()) / nv, e = gauss(sigma);
            out.push([0, 1, 2].map(k => o[k] + a * u[k] + b * v[k] + e * n[k]));
        }
    }
    return out;
};

const TOL = snapTolerance(3);   // vu à 3 m
const NOISE = 0.005 / 2;        // ± 5 mm à 2 sigmas

test('plan des moindres carrés et intersections', () => {
    const pts = patch([0, 0, 0], [1, 0, 0], [0, 0, 1], [0, 1, 0], 20, 20, 0, []);
    const fit = fitPlane(pts);
    assert.ok(Math.abs(Math.abs(fit.n[1]) - 1) < 1e-9);
    const line = intersectPlanes2({ n: [1, 0, 0], d: -2 }, { n: [0, 1, 0], d: -3 });
    assert.ok(distance([2, 3, 7], [2, 3, 7]) === 0 && distanceToLine(line, [2, 3, 7]) < 1e-9);
    const p = intersectPlanes3({ n: [1, 0, 0], d: -2 }, { n: [0, 1, 0], d: -3 }, { n: [0, 0, 1], d: 4 });
    assert.ok(distance(p, [2, 3, -4]) < 1e-9);
    assert.equal(intersectPlanes2({ n: [0, 1, 0], d: 0 }, { n: [0, 1, 0], d: -1 }), null);
    // Verticale par (1, 0, 0), rayon horizontal qui passe à 1 m de haut.
    const q = closestOnLineToRay({ p: [1, 0, 0], dir: [0, 1, 0] }, [1, 1, -5], [0, 0, 1]);
    assert.ok(distance(q, [1, 1, 0]) < 1e-9);
    assert.ok(Math.abs(vectorAngle([1, 0, 0], [0, 0, 1]) - 90) < 1e-9);
});

test('un seul plan : surface, ni arête ni angle', () => {
    const pts = patch([-0.2, 0, -0.2], [0.4, 0, 0], [0, 0, 0.4], [0, 1, 0], 40, 40, NOISE, []);
    const f = detectSnapFeatures(pts, [0, 0, 0], { tolerance: TOL });
    assert.equal(f.planes.length, 1);
    assert.ok(f.surface);
    assert.equal(f.edge, null);
    assert.equal(f.corner, null);
});

test('arête mur-sol retrouvée à 5 mm près', () => {
    // Mur x = 1 (de y = 0 à 0,2), sol y = 0 (de x = 0,8 à 1) : arête x = 1, y = 0.
    const pts = [];
    patch([1, 0, -0.2], [0, 0.2, 0], [0, 0, 0.4], [1, 0, 0], 25, 40, NOISE, pts);
    patch([0.8, 0, -0.2], [0.2, 0, 0], [0, 0, 0.4], [0, 1, 0], 25, 40, NOISE, pts);
    const f = detectSnapFeatures(pts, [0.99, 0.01, 0.03], { tolerance: TOL });
    assert.equal(f.planes.length, 2);
    assert.ok(f.edge, 'arête attendue');
    assert.ok(Math.abs(f.edge.point[0] - 1) < 0.005, `x = ${f.edge.point[0]}`);
    assert.ok(Math.abs(f.edge.point[1]) < 0.005, `y = ${f.edge.point[1]}`);
    assert.ok(Math.abs(f.edge.point[2] - 0.03) < 0.005);
});

test('angle de trois plans retrouvé à 5 mm près (rentrant et saillant)', () => {
    for (const s of [1, -1]) {
        // Coin en (0, 0, 0) : sol y = 0, murs x = 0 et z = 0, du côté s.
        const pts = [];
        patch([0, 0, 0], [0.25 * s, 0, 0], [0, 0, 0.25 * s], [0, 1, 0], 30, 30, NOISE, pts);
        patch([0, 0, 0], [0, 0.25, 0], [0, 0, 0.25 * s], [1, 0, 0], 30, 30, NOISE, pts);
        patch([0, 0, 0], [0.25 * s, 0, 0], [0, 0.25, 0], [0, 0, 1], 30, 30, NOISE, pts);
        const f = detectSnapFeatures(pts, [0.02 * s, 0.01, 0.02 * s], { tolerance: TOL });
        assert.ok(f.corner, 'angle attendu');
        assert.ok(distance(f.corner.point, [0, 0, 0]) < 0.005, `écart ${distance(f.corner.point, [0, 0, 0])}`);
    }
});

test('arête d\'une façade (deux murs) loin de tout angle', () => {
    // Façades sud (z = 3,25) et ouest (x = −4,25) d'une maison, vues du sud-ouest.
    const pts = [];
    patch([-4.25, 0.3, 3.25], [0.25, 0, 0], [0, 0.4, 0], [0, 0, 1], 30, 40, NOISE, pts);
    patch([-4.25, 0.3, 3.0], [0, 0, 0.25], [0, 0.4, 0], [-1, 0, 0], 30, 40, NOISE, pts);
    const f = detectSnapFeatures(pts, [-4.23, 0.5, 3.24], { tolerance: snapTolerance(9) });
    assert.ok(f.edge);
    assert.ok(Math.abs(f.edge.point[0] + 4.25) < 0.005 && Math.abs(f.edge.point[2] - 3.25) < 0.005);
    assert.ok(Math.abs(f.edge.point[1] - 0.5) < 0.01);
});

test('pas d\'arête dans le vide ni entre plans presque parallèles', () => {
    // Mur x = 0 et sol lointain qui ne le touche pas : leur droite commune
    // n'est bordée par aucun point du sol.
    const gap = [];
    patch([0, 0.3, -0.2], [0, 0.2, 0], [0, 0, 0.4], [1, 0, 0], 25, 40, NOISE, gap);
    patch([0.3, 0, -0.2], [0.2, 0, 0], [0, 0, 0.4], [0, 1, 0], 25, 40, NOISE, gap);
    assert.equal(detectSnapFeatures(gap, [0.05, 0.3, 0], { tolerance: TOL }).edge, null);

    // Deux pans à 15° : pas une arête.
    const a = Math.tan(15 * Math.PI / 180);
    const flat = [];
    patch([-0.2, 0, -0.2], [0.2, 0, 0], [0, 0, 0.4], [0, 1, 0], 25, 40, NOISE, flat);
    patch([0, 0, -0.2], [0.2, 0.2 * a, 0], [0, 0, 0.4], [-a, 1, 0], 25, 40, NOISE, flat);
    assert.equal(detectSnapFeatures(flat, [0, 0, 0], { tolerance: TOL }).edge, null);
});

test('un plan trop maigre n\'est pas retenu', () => {
    const pts = [];
    patch([-0.2, 0, -0.2], [0.4, 0, 0], [0, 0, 0.4], [0, 1, 0], 40, 40, NOISE, pts);
    patch([0.1, 0, -0.2], [0, 0.1, 0], [0, 0, 0.02], [1, 0, 0], 4, 4, NOISE, pts);   // 16 points
    assert.equal(detectPlanes(pts, { tolerance: TOL }).length, 1);
});

test('hauteur sous plafond par la couche d\'en face', () => {
    const c = [];
    const push = (x, y, z) => c.push(x, y, z);
    for (let i = 0; i < 4000; i++) {
        const x = (rand() - 0.5) * 2, z = (rand() - 0.5) * 2;
        push(x, gauss(0.0015), z);                // sol
        push(x, 2.5 + gauss(0.0015), z);          // plafond
        if (i % 10 === 0) push(x, 2.5 + 0.12 + gauss(0.01), z);   // couche fantôme au-dessus
    }
    for (let i = 0; i < 30; i++) push(0, 0.1 + rand() * 0.15, 0);   // fouillis sous 30 cm
    const r = probe(new Float32Array(c), [0.01, 0.004, 0.02], [0, 1, 0]);
    assert.ok(r);
    assert.ok(Math.abs(r.distance - 2.5) < 0.003, `hauteur ${r.distance}`);
    assert.equal(probe(new Float32Array(c), [0.01, 0.004, 0.02], [0, -1, 0]), null);
});

test('mur à mur et absence de surface en face', () => {
    assert.equal(findOppositeLayer([0, 0.001, -0.001, 0.002, 0.25, 0.26]), null);
    const c = [];
    for (let i = 0; i < 3000; i++) {
        const y = rand() * 2.5, z = (rand() - 0.5) * 6;
        c.push(-4 + gauss(0.0015), y, z);
        c.push(-0.54 + gauss(0.0015), y, z);
    }
    const r = probe(new Float32Array(c), [-4, 1.2, 0.5], [1, 0, 0], { radius: 0.2 });
    assert.ok(r && Math.abs(r.distance - 3.46) < 0.003, `largeur ${r?.distance}`);
});

test('centres locaux vers le monde, bornés à une boîte', () => {
    // Translation de (1, 2, 3), colonnes.
    const m = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1];
    const w = centersToWorld(new Float32Array([0, 0, 0, 10, 10, 10]), m, { min: [0, 0, 0], max: [5, 5, 5] });
    assert.deepEqual(Array.from(w), [1, 2, 3]);
});
