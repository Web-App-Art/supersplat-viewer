// ARTLIGHT (outils v2) : scène d'essai FABRIQUÉE pour la recette des outils
// (docs/outils-v2.md, §0.3). Ce n'est pas un relevé : une maison simple en
// splats gaussiens, dont on connaît les vraies cotes, qui sert de vérité de
// terrain.
//
//   maison de 8,00 × 6,00 m à l'intérieur, murs de 25 cm (8,50 × 6,50 m
//   dehors), égout à 2,60 m au-dessus du trottoir, faîtage à 4,10 m ;
//   trottoir plat (y = 0) d'un mètre autour de la maison (lot B : le pied de
//   façade est une arête nette) ;
//   dalle intérieure avec un creux de 18 mm et une bosse de 8 mm ;
//   séjour (pièce ouest, x de −4,00 à −0,54) sous un plafond plat à 2,50 m ;
//   tas de gravier dehors, table dans la pièce est.
//
// Usage : node scripts/scene-essai.mjs [dossier]   (défaut public/essai/maison)
// Écrit scene.ply, settings.json (vue de dehors) et sejour.json (vue depuis
// le séjour) ; `public/` est ignoré par git.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const out = process.argv[2] ?? 'public/essai/maison';

// Tirage reproductible (graine fixe), loi normale par Box-Muller.
let seed = 7;
const rand = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const normal = (sigma) => {
    const u = Math.max(rand(), 1e-12);
    return sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
};
const uniform = (a, b) => a + (b - a) * rand();
const clamp01 = v => Math.min(1, Math.max(0, v));

const splats = [];  // [x, y, z, nx, ny, nz, r, g, b, espacement] en repère moteur (Y en haut)

const add = (x, y, z, n, c, spacing) => {
    const shade = normal(0.025);
    const k = normal(0.0015);
    splats.push([
        x + n[0] * k, y + n[1] * k, z + n[2] * k,
        n[0], n[1], n[2],
        clamp01(c[0] + shade + normal(0.012)),
        clamp01(c[1] + shade + normal(0.012)),
        clamp01(c[2] + shade + normal(0.012)),
        spacing
    ]);
};

// Grille légèrement désordonnée sur [u0, u1] × [v0, v1].
const grid = (u0, u1, v0, v1, d, visit) => {
    for (let v = v0 + d / 2; v < v1; v += d) {
        for (let u = u0 + d / 2; u < u1; u += d) {
            visit(u + uniform(-d * 0.3, d * 0.3), v + uniform(-d * 0.3, d * 0.3));
        }
    }
};

const W = 8.0, D = 6.0, H = 2.6, T = 0.25, d = 0.035;
const ground = (u, v) => -0.05 + 0.03 * u + 0.02 * Math.sin(v * 0.6);

// Terrain en pente douce, hors emprise de la maison et du trottoir, et
// allée de gravier.
const SIDEWALK = 1.0;
grid(-11, 11, -9, 9, 0.07, (u, v) => {
    if (Math.abs(u) < W / 2 + T + SIDEWALK && Math.abs(v) < D / 2 + T + SIDEWALK) return;
    const path = Math.abs(u - 1.0) < 0.9 && v > 3.2;
    const c = path ? [0.62, 0.6, 0.56] : [0.33 + 0.05 * Math.sin(u * 1.3 + v), 0.45 + 0.06 * Math.cos(v * 0.9), 0.22];
    add(u, ground(u, v), v, [0, 1, 0], c, 0.07);
});

// Trottoir plat autour de la maison : le pied de façade est à y = 0.
grid(-W / 2 - T - SIDEWALK, W / 2 + T + SIDEWALK, -D / 2 - T - SIDEWALK, D / 2 + T + SIDEWALK, 0.04, (u, v) => {
    if (Math.abs(u) < W / 2 + T && Math.abs(v) < D / 2 + T) return;
    add(u, 0, v, [0, 1, 0], [0.6, 0.6, 0.58], 0.04);
});

// Dalle intérieure carrelée : creux de 18 mm près de (1,5 ; 0,5), bosse de 8 mm.
grid(-W / 2, W / 2, -D / 2, D / 2, d, (u, v) => {
    const y = -0.018 * Math.exp(-(((u - 1.5) ** 2 + (v - 0.5) ** 2) / (2 * 0.9 ** 2))) +
        0.008 * Math.exp(-(((u + 2.2) ** 2 + (v + 1.2) ** 2) / (2 * 0.5 ** 2)));
    const joint = ((u * 100) % 60 + 60) % 60 < 1.2 || ((v * 100) % 60 + 60) % 60 < 1.2;
    add(u, y, v, [0, 1, 0], joint ? [0.55, 0.53, 0.5] : [0.8, 0.76, 0.68], d);
});

