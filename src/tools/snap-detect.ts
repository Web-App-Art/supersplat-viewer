// ARTLIGHT (outils v2, lot B) : accrochage aux angles et aux arêtes, pur.
//
// Sur le voisinage du curseur (les points du monde d'un carré de pixels,
// Picker.pickPatch), on cherche jusqu'à quatre plans par RANSAC à graine
// fixe, puis :
//   - deux plans dont les normales font plus de 25° font une ARÊTE ;
//   - trois plans dont le déterminant des normales dépasse 0,2 font un ANGLE.
// Une arête n'est proposée que si les points des deux plans viennent la
// border, des deux côtés du point projeté : sinon c'est le prolongement d'un
// plan dans le vide. Le contrôle « à moins de 12 px du curseur » se fait à
// l'écran, dans aim.ts. Voir docs/outils-v2.md, §3.2.

import {
    distance, distanceToLine, fitPlane, intersectPlanes2, intersectPlanes3, lineAngle,
    planeFromPoints, projectOnLine, signedDistance
} from './geometry.ts';
import type { Line, P3, Plane } from './geometry.ts';

export interface SnapOptions {
    // Écart admis à un plan (m) : 1 cm + 0,5 % de la distance à la caméra.
    tolerance: number;
    draws?: number;
    seed?: number;
    minShare?: number;
    minPoints?: number;
    edgeAngle?: number;
    cornerDet?: number;
    maxPlanes?: number;
}

export interface DetectedPlane extends Plane {
    inliers: number[];
    centroid: P3;
}

export interface SnapFeatures {
    planes: DetectedPlane[];
    // Plan qui porte le point visé (le plus proche), s'il y en a un.
    surface: DetectedPlane | null;
    edge: { line: Line, point: P3, planes: [number, number] } | null;
    corner: { point: P3, planes: [number, number, number] } | null;
}

// En deçà, deux plans sont tenus pour parallèles (une marche, un terrain en
// pente douce au bord d'un trottoir).
const PARALLEL_DEG = 3;

export const SNAP_DEFAULTS = {
    draws: 128,
    seed: 1,
    minShare: 0.06,
    minPoints: 20,
    edgeAngle: 25,
    cornerDet: 0.2,
    maxPlanes: 4
};

export const snapTolerance = (cameraDistance: number) => 0.01 + 0.005 * cameraDistance;

