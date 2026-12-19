// ARTLIGHT (outils v2, lot B) : la surface d'en face, pure.
//
// « Hauteur » et « Mur à mur » partent d'un point cliqué et cherchent, le
// long d'une direction (la verticale, ou la normale du mur ramenée à
// l'horizontale), la première couche dense de centres de splats dans un
// cylindre de 6 cm de rayon. Même critère de couche que la planéité : une
// fenêtre de 2 cm qui porte assez de points (ici 30 % de la couche de départ,
// 4 au moins), à plus de 30 cm de la surface cliquée.
// Voir docs/outils-v2.md, §3.5.

import type { P3 } from './geometry.ts';

export interface ProbeOptions {
    radius?: number;
    minGap?: number;
    maxDistance?: number;
    window?: number;
    share?: number;
}

export interface ProbeResult {
    // Abscisses le long de la direction, depuis le point cliqué.
    from: number;
    to: number;
    distance: number;
    fromPoint: P3;
    toPoint: P3;
}

export const PROBE_DEFAULTS = {
    radius: 0.06,
    minGap: 0.3,
    maxDistance: 30,
    window: 0.02,
    share: 0.3
};

const median = (values: number[]) => {
    const s = values.slice().sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// Abscisses des centres qui tombent dans le cylindre (axe : origin + t·dir).
// `centers` : xyz entrelacés, déjà dans le repère du monde.
export const cylinderAbscissas = (centers: ArrayLike<number>, origin: P3, dir: P3, radius: number, tMin: number, tMax: number): number[] => {
    const out: number[] = [];
    const r2 = radius * radius;
    const [ox, oy, oz] = origin;
    const [dx, dy, dz] = dir;
    for (let i = 0; i + 2 < centers.length; i += 3) {
        const x = centers[i] - ox, y = centers[i + 1] - oy, z = centers[i + 2] - oz;
        const t = x * dx + y * dy + z * dz;
        if (t < tMin || t > tMax) continue;
        const px = x - t * dx, py = y - t * dy, pz = z - t * dz;
        if (px * px + py * py + pz * pz <= r2) out.push(t);
    }
    return out;
};

// Couche de départ (autour de t = 0) et couche d'en face, à partir des
// abscisses du cylindre. null sans couche d'en face.
export const findOppositeLayer = (ts: number[], options: ProbeOptions = {}): { from: number, to: number } | null => {
    const o = { ...PROBE_DEFAULTS, ...options };
    const start = ts.filter(t => Math.abs(t) <= 0.03);
    const from = start.length >= 4 ? median(start) : 0;
    const startCount = ts.filter(t => Math.abs(t - from) <= o.window / 2).length;
    const need = Math.max(4, Math.ceil(o.share * startCount));

    const ahead = ts.filter(t => t >= from + o.minGap).sort((a, b) => a - b);
    let m = 0;
    for (let i = 0; i < ahead.length; i++) {
        if (m < i) m = i;
        while (m + 1 < ahead.length && ahead[m + 1] <= ahead[i] + o.window) m++;
        if (m - i + 1 >= need) {
            // Position de la couche : médiane de la fenêtre, puis des points
            // à ± une demi-fenêtre de cette médiane (la fenêtre commence au
            // bord de la couche).
            const first = median(ahead.slice(i, m + 1));
            const layer = ahead.filter(t => Math.abs(t - first) <= o.window / 2 + 0.005);
            return { from, to: median(layer) };
        }
    }
    return null;
};

export const probe = (centers: ArrayLike<number>, origin: P3, dir: P3, options: ProbeOptions = {}): ProbeResult | null => {
    const o = { ...PROBE_DEFAULTS, ...options };
    const ts = cylinderAbscissas(centers, origin, dir, o.radius, -0.05, o.maxDistance);
    const layer = findOppositeLayer(ts, o);
    if (!layer) return null;
    const at = (t: number): P3 => [origin[0] + dir[0] * t, origin[1] + dir[1] * t, origin[2] + dir[2] * t];
    return { from: layer.from, to: layer.to, distance: layer.to - layer.from, fromPoint: at(layer.from), toPoint: at(layer.to) };
};

// Centres locaux → monde (matrice en colonnes, format PlayCanvas), limités à
// une boîte englobante du monde pour ne pas tout transformer.
export const centersToWorld = (local: Float32Array, matrix: ArrayLike<number>, box?: { min: P3, max: P3 }): Float32Array => {
    const m = matrix;
    const out = new Float32Array(local.length);
    let w = 0;
    for (let i = 0; i + 2 < local.length; i += 3) {
        const x = local[i], y = local[i + 1], z = local[i + 2];
        const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
        const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
        const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
        if (box && (wx < box.min[0] || wx > box.max[0] || wy < box.min[1] || wy > box.max[1] || wz < box.min[2] || wz > box.max[2])) continue;
        out[w++] = wx;
        out[w++] = wy;
        out[w++] = wz;
    }
    return out.subarray(0, w);
};