// Mur plan avec ouvertures [a0, a1, y0, y1].
const wall = (axis, pos, a0, a1, n, c, openings = []) => {
    grid(a0, a1, 0, H, d, (a, y) => {
        if (openings.some(([o0, o1, y0, y1]) => a > o0 && a < o1 && y > y0 && y < y1)) return;
        if (axis === 'z') add(a, y, pos, n, c, d);
        else add(pos, y, a, n, c, d);
    });
};

const ext = [0.86, 0.8, 0.68];
const inn = [0.93, 0.92, 0.9];
const door = [0.5, 1.5, 0, 2.1];
const win1 = [-3, -1.6, 0.9, 2.1];
const win2 = [-1.2, 0.8, 0.9, 2.1];

// Façade sud (z = +3) : porte et fenêtre. Nord : une fenêtre.
wall('z', D / 2 + T, -W / 2 - T, W / 2 + T, [0, 0, 1], ext, [door, win1]);
wall('z', D / 2, -W / 2, W / 2, [0, 0, -1], inn, [door, win1]);
wall('z', -D / 2 - T, -W / 2 - T, W / 2 + T, [0, 0, -1], ext, [[1.5, 3.0, 0.9, 2.1]]);
wall('z', -D / 2, -W / 2, W / 2, [0, 0, 1], inn, [[1.5, 3.0, 0.9, 2.1]]);
// Pignons est et ouest.
wall('x', W / 2 + T, -D / 2 - T, D / 2 + T, [1, 0, 0], ext, [win2]);
wall('x', W / 2, -D / 2, D / 2, [-1, 0, 0], inn, [win2]);
wall('x', -W / 2 - T, -D / 2 - T, D / 2 + T, [-1, 0, 0], ext);
wall('x', -W / 2, -D / 2, D / 2, [1, 0, 0], inn);
// Cloison à x = −0,5 avec une porte.
wall('x', -0.54, -D / 2, D / 2, [-1, 0, 0], inn, [[-0.4, 0.5, 0, 2.05]]);
wall('x', -0.46, -D / 2, D / 2, [1, 0, 0], inn, [[-0.4, 0.5, 0, 2.05]]);
// Tableaux de la porte d'entrée.
for (const [x, n] of [[0.5, [1, 0, 0]], [1.5, [-1, 0, 0]]]) {
    grid(D / 2, D / 2 + T, 0, 2.1, d, (z, y) => add(x, y, z, n, ext, d));
}

// Toit à deux pans, faîtage selon x, débord de 40 cm, pan sud un peu affaissé.
// Le dessus du pan passe par le haut des façades (y = H en z = ±(D/2 + T)) :
// l'égout est l'arête façade / toit, à 2,60 m.
const ridge = H + 1.5;
const half = D / 2 + T + 0.4;
const k = (ridge - H) / (D / 2 + T);
const slopeLen = Math.hypot(half, k * half);
for (const sgn of [1, -1]) {
    const nl = Math.hypot(1, k);
    const nrm = [0, 1 / nl, sgn * k / nl];
    grid(-W / 2 - T - 0.4, W / 2 + T + 0.4, 0, slopeLen, d, (a, s) => {
        const t = s / slopeLen;
        const z = half * (1 - t);
        let y = H + k * (D / 2 + T - z);
        if (sgn === 1) y -= 0.035 * Math.sin(Math.PI * t) * Math.exp(-((a - 0.5) ** 2) / (2 * 2.5 ** 2));
        y += 0.006 * Math.sin(a * 2 * Math.PI / 0.22);
        add(a, y, sgn * z, nrm, [0.66 + 0.06 * Math.sin(a * 2 * Math.PI / 0.22), 0.36, 0.26], d);
    });
}
// Pignons triangulaires.
for (const [sx, nx] of [[W / 2 + T, 1], [-W / 2 - T, -1]]) {
    grid(-D / 2 - T, D / 2 + T, H, ridge, d, (z, y) => {
        if (y < H + (ridge - H) * (1 - Math.abs(z) / (D / 2 + T))) add(sx, y, z, [nx, 0, 0], ext, d);
    });
}

