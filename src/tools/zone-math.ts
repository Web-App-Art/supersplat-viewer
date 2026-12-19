// ARTLIGHT (outils v2, lot D) : calculs purs d'une zone, sans moteur.
//
// - surface d'un contour sur son plan moyen, périmètre, côtés, surface vue
//   de dessus, pente et sens de la pente, ouvertures retirées ;
// - cubature d'un contour au-dessus et en dessous d'un plan de référence :
//   « sol autour » (plan ajusté dans une couronne autour du contour), trois
//   points, ou une altitude.
//
// Points en tableaux [x, y, z], repère du moteur ; `up` est la verticale de
// la scène (unitaire). Lu par les bancs (node --test) et par les outils.
// Voir docs/outils-v2.md, §5.1 et §5.2.

import { cross, dot, fitPlane, horizontal, length, normalize, planeFromPoints, scale, signedDistance, sub } from './geometry.ts';
import type { P3, Plane, PlaneFit } from './geometry.ts';

type P2 = [number, number];

// ── Surface ──

// Normale de Newell : deux fois l'aire vectorielle du contour (fermé).
const newell = (pts: P3[]): P3 => {
    let x = 0, y = 0, z = 0;
    for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        x += (a[1] - b[1]) * (a[2] + b[2]);
        y += (a[2] - b[2]) * (a[0] + b[0]);
        z += (a[0] - b[0]) * (a[1] + b[1]);
    }
    return [x, y, z];
};

// Surface sur le plan moyen du contour (celui de la normale de Newell).
const aire = (pts: P3[]): number => (pts.length < 3 ? 0 : length(newell(pts)) / 2);

// Surface vue de dessus : projection sur le plan horizontal.
const aireVueDessus = (pts: P3[], up: P3): number => (pts.length < 3 ? 0 : Math.abs(dot(newell(pts), up)) / 2);

const longueursCotes = (pts: P3[], ferme = true): number[] => {
    const out: number[] = [];
    const n = ferme && pts.length >= 3 ? pts.length : pts.length - 1;
    for (let i = 0; i < n; i++) {
        const a = pts[i], b = pts[(i + 1) % pts.length];
        out.push(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]));
    }
    return out;
};

const perimetre = (pts: P3[], ferme = true): number => longueursCotes(pts, ferme).reduce((s, l) => s + l, 0);

const centroide = (pts: P3[]): P3 => {
    const c: P3 = [0, 0, 0];
    for (const p of pts) {
        c[0] += p[0] / pts.length;
        c[1] += p[1] / pts.length;
        c[2] += p[2] / pts.length;
    }
    return c;
};

// Plan tourné vers le haut (vers l'observateur pour une zone verticale :
// on garde alors le sens de la normale de Newell).
const orienterVersLeHaut = <T extends Plane>(plane: T, up: P3): T => {
    if (dot(plane.n, up) >= -1e-9) return plane;
    return { ...plane, n: scale(plane.n, -1) as P3, d: -plane.d };
};

// Plan moyen du contour : normale de Newell, passant par le centre.
const planZone = (pts: P3[], up: P3): Plane | null => {
    if (pts.length < 3) return null;
    const n = normalize(newell(pts));
    if (!n) return null;
    const c = centroide(pts);
    return orienterVersLeHaut({ n, d: -dot(n, c) }, up);
};

type Pente = {
    angle: number;          // radians, par rapport à l'horizontale
    ratio: number;          // tangente (0,02 = 2 %)
    sens: P3 | null;        // vers le bas de la pente, horizontal ; null si à plat
};

// Pente du plan moyen d'une zone ; null pour une zone plus raide que
// `maxAngle` (un mur : la pente n'y a pas de sens).
const penteZone = (pts: P3[], up: P3, maxAngle = Math.PI / 3): Pente | null => {
    const plan = planZone(pts, up);
    if (!plan) return null;
    const cos = Math.min(1, Math.abs(dot(plan.n, up)));
    if (cos < Math.cos(maxAngle)) return null;
    const sin = Math.sqrt(1 - cos * cos);
    const ratio = sin / Math.max(cos, 1e-9);
    // La composante horizontale d'une normale tournée vers le haut va vers
    // le bas de la pente.
    const sens = ratio > 1e-4 ? horizontal(plan.n, up) : null;
    return { angle: Math.atan(ratio), ratio, sens };
};

