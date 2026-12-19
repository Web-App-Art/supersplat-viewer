// ARTLIGHT (outils v2, lot B) : géométrie pure des outils, sans moteur.
//
// Points et vecteurs en tableaux [x, y, z] : ce module est lu par les bancs
// (node --test) et par les outils, sans dépendre de PlayCanvas.
// Voir docs/outils-v2.md, §1.2 et §3.

export type P3 = [number, number, number];

// Plan n·p + d = 0, normale unitaire.
export interface Plane {
    n: P3;
    d: number;
}

// Droite p + t·dir, direction unitaire.
export interface Line {
    p: P3;
    dir: P3;
}

export const add = (a: P3, b: P3): P3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: P3, b: P3): P3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: P3, s: number): P3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: P3, b: P3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: P3, b: P3): P3 => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
];
export const length = (a: P3): number => Math.hypot(a[0], a[1], a[2]);
export const distance = (a: P3, b: P3): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

export const normalize = (a: P3): P3 | null => {
    const l = length(a);
    return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : null;
};

// Valeurs et vecteurs propres d'une matrice symétrique 3 × 3 (Jacobi).
// Rend les valeurs dans l'ordre croissant, avec leurs vecteurs.
export const eigenSymmetric3 = (m: number[][]): { values: number[], vectors: P3[] } => {
    const a = m.map(r => r.slice());
    const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    for (let sweep = 0; sweep < 32; sweep++) {
        const off = Math.abs(a[0][1]) + Math.abs(a[0][2]) + Math.abs(a[1][2]);
        if (off < 1e-18) break;
        for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
            if (Math.abs(a[p][q]) < 1e-30) continue;
            const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
            const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
            const c = 1 / Math.sqrt(t * t + 1);
            const s = t * c;
            for (let k = 0; k < 3; k++) {
                const akp = a[k][p], akq = a[k][q];
                a[k][p] = c * akp - s * akq;
                a[k][q] = s * akp + c * akq;
            }
            for (let k = 0; k < 3; k++) {
                const apk = a[p][k], aqk = a[q][k];
                a[p][k] = c * apk - s * aqk;
                a[q][k] = s * apk + c * aqk;
            }
            for (let k = 0; k < 3; k++) {
                const vkp = v[k][p], vkq = v[k][q];
                v[k][p] = c * vkp - s * vkq;
                v[k][q] = s * vkp + c * vkq;
            }
        }
    }
    const order = [0, 1, 2].sort((i, j) => a[i][i] - a[j][j]);
    return {
        values: order.map(i => a[i][i]),
        vectors: order.map(i => [v[0][i], v[1][i], v[2][i]] as P3)
    };
};

export interface PlaneFit extends Plane {
    centroid: P3;
    rms: number;
}

// Plan des moindres carrés (plus petite valeur propre de la covariance).
// `indices` restreint l'ajustement à une partie des points.
export const fitPlane = (points: P3[], indices?: number[]): PlaneFit | null => {
    const idx = indices ?? points.map((_, i) => i);
    const n = idx.length;
    if (n < 3) return null;
    let cx = 0, cy = 0, cz = 0;
    for (const i of idx) {
        cx += points[i][0];
        cy += points[i][1];
        cz += points[i][2];
    }
    cx /= n;
    cy /= n;
    cz /= n;
    let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
    for (const i of idx) {
        const x = points[i][0] - cx, y = points[i][1] - cy, z = points[i][2] - cz;
        xx += x * x; xy += x * y; xz += x * z;
        yy += y * y; yz += y * z; zz += z * z;
    }
    const { values, vectors } = eigenSymmetric3([[xx, xy, xz], [xy, yy, yz], [xz, yz, zz]]);
    const normal = normalize(vectors[0]);
    if (!normal || values[1] <= 1e-18) return null;
    const centroid: P3 = [cx, cy, cz];
    return { n: normal, d: -dot(normal, centroid), centroid, rms: Math.sqrt(Math.max(0, values[0]) / n) };
};

