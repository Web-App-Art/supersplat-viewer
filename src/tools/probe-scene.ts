// ARTLIGHT (outils v2, lot B) : la surface d'en face dans la scène.
//
// « Hauteur » et « Mur à mur » sondent le nuage depuis le point cliqué
// (probe.ts, pur). Les centres viennent du modèle affiché ; sur un modèle
// LOD, la mesure trouvée est refaite sur le niveau le plus fin chargé autour
// du trajet (tool-utils, loadFinestCenters), comme la planéité.

import { BoundingBox, Vec3 } from 'playcanvas';

import { displayedLodInBox, getSplatCenters, loadFinestCenters } from '../tool-utils';
import type { Global } from '../types';
import type { P3 } from './geometry';
import { centersToWorld, probe, PROBE_DEFAULTS } from './probe';
import type { ProbeResult } from './probe';

// Distance sondée : au-delà, une pièce n'a plus de « mur d'en face ».
const PROBE_REACH = 25;
// Sur un modèle LOD, le niveau fin n'est chargé que sur ce trajet au plus.
const FINEST_REACH = 12;
const FINEST_MARGIN = 0.15;

type SceneProbe = {
    status: 'ok';
    result: ProbeResult;
    dir: Vec3;
    lod: 'finest' | 'displayed' | 'plain';
} | {
    status: 'none' | 'no-data';
};

const toP3 = (v: Vec3): P3 => [v.x, v.y, v.z];

// Boîte du monde qui contient les trajets origin → origin + dir·reach.
const segmentsBox = (origin: Vec3, dirs: Vec3[], reach: number, pad: number) => {
    const min: P3 = [origin.x, origin.y, origin.z];
    const max: P3 = [origin.x, origin.y, origin.z];
    for (const d of dirs) {
        const e = [origin.x + d.x * reach, origin.y + d.y * reach, origin.z + d.z * reach];
        for (let k = 0; k < 3; k++) {
            min[k] = Math.min(min[k], e[k]);
            max[k] = Math.max(max[k], e[k]);
        }
    }
    for (let k = 0; k < 3; k++) {
        min[k] -= pad;
        max[k] += pad;
    }
    return { min, max };
};

const toBoundingBox = (b: { min: P3, max: P3 }) => {
    const center = new Vec3((b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2);
    const half = new Vec3((b.max[0] - b.min[0]) / 2, (b.max[1] - b.min[1]) / 2, (b.max[2] - b.min[2]) / 2);
    return new BoundingBox(center, half);
};

// La plus proche des surfaces d'en face, le long des directions données.
const nearest = (centers: Float32Array, origin: Vec3, dirs: Vec3[]) => {
    let best: { result: ProbeResult, dir: Vec3 } | null = null;
    for (const dir of dirs) {
        const r = probe(centers, toP3(origin), toP3(dir), { maxDistance: PROBE_REACH });
        if (r && (!best || r.distance < best.result.distance)) best = { result: r, dir };
    }
    return best;
};

// `onLoading` : appelé quand le niveau fin d'un modèle LOD doit être chargé.
const probeScene = async (
    global: Global,
    origin: Vec3,
    dirs: Vec3[],
    cancelled: () => boolean,
    onLoading?: () => void
): Promise<SceneProbe> => {
    const info = getSplatCenters(global);
    if (!info) return { status: 'no-data' };
    const pad = PROBE_DEFAULTS.radius + 0.05;
    const world = centersToWorld(info.centers, info.worldMatrix, segmentsBox(origin, dirs, PROBE_REACH, pad));
    const found = nearest(world, origin, dirs);
    if (!info.lod) return found ? { status: 'ok', ...found, lod: 'plain' } : { status: 'none' };

    // Modèle LOD : le niveau fin sur le trajet trouvé (ou, faute de mieux,
    // sur les premiers mètres de chaque direction).
    const reach = found ? Math.min(FINEST_REACH, found.result.to + 0.5) : FINEST_REACH;
    const finestDirs = found ? [found.dir] : dirs;
    const box = toBoundingBox(segmentsBox(origin, finestDirs, reach, pad + FINEST_MARGIN));
    const usage = displayedLodInBox(global, box) ?? info.lod;
    if (usage.max === 0) return found ? { status: 'ok', ...found, lod: 'finest' } : { status: 'none' };

    onLoading?.();
    const finest = await loadFinestCenters(global, box, usage.min, cancelled).catch(() => ({ status: 'failed' as const }));
    if (cancelled()) return { status: 'none' };
    if (finest.status !== 'ok') return found ? { status: 'ok', ...found, lod: 'displayed' } : { status: 'none' };
    const fine = centersToWorld(finest.data.centers, finest.data.worldMatrix);
    const again = nearest(fine, origin, finestDirs);
    if (again) return { status: 'ok', ...again, lod: finest.data.lod?.min === 0 ? 'finest' : 'displayed' };
    return found ? { status: 'ok', ...found, lod: 'displayed' } : { status: 'none' };
};

export { probeScene };
export type { SceneProbe };