// Surface d'une ouverture, projetée sur le plan de la zone.
const aireOuverture = (ouverture: P3[], normaleZone: P3): number => (ouverture.length < 3 ? 0 : Math.abs(dot(newell(ouverture), normaleZone)) / 2);

const aireNette = (pts: P3[], ouvertures: P3[][], up: P3): number => {
    const plan = planZone(pts, up);
    const brute = aire(pts);
    if (!plan) return brute;
    return Math.max(0, brute - ouvertures.reduce((s, o) => s + aireOuverture(o, plan.n), 0));
};

// ── Repère d'un plan ──

type Repere = { o: P3; n: P3; u: P3; v: P3 };

// u horizontal quand c'est possible (le long des courbes de niveau).
const repere = (plane: Plane, o: P3, up: P3): Repere => {
    let u = normalize(cross(up, plane.n));
    if (!u) {
        const autre: P3 = Math.abs(plane.n[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1];
        u = normalize(cross(autre, plane.n)) as P3;
    }
    const v = cross(plane.n, u);
    // o ramené sur le plan
    const origine = sub(o, scale(plane.n, signedDistance(plane, o)));
    return { o: origine, n: plane.n, u, v };
};

const vers2D = (r: Repere, p: P3): P2 => {
    const d = sub(p, r.o);
    return [dot(d, r.u), dot(d, r.v)];
};

// Point dans un polygone (règle pair-impair).
const dansPolygone = (x: number, y: number, poly: P2[]): boolean => {
    let dedans = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const [xi, yi] = poly[i];
        const [xj, yj] = poly[j];
        if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) dedans = !dedans;
    }
    return dedans;
};

const distanceAuBord = (x: number, y: number, poly: P2[]): number => {
    let best = Infinity;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const [ax, ay] = poly[j];
        const [bx, by] = poly[i];
        const dx = bx - ax, dy = by - ay;
        const l2 = dx * dx + dy * dy;
        const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
        best = Math.min(best, Math.hypot(x - ax - t * dx, y - ay - t * dy));
    }
    return best;
};

const aire2D = (poly: P2[]): number => {
    let s = 0;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) s += poly[j][0] * poly[i][1] - poly[i][0] * poly[j][1];
    return Math.abs(s) / 2;
};

const boite2D = (poly: P2[]) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of poly) {
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, x);
        y1 = Math.max(y1, y);
    }
    return { x0, y0, x1, y1 };
};

// ── Plan de référence ──

type ModeReference = 'sol' | 'points' | 'altitude';

type OptionsSol = {
    couronne?: number;      // largeur de la bande autour du contour, en m
    hauteurMax?: number;    // un point à plus de cette distance du plan des sommets est ignoré (mur, toit)
    maxPoints?: number;     // échantillon gardé dans la couronne
    iterations?: number;
};

type PlanSol = PlaneFit & { points: number; ecartType: number };

// Sol autour : plan ajusté sur les points de la scène dans une couronne
// autour du contour, en écartant à chaque passe les points hauts (herbe,
// objets, bord du tas) puis les points très bas. null si la couronne est
// presque vide.
const planSolAutour = (positions: ArrayLike<number>, contour: P3[], up: P3, options: OptionsSol = {}): PlanSol | null => {
    const couronne = options.couronne ?? 0.3;
    const hauteurMax = options.hauteurMax ?? 1;
    const maxPoints = options.maxPoints ?? 20000;
    const iterations = options.iterations ?? 5;
    if (contour.length < 3) return null;

    // Plan des sommets : ils sont posés au pied de ce qu'on cube.
    const initial = orienterVersLeHaut(fitPlane(contour) ?? { n: up, d: -dot(up, centroide(contour)) }, up);
    const r = repere(initial, centroide(contour), up);
    const poly = contour.map(p => vers2D(r, p));
    const { x0, y0, x1, y1 } = boite2D(poly);

    const candidats: P3[] = [];
    const n = Math.floor(positions.length / 3);
    for (let i = 0; i < n; i++) {
        const p: P3 = [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]];
        const h = signedDistance(initial, p);
        if (Math.abs(h) > hauteurMax) continue;
        const [x, y] = vers2D(r, p);
        if (x < x0 - couronne || x > x1 + couronne || y < y0 - couronne || y > y1 + couronne) continue;
        if (dansPolygone(x, y, poly) || distanceAuBord(x, y, poly) > couronne) continue;
        candidats.push(p);
    }
    let pts = candidats;
    if (pts.length > maxPoints) {
        const pas = pts.length / maxPoints;
        pts = Array.from({ length: maxPoints }, (_, k) => candidats[Math.floor(k * pas)]);
    }
    if (pts.length < 30) return null;

    let idx = pts.map((_, i) => i);
    let fit: PlaneFit | null = null;
    for (let it = 0; it < iterations; it++) {
        const f = fitPlane(pts, idx);
        if (!f) break;
        const courant = orienterVersLeHaut(f, up);
        fit = courant;
        const res = pts.map(p => signedDistance(courant, p));
        const sigma = Math.sqrt(idx.reduce((s, i) => s + res[i] * res[i], 0) / idx.length);
        const haut = Math.max(2 * sigma, 0.01);
        const bas = Math.max(3 * sigma, 0.02);
        const suivant = pts.map((_, i) => i).filter(i => res[i] <= haut && res[i] >= -bas);
        if (suivant.length < 30 || suivant.length === idx.length) {
            if (suivant.length >= 30) idx = suivant;
            break;
        }
        idx = suivant;
    }
    if (!fit) return null;
    const final = orienterVersLeHaut(fitPlane(pts, idx) ?? fit, up);
    const ecartType = Math.sqrt(idx.reduce((s, i) => s + signedDistance(final, pts[i]) ** 2, 0) / idx.length);
    return { ...final, points: idx.length, ecartType };
};