export const planeFromPoints = (a: P3, b: P3, c: P3): Plane | null => {
    const n = normalize(cross(sub(b, a), sub(c, a)));
    return n ? { n, d: -dot(n, a) } : null;
};

export const signedDistance = (plane: Plane, p: P3): number => dot(plane.n, p) + plane.d;

// Angle entre deux directions, en degrés, sans tenir compte du sens (0 à 90°).
export const lineAngle = (a: P3, b: P3): number => {
    const c = Math.abs(dot(a, b)) / Math.max(1e-12, length(a) * length(b));
    return Math.acos(Math.min(1, c)) * 180 / Math.PI;
};

// Angle entre deux vecteurs, en degrés (0 à 180°).
export const vectorAngle = (a: P3, b: P3): number => {
    const c = dot(a, b) / Math.max(1e-12, length(a) * length(b));
    return Math.acos(Math.max(-1, Math.min(1, c))) * 180 / Math.PI;
};

// Droite commune à deux plans, null s'ils sont parallèles.
export const intersectPlanes2 = (a: Plane, b: Plane): Line | null => {
    const dir = cross(a.n, b.n);
    const l2 = dot(dir, dir);
    if (l2 < 1e-10) return null;
    // Point de la droite le plus proche de l'origine.
    const p = scale(add(scale(cross(b.n, dir), -a.d), scale(cross(dir, a.n), -b.d)), 1 / l2);
    return { p, dir: scale(dir, 1 / Math.sqrt(l2)) };
};

export const det3 = (a: P3, b: P3, c: P3): number => dot(a, cross(b, c));

// Point commun à trois plans, null si leurs normales sont presque coplanaires.
export const intersectPlanes3 = (a: Plane, b: Plane, c: Plane, minDet = 1e-6): P3 | null => {
    const det = det3(a.n, b.n, c.n);
    if (Math.abs(det) < minDet) return null;
    const p = add(add(scale(cross(b.n, c.n), -a.d), scale(cross(c.n, a.n), -b.d)), scale(cross(a.n, b.n), -c.d));
    return scale(p, 1 / det);
};

// Projeté d'un point sur une droite, et son abscisse.
export const projectOnLine = (line: Line, p: P3): { point: P3, t: number } => {
    const t = dot(sub(p, line.p), line.dir);
    return { point: add(line.p, scale(line.dir, t)), t };
};

export const distanceToLine = (line: Line, p: P3): number => distance(p, projectOnLine(line, p).point);

// Point de la droite `line` le plus proche du rayon (origine, direction
// unitaire). Sert à la contrainte « d'aplomb » : la verticale du point
// précédent, au plus près du rayon du curseur. null si parallèles.
export const closestOnLineToRay = (line: Line, origin: P3, dir: P3): P3 | null => {
    const w = sub(line.p, origin);
    const a = dot(line.dir, line.dir);
    const b = dot(line.dir, dir);
    const c = dot(dir, dir);
    const d = dot(line.dir, w);
    const e = dot(dir, w);
    const den = a * c - b * b;
    if (Math.abs(den) < 1e-12) return null;
    const s = (b * e - c * d) / den;
    return add(line.p, scale(line.dir, s));
};

// Intersection d'un rayon et d'un plan (t ≥ 0), null sinon.
export const rayPlane = (origin: P3, dir: P3, plane: Plane): P3 | null => {
    const den = dot(plane.n, dir);
    if (Math.abs(den) < 1e-12) return null;
    const t = -(dot(plane.n, origin) + plane.d) / den;
    return t >= 0 ? add(origin, scale(dir, t)) : null;
};

// Composante d'un vecteur perpendiculaire à `up` (unitaire), normalisée.
export const horizontal = (v: P3, up: P3): P3 | null => normalize(sub(v, scale(up, dot(v, up))));