// Plafond plat du séjour à 2,50 m (pièce ouest, jusqu'à la cloison).
const CEILING = 2.5;
grid(-W / 2, -0.54, -D / 2, D / 2, d, (u, v) => add(u, CEILING, v, [0, -1, 0], [0.95, 0.95, 0.94], d));

// Tas de gravier dehors, centré en (6,5 ; 5).
grid(4.6, 8.4, 3.1, 6.9, 0.04, (u, v) => {
    const h = 1.1 * Math.exp(-((u - 6.5) ** 2 + (v - 5.0) ** 2) / (2 * 0.75 ** 2));
    if (h <= 0.03) return;
    const dhx = -(u - 6.5) / 0.75 ** 2 * h;
    const dhz = -(v - 5.0) / 0.75 ** 2 * h;
    const l = Math.hypot(dhx, 1, dhz);
    add(u, ground(u, v) + h, v, [-dhx / l, 1 / l, -dhz / l], [0.58, 0.56, 0.52], 0.04);
});

// Table dans la pièce est : plateau à 75 cm et quatre pieds.
grid(1.2, 2.8, -2.0, -1.1, 0.03, (u, v) => add(u, 0.75, v, [0, 1, 0], [0.45, 0.3, 0.18], 0.03));
for (const [lx, lz] of [[1.25, -1.95], [2.75, -1.95], [1.25, -1.15], [2.75, -1.15]]) {
    for (let y = 0.02; y < 0.75; y += 0.03) {
        for (const n of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]) {
            add(lx + 0.02 * n[0], y, lz + 0.02 * n[2], n, [0.4, 0.27, 0.16], 0.03);
        }
    }
}

// PLY binaire : repère du fichier (x, y, z) = (−x, −y, z) du moteur ; chaque
// splat est un disque aplati tourné vers sa normale.
const props = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
const n = splats.length;
const header = `ply\nformat binary_little_endian 1.0\nelement vertex ${n}\n${props.map(p => `property float ${p}\n`).join('')}end_header\n`;
const data = new Float32Array(n * props.length);
const SH0 = 0.28209479177387814;
splats.forEach(([x, y, z, nx0, ny0, nz0, r, g, b, spacing], i) => {
    const nx = -nx0, ny = -ny0, nz = nz0;
    // quaternion (w, x, y, z) qui amène l'axe z local sur la normale
    let q = [1 + nz, -ny, nx, 0];
    if (q[0] < 1e-6) q = [0, 1, 0, 0];
    const ql = Math.hypot(...q);
    const sigma = spacing * 0.62;
    data.set([
        -x, -y, z,
        (r - 0.5) / SH0, (g - 0.5) / SH0, (b - 0.5) / SH0,
        4.0,
        Math.log(sigma), Math.log(sigma), Math.log(0.004),
        q[0] / ql, q[1] / ql, q[2] / ql, q[3] / ql
    ], i * props.length);
});

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'scene.ply'), Buffer.concat([Buffer.from(header), Buffer.from(data.buffer)]));
const settings = camera => `${JSON.stringify({
    version: 2,
    tonemapping: 'none',
    highPrecisionRendering: false,
    background: { color: [0.74, 0.82, 0.9] },
    postEffectSettings: {
        sharpness: { enabled: false, amount: 0 },
        bloom: { enabled: false, intensity: 1, blurLevel: 2 },
        grading: { enabled: false, brightness: 0, contrast: 1, saturation: 1, tint: [1, 1, 1] },
        vignette: { enabled: false, intensity: 0.5, inner: 0.3, outer: 0.75, curvature: 1 },
        fringing: { enabled: false, intensity: 0.5 }
    },
    animTracks: [],
    cameras: [{ initial: camera }],
    annotations: [],
    startMode: 'default'
}, null, 2)}\n`;
writeFileSync(join(out, 'settings.json'), settings({ position: [9.5, 5.5, 11.5], target: [0.5, 1.2, 0], fov: 55 }));
// Depuis le séjour, dans l'angle nord-est, vers le sud-ouest : sol, plafond,
// mur ouest, mur sud et sa fenêtre.
writeFileSync(join(out, 'sejour.json'), settings({ position: [-1.0, 1.6, -2.4], target: [-3.2, 1.0, 1.6], fov: 75 }));
console.log(`${n} splats, ${(data.byteLength / 1e6).toFixed(1)} Mo -> ${out}/scene.ply`);
