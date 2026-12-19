// Banc de la cubature en boîte (retour de Maxime du 19/12/2026) : un bloc
// posé au sol, lu dans une boîte droite puis tournée, et la matière hors de
// la boîte écartée. Nuage à graine fixe.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { axesBoite, cubatureBoite } from '../src/tools/boite-math.ts';

let seed = 11;
const rand = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const bruit = () => (rand() - 0.5) * 0.004;

// Bloc de 0,50 × 0,40 × 0,30 m (0,060 m³) posé sur un sol à y = 0, tourné
// de `cap` autour de la verticale, centré en (cx, cz). Sol de 2 × 2 m autour,
// dessus et flancs du bloc, à environ 1 cm.
const nuage = (cap, cx = 0, cz = 0) => {
    const { ax, az } = axesBoite(cap);
    const out = [];
    const pose = (u, y, w) => out.push(cx + u * ax[0] + w * az[0] + bruit(), y + bruit(), cz + u * ax[2] + w * az[2] + bruit());
    for (let u = -1; u <= 1; u += 0.01) {
        for (let w = -1; w <= 1; w += 0.01) {
            if (Math.abs(u) <= 0.25 && Math.abs(w) <= 0.2) pose(u, 0.3, w);
            else pose(u, 0, w);
        }
    }
    for (let y = 0; y <= 0.3; y += 0.01) {
        for (let u = -0.25; u <= 0.25; u += 0.01) {
            pose(u, y, -0.2);
            pose(u, y, 0.2);
        }
        for (let w = -0.2; w <= 0.2; w += 0.01) {
            pose(-0.25, y, w);
            pose(0.25, y, w);
        }
    }
    return Float32Array.from(out);
};

const proche = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} ${a} ≠ ${b} (± ${tol})`);


test('boîte droite autour du bloc : 0,060 m³ à 5 % près', () => {
    const r = cubatureBoite(nuage(0), { centre: [0, 0.5, 0], demi: [0.5, 0.5, 0.5], cap: 0 });
    proche(r.volume, 0.06, 0.003, 'volume');
    proche(r.hauteurMax, 0.3, 0.01, 'hauteur');
    assert.ok(r.couverture > 0.9, `couverture ${r.couverture}`);
});

test('boîte tournée comme le bloc, ailleurs dans la scène : même volume à 7 % près', () => {
    // boîte plus serrée, donc moins de points et des cases plus grandes
    const cap = 30 * Math.PI / 180;
    const r = cubatureBoite(nuage(cap, 3, -2), { centre: [3, 0.4, -2], demi: [0.4, 0.4, 0.35], cap });
    proche(r.volume, 0.06, 0.004, 'volume');
});

test('la matière au-dessus du haut de la boîte et sous son fond est écartée', () => {
    const base = Array.from(nuage(0));
    // un plafond à 1,50 m, hors de la boîte (haut à 1,00 m)
    for (let u = -1; u <= 1; u += 0.02) for (let w = -1; w <= 1; w += 0.02) base.push(u, 1.5, w);
    const r = cubatureBoite(Float32Array.from(base), { centre: [0, 0.5, 0], demi: [0.5, 0.5, 0.5], cap: 0 });
    proche(r.volume, 0.06, 0.003, 'volume');
});

test('gros bloc (1,50 × 1,00 × 0,80 m) : 1,20 m³ à 5 % près', () => {
    const out = [];
    for (let u = -1.5; u <= 1.5; u += 0.02) {
        for (let w = -1.2; w <= 1.2; w += 0.02) out.push(u + bruit(), (Math.abs(u) <= 0.75 && Math.abs(w) <= 0.5 ? 0.8 : 0) + bruit(), w + bruit());
    }
    for (let y = 0; y <= 0.8; y += 0.02) {
        for (let u = -0.75; u <= 0.75; u += 0.02) out.push(u, y, -0.5, u, y, 0.5);
        for (let w = -0.5; w <= 0.5; w += 0.02) out.push(-0.75, y, w, 0.75, y, w);
    }
    const r = cubatureBoite(Float32Array.from(out), { centre: [0, 0.6, 0], demi: [1.2, 0.6, 1], cap: 0 });
    proche(r.volume, 1.2, 0.06, 'volume');
    proche(r.hauteurMax, 0.8, 0.02, 'hauteur');
});

test('table : le plateau est compté plein jusqu\'au sol (0,45 m³)', () => {
    // plateau de 1,00 × 0,60 m à 0,75 m ; sous lui, le sol est vu de biais,
    // deux fois moins dense que le plateau
    const out = [];
    for (let u = -0.8; u <= 0.8; u += 0.01) {
        for (let w = -0.6; w <= 0.6; w += 0.01) {
            const dessous = Math.abs(u) <= 0.5 && Math.abs(w) <= 0.3;
            if (dessous) {
                out.push(u + bruit(), 0.75 + bruit(), w + bruit());
                if (rand() < 0.5) out.push(u + bruit(), bruit(), w + bruit());
            } else {
                out.push(u + bruit(), bruit(), w + bruit());
            }
        }
    }
    const r = cubatureBoite(Float32Array.from(out), { centre: [0, 0.45, 0], demi: [0.7, 0.45, 0.5], cap: 0 });
    proche(r.volume, 0.45, 0.025, 'volume');
});

test('boîte vide : volume nul', () => {
    const r = cubatureBoite(nuage(0), { centre: [10, 0.5, 10], demi: [0.5, 0.5, 0.5], cap: 0 });
    assert.equal(r.volume, 0);
    assert.equal(r.points, 0);
});