// Tirage reproductible (mulberry32).
const rng = (seed: number) => {
    let s = seed | 0;
    return () => {
        s = (s + 0x6D2B79F5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};

const inliersOf = (points: P3[], pool: number[], plane: Plane, tol: number) => pool.filter(i => Math.abs(signedDistance(plane, points[i])) <= tol);

// Jusqu'à `maxPlanes` plans, chacun sur les points que les précédents
// n'ont pas pris.
export const detectPlanes = (points: P3[], options: SnapOptions): DetectedPlane[] => {
    const o = { ...SNAP_DEFAULTS, ...options };
    const random = rng(o.seed);
    const total = points.length;
    // Part exigée de ce qui RESTE à expliquer, pas du voisinage entier : sur
    // une vue large, le trottoir prend 80 % des points et un tableau de porte
    // de 25 cm (45 points sur 683, mesuré) passait sous une part du total.
    const needFor = (left: number) => Math.max(o.minPoints, Math.ceil(o.minShare * left));
    let need = needFor(total);
    const planes: DetectedPlane[] = [];
    let pool = points.map((_, i) => i);

    while (planes.length < o.maxPlanes && pool.length >= need) {
        need = needFor(pool.length);
        let best: Plane | null = null;
        let bestCount = 0;
        for (let k = 0; k < o.draws; k++) {
            const a = pool[Math.floor(random() * pool.length)];
            const b = pool[Math.floor(random() * pool.length)];
            const c = pool[Math.floor(random() * pool.length)];
            if (a === b || b === c || a === c) continue;
            const plane = planeFromPoints(points[a], points[b], points[c]);
            if (!plane) continue;
            // Un plan à peine incliné sur un plan déjà trouvé ne fait ni
            // arête ni angle avec lui : c'est un biais à travers deux faces
            // (le pied d'un mur et le sol), qui volerait la place d'une
            // vraie face. Un plan parallèle (une marche) reste admis.
            if (planes.some((q) => {
                const angle = lineAngle(q.n, plane.n);
                return angle > PARALLEL_DEG && angle <= o.edgeAngle;
            })) continue;
            let count = 0;
            for (const i of pool) if (Math.abs(signedDistance(plane, points[i])) <= o.tolerance) count++;
            if (count > bestCount) {
                bestCount = count;
                best = plane;
            }
        }
        if (!best || bestCount < need) break;

        // Affinage : moindres carrés sur les points du plan, deux fois.
        let inliers = inliersOf(points, pool, best, o.tolerance);
        let fit = fitPlane(points, inliers);
        for (let pass = 0; pass < 2 && fit; pass++) {
            inliers = inliersOf(points, pool, fit, o.tolerance);
            const next = fitPlane(points, inliers);
            if (!next) break;
            fit = next;
        }
        if (!fit || inliers.length < need) break;

        planes.push({ n: fit.n, d: fit.d, centroid: fit.centroid, inliers });
        const taken = new Set(inliers);
        pool = pool.filter(i => !taken.has(i));
    }

    // Près d'une arête, les points d'un plan tombent aussi dans la tolérance
    // de l'autre et tirent l'ajustement de quelques millimètres : chaque plan
    // est réajusté sur ses seuls points sans ambiguïté.
    if (planes.length > 1) {
        for (let pass = 0; pass < 2; pass++) {
            const refits = planes.map((plane, k) => {
                const own = points.map((_, i) => i).filter((i) => {
                    if (Math.abs(signedDistance(plane, points[i])) > o.tolerance) return false;
                    return planes.every((other, j) => j === k || Math.abs(signedDistance(other, points[i])) > o.tolerance);
                });
                const fit = own.length >= Math.min(need, 30) ? fitPlane(points, own) : null;
                return fit ? { n: fit.n, d: fit.d, centroid: fit.centroid, inliers: own } : plane;
            });
            planes.splice(0, planes.length, ...refits);
        }
    }
    return planes;
};

// Points d'un plan qui viennent près d'une droite : leur abscisse sur elle.
const nearLine = (points: P3[], plane: DetectedPlane, line: Line, band: number): number[] => {
    const ts: number[] = [];
    for (const i of plane.inliers) {
        if (distanceToLine(line, points[i]) <= band) ts.push(projectOnLine(line, points[i]).t);
    }
    return ts;
};

const MIN_BORDER_POINTS = 3;

export const detectSnapFeatures = (points: P3[], raw: P3, options: SnapOptions): SnapFeatures => {
    const o = { ...SNAP_DEFAULTS, ...options };
    const planes = detectPlanes(points, o);
    const band = Math.max(0.03, 3 * o.tolerance);
    const margin = Math.max(0.01, o.tolerance);

    let surface: DetectedPlane | null = null;
    for (const p of planes) {
        if (!surface || Math.abs(signedDistance(p, raw)) < Math.abs(signedDistance(surface, raw))) surface = p;
    }

    // Arêtes : paires de plans assez inclinés, bordées par leurs points.
    let edge: SnapFeatures['edge'] = null;
    let edgeDist = Infinity;
    for (let i = 0; i < planes.length; i++) {
        for (let j = i + 1; j < planes.length; j++) {
            if (lineAngle(planes[i].n, planes[j].n) <= o.edgeAngle) continue;
            const line = intersectPlanes2(planes[i], planes[j]);
            if (!line) continue;
            const { point, t } = projectOnLine(line, raw);
            const ti = nearLine(points, planes[i], line, band);
            const tj = nearLine(points, planes[j], line, band);
            if (ti.length < MIN_BORDER_POINTS || tj.length < MIN_BORDER_POINTS) continue;
            const all = ti.concat(tj);
            const before = all.some(v => v < t - margin);
            const after = all.some(v => v > t + margin);
            if (!before || !after) continue;
            const d = distance(point, raw);
            if (d < edgeDist) {
                edgeDist = d;
                edge = { line, point, planes: [i, j] };
            }
        }
    }

    // Angle : trois plans, chacun présent près du point commun. Avec un
    // quatrième plan (un terrain au bord du trottoir, une marche), on garde
    // le triplet dont l'angle est le plus proche du point visé.
    let corner: SnapFeatures['corner'] = null;
    let cornerDist = Infinity;
    const reach = Math.max(0.05, 3 * o.tolerance);
    // Une face vue de biais n'a que quelques points près de l'angle (mesuré :
    // un seul à moins de 11 cm pour le pignon vu en rasant) : on exige un
    // point au contact et trois dans le double du rayon.
    const near = (p: DetectedPlane, point: P3) => {
        let close = 0;
        let around = 0;
        for (const i of p.inliers) {
            const d = distance(points[i], point);
            if (d <= reach + band) close++;
            if (d <= 2 * (reach + band)) around++;
        }
        return close >= 1 && around >= MIN_BORDER_POINTS;
    };
    for (let a = 0; a < planes.length; a++) {
        for (let b = a + 1; b < planes.length; b++) {
            for (let c = b + 1; c < planes.length; c++) {
                const point = intersectPlanes3(planes[a], planes[b], planes[c], o.cornerDet);
                if (!point || !near(planes[a], point) || !near(planes[b], point) || !near(planes[c], point)) continue;
                const d = distance(point, raw);
                if (d < cornerDist) {
                    cornerDist = d;
                    corner = { point, planes: [a, b, c] };
                }
            }
        }
    }

    return { planes, surface, edge, corner };
};