const planTroisPoints = (a: P3, b: P3, c: P3, up: P3): Plane | null => {
    const p = planeFromPoints(a, b, c);
    return p ? orienterVersLeHaut(p, up) : null;
};

// Plan horizontal à une hauteur donnée le long de `up`.
const planAltitude = (altitude: number, up: P3): Plane => ({ n: up, d: -altitude });

// ── Cubature ──

type OptionsCubature = {
    cible?: number;         // points visés par cellule
    celluleMin?: number;    // m
    celluleMax?: number;    // m
    rogne?: number;         // part des points écartée en haut et en bas de chaque colonne
};

type ResultatCubature = {
    dessus: number;         // m³ au-dessus du plan (tas, remblai)
    dessous: number;        // m³ en dessous (creux, fosse)
    hauteurMax: number;     // m, au-dessus du plan
    profondeurMax: number;  // m, en dessous
    surface: number;        // m², contour projeté sur le plan
    cellule: number;        // côté d'une cellule, m
    cellules: number;       // cellules dans le contour
    vides: number;          // part des cellules sans point, avant comblement
    restes: number;         // part encore vide après comblement (comptée à 0)
    points: number;         // points lus dans le contour
};

// Volume entre le relevé et le plan de référence, dans le contour : grille
// dans le plan, hauteur de chaque cellule = moyenne des points de sa
// colonne, rognée de 10 % en haut et en bas (robuste aux flotteurs), trous
// entourés comblés par la moyenne des voisines.
//
// Pas le 90e centile de la spec : sur une pente, il prend le haut de chaque
// cellule et surestime un tas de 8 % (cône du banc) ; la moyenne d'une
// cellule en pente est la hauteur en son centre, et celle d'une cellule à
// cheval sur un bord de fosse en compte la juste part.
const cubature = (positions: ArrayLike<number>, contour: P3[], plane: Plane, up: P3, options: OptionsCubature = {}): ResultatCubature | null => {
    const cible = options.cible ?? 8;
    const cMin = options.celluleMin ?? 0.02;
    const cMax = options.celluleMax ?? 0.2;
    const rogne = options.rogne ?? 0.1;
    if (contour.length < 3) return null;

    const r = repere(plane, centroide(contour), up);
    const poly = contour.map(p => vers2D(r, p));
    const surface = aire2D(poly);
    if (surface < 1e-6) return null;
    const { x0, y0, x1, y1 } = boite2D(poly);

    // Points du contour : (x, y, h) dans le repère du plan.
    const xs: number[] = [], ys: number[] = [], hs: number[] = [];
    const n = Math.floor(positions.length / 3);
    for (let i = 0; i < n; i++) {
        const p: P3 = [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]];
        const [x, y] = vers2D(r, p);
        if (x < x0 || x > x1 || y < y0 || y > y1 || !dansPolygone(x, y, poly)) continue;
        xs.push(x);
        ys.push(y);
        hs.push(signedDistance(plane, p));
    }
    const k = xs.length;
    if (k === 0) return null;

    const cell = Math.min(cMax, Math.max(cMin, Math.sqrt(cible * surface / k)));
    const nx = Math.max(1, Math.ceil((x1 - x0) / cell));
    const ny = Math.max(1, Math.ceil((y1 - y0) / cell));
    const total = nx * ny;

    // Cellules dont le centre est dans le contour.
    const dedans = new Uint8Array(total);
    let cellules = 0;
    for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
            if (dansPolygone(x0 + (i + 0.5) * cell, y0 + (j + 0.5) * cell, poly)) {
                dedans[j * nx + i] = 1;
                cellules++;
            }
        }
    }
    if (cellules === 0) return null;

    // Tri par cellule (comptage), puis centile de chaque colonne.
    const indexCellule = new Int32Array(k);
    const compte = new Int32Array(total + 1);
    for (let q = 0; q < k; q++) {
        const i = Math.min(nx - 1, Math.floor((xs[q] - x0) / cell));
        const j = Math.min(ny - 1, Math.floor((ys[q] - y0) / cell));
        indexCellule[q] = j * nx + i;
        compte[j * nx + i + 1]++;
    }
    for (let c = 0; c < total; c++) compte[c + 1] += compte[c];
    const rang = compte.slice();
    const tri = new Float64Array(k);
    for (let q = 0; q < k; q++) tri[rang[indexCellule[q]]++] = hs[q];

    const hauteur = new Float64Array(total).fill(NaN);
    let vides = 0;
    for (let c = 0; c < total; c++) {
        if (!dedans[c]) continue;
        const a = compte[c], b = compte[c + 1];
        if (b === a) {
            vides++;
            continue;
        }
        const col = Array.from(tri.subarray(a, b)).sort((u, v) => u - v);
        const ote = Math.floor(col.length * rogne);
        let s = 0;
        for (let q = ote; q < col.length - ote; q++) s += col[q];
        hauteur[c] = s / (col.length - 2 * ote);
    }

    // Trous entourés : moyenne des voisines (au moins 4 sur 8), trois passes.
    for (let pass = 0; pass < 3; pass++) {
        const suite = hauteur.slice();
        let rempli = 0;
        for (let j = 0; j < ny; j++) {
            for (let i = 0; i < nx; i++) {
                const c = j * nx + i;
                if (!dedans[c] || !Number.isNaN(hauteur[c])) continue;
                let s = 0, m = 0;
                for (let dj = -1; dj <= 1; dj++) {
                    for (let di = -1; di <= 1; di++) {
                        if ((di || dj) && i + di >= 0 && i + di < nx && j + dj >= 0 && j + dj < ny) {
                            const h = hauteur[(j + dj) * nx + i + di];
                            if (!Number.isNaN(h)) {
                                s += h;
                                m++;
                            }
                        }
                    }
                }
                if (m >= 4) {
                    suite[c] = s / m;
                    rempli++;
                }
            }
        }
        hauteur.set(suite);
        if (!rempli) break;
    }

    // Une cellule vaut surface / cellules : les bords du contour sont
    // comptés à leur juste surface.
    const parCellule = surface / cellules;
    let dessus = 0, dessous = 0, hauteurMax = 0, profondeurMax = 0, restes = 0;
    for (let c = 0; c < total; c++) {
        if (!dedans[c]) continue;
        const h = hauteur[c];
        if (Number.isNaN(h)) {
            restes++;
            continue;
        }
        if (h > 0) {
            dessus += h * parCellule;
            hauteurMax = Math.max(hauteurMax, h);
        } else {
            dessous -= h * parCellule;
            profondeurMax = Math.max(profondeurMax, -h);
        }
    }
    return {
        dessus,
        dessous,
        hauteurMax,
        profondeurMax,
        surface,
        cellule: cell,
        cellules,
        vides: vides / cellules,
        restes: restes / cellules,
        points: k
    };
};

export {
    newell, aire, aireVueDessus, longueursCotes, perimetre, centroide, planZone, penteZone, aireOuverture, aireNette,
    repere, vers2D, dansPolygone, distanceAuBord, aire2D,
    planSolAutour, planTroisPoints, planAltitude, orienterVersLeHaut,
    cubature
};
export type { P2, Pente, Repere, ModeReference, OptionsSol, PlanSol, OptionsCubature, ResultatCubature };
