// ARTLIGHT (maquette BIM sur la visite, lot A) : la pose d'une maquette.
//
// Une pose mène du repère du projet IFC (mètres, Z vers le haut, celui de la
// superposition une fois l'origine rajoutée) au repère SOURCE de la visite
// (celui du .lcc : X Est, Y Nord, Z haut, moins `coordinates.offset`). Douze
// nombres, matrice 3 × 4 par lignes : [r00 r01 r02 t0  r10 r11 r12 t1  r20 r21 r22 t2].
//
// Trois façons de l'obtenir, toutes pures (ni moteur ni DOM) :
// - par le géoréférencement de la maquette (IfcMapConversion + IfcProjectedCRS)
//   et celui de la visite (`coordinates`) : une grille de points passe par la
//   chaîne exacte (conversion de carte, proj4, géoïde), puis une similitude
//   plane et un plan en hauteur (le géoïde penche) sont ajustés. Même méthode que
//   `georef.calage_visite` du moteur, dont le banc reprend les valeurs ;
// - par trois points désignés deux fois (maquette, visite) : rotation autour
//   de la verticale et translation sur les deux premiers, le troisième contrôle ;
// - affinage sur les murs : rotation autour de la verticale et translation qui
//   collent les faces verticales de la maquette aux centres des splats proches.

import proj4 from 'proj4';

import { LONGLAT_DEF, projDefinition } from '../projections.ts';

type P3 = [number, number, number];

/** Matrice 3 × 4 par lignes (12 nombres), repère IFC → repère source de la visite. */
type Pose = number[];

/** Géoréférencement lu dans l'IFC (mètres ; voir `@repo/visualisateur-bim/superposition`). */
type GeorefMaquette = {
    crs: string;
    datumVertical: string | null;
    est: number;
    nord: number;
    hauteur: number;
    abscisseX: number;
    ordonneeX: number;
    echelle: number;
};

/** Repère de la visite (`coordinates` de settings.json). */
type RepereVisite = {
    epsg: number;
    offset: P3;
    heightRef: 'ellipsoid' | 'ngf';
};

/** Ce que l'écran et le CRM gardent d'une pose calculée. */
type ControlePose = {
    rotationDeg: number;        // rotation autour de la verticale, IFC → visite
    echelle: number;            // échelle horizontale ajustée
    ondulation: number | null;  // géoïde au centre (m), null sans passage NGF → ellipsoïde
    residu: number;             // plus grand écart de la pose aux points exacts (m)
    points: number;             // points comparés
};

type ResultatPose = { pose: Pose, controle: ControlePose } | { erreur: string };

/** Au-delà, la pose n'est pas proposée (5 mm). */
const RESIDU_MAX = 0.005;

const POSE_IDENTITE: Pose = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

const appliquer = (pose: Pose, p: P3): P3 => [
    pose[0] * p[0] + pose[1] * p[1] + pose[2] * p[2] + pose[3],
    pose[4] * p[0] + pose[5] * p[1] + pose[6] * p[2] + pose[7],
    pose[8] * p[0] + pose[9] * p[1] + pose[10] * p[2] + pose[11]
];

// Inverse d'une pose (repère source → IFC). null si elle est dégénérée.
const inverser = (pose: Pose): Pose | null => {
    const [a, b, c, , d, e, f, , g, h, i] = pose;
    const A = e * i - f * h;
    const B = f * g - d * i;
    const C = d * h - e * g;
    const det = a * A + b * B + c * C;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
    const r = [
        A / det, (c * h - b * i) / det, (b * f - c * e) / det,
        B / det, (a * i - c * g) / det, (c * d - a * f) / det,
        C / det, (b * g - a * h) / det, (a * e - b * d) / det
    ];
    const t = [pose[3], pose[7], pose[11]];
    return [
        r[0], r[1], r[2], -(r[0] * t[0] + r[1] * t[1] + r[2] * t[2]),
        r[3], r[4], r[5], -(r[3] * t[0] + r[4] * t[1] + r[5] * t[2]),
        r[6], r[7], r[8], -(r[6] * t[0] + r[7] * t[1] + r[8] * t[2])
    ];
};

// Douze nombres finis, sinon null (paramètre d'adresse, réponse d'un serveur).
const lirePose = (v: unknown): Pose | null => {
    const nombres = typeof v === 'string' ? v.split(/[,;\s]+/).filter(Boolean).map(Number) : v;
    if (!Array.isArray(nombres) || nombres.length !== 12) return null;
    if (!nombres.every(n => typeof n === 'number' && Number.isFinite(n))) return null;
    return inverser(nombres) ? [...nombres] : null;
};

// Code EPSG d'un nom de système IFC (« EPSG:2154 », « Lambert-93 », « CC43 », « UTM 32N »).
const epsgDuSysteme = (nom: string): number | null => {
    const code = /EPSG[:\s]+(\d{4,5})/i.exec(nom);
    if (code) return Number(code[1]);
    if (/lambert[\s-]*93/i.test(nom)) return 2154;
    const cc = /\bCC\s*(4[2-9]|50)\b/i.exec(nom);
    if (cc) return 3900 + Number(cc[1]);
    const utm = /UTM\D{0,12}(\d{1,2})\s*([NS])\b/i.exec(nom);
    if (utm) return (utm[2].toUpperCase() === 'N' ? 32600 : 32700) + Number(utm[1]);
    return null;
};

// Le datum vertical de la maquette est-il une altitude (NGF) plutôt qu'une hauteur ellipsoïdale ?
const altitudeOrthometrique = (datum: string | null): boolean => !datum || !/ellips|wgs\s*84|rgf93|etrs/i.test(datum);

// Similitude plane aux moindres carrés (rotation, échelle, translation) de `S`
// vers `T` : [a −b ; b a] s + c. Méthode de `georef.calage_visite` du moteur.
const similitude = (S: number[][], T: number[][]) => {
    const m = S.length;
    let sx = 0, sy = 0, tx = 0, ty = 0;
    for (let k = 0; k < m; k++) {
        sx += S[k][0]; sy += S[k][1]; tx += T[k][0]; ty += T[k][1];
    }
    sx /= m; sy /= m; tx /= m; ty /= m;
    let na = 0, nb = 0, den = 0;
    for (let k = 0; k < m; k++) {
        const ux = S[k][0] - sx, uy = S[k][1] - sy, vx = T[k][0] - tx, vy = T[k][1] - ty;
        na += ux * vx + uy * vy;
        nb += ux * vy - uy * vx;
        den += ux * ux + uy * uy;
    }
    const a = na / den, b = nb / den;
    return { a, b, cx: tx - (a * sx - b * sy), cy: ty - (b * sx + a * sy) };
};

// Système linéaire 3 × 3 (pivot de Gauss), null s'il est singulier.
const resoudre3 = (A: number[][], b: number[]): number[] | null => {
    const m = A.map((r, i) => [...r, b[i]]);
    for (let c = 0; c < 3; c++) {
        let p = c;
        for (let r = c + 1; r < 3; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
        if (Math.abs(m[p][c]) < 1e-12) return null;
        [m[c], m[p]] = [m[p], m[c]];
        for (let r = 0; r < 3; r++) {
            if (r === c) continue;
            const f = m[r][c] / m[c][c];
            for (let k = c; k < 4; k++) m[r][k] -= f * m[c][k];
        }
    }
    return [m[0][3] / m[0][0], m[1][3] / m[1][1], m[2][3] / m[2][2]];
};

// Plan h = p x + q y + d aux moindres carrés.
const planHauteur = (S: number[][], h: number[]): number[] | null => {
    const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const b = [0, 0, 0];
    for (let m = 0; m < S.length; m++) {
        const v = [S[m][0], S[m][1], 1];
        for (let i = 0; i < 3; i++) {
            b[i] += v[i] * h[m];
            for (let j = 0; j < 3; j++) A[i][j] += v[i] * v[j];
        }
    }
    return resoudre3(A, b);
};

type OptionsGeoref = {
    /** Ondulation du géoïde (m) en un point, null hors de la grille (RAF20, `geoid.ts`). */
    ondulation?: (lat: number, lon: number) => number | null;
    /** Centre de la grille dans le repère IFC (l'origine de la superposition). */
    centre?: [number, number];
    /** Demi-côté de la grille (m) : au moins la demi-diagonale de la maquette. */
    rayon?: number;
};

/**
 * Pose par le géoréférencement. Le résultat dit pourquoi il n'y en a pas
 * (système inconnu, hors de la grille du géoïde, résidu trop fort).
 *
 * @param {GeorefMaquette} georef - Géoréférencement de la maquette.
 * @param {RepereVisite} visite - Repère de la visite.
 * @param {OptionsGeoref} options - Géoïde, centre et taille de la grille.
 * @returns {ResultatPose} Pose et contrôle, ou la raison du refus.
 */
const poseParGeoref = (georef: GeorefMaquette, visite: RepereVisite, options: OptionsGeoref = {}): ResultatPose => {
    const epsgMaquette = epsgDuSysteme(georef.crs);
    if (epsgMaquette === null) return { erreur: `système de la maquette inconnu (${georef.crs})` };
    const defMaquette = projDefinition(epsgMaquette);
    if (!defMaquette) return { erreur: `système de la maquette non géré (EPSG:${epsgMaquette})` };
    const defVisite = projDefinition(visite.epsg);
    if (!defVisite) return { erreur: `système de la visite non géré (EPSG:${visite.epsg})` };

    const versLonLat = proj4(defMaquette, LONGLAT_DEF);
    const versVisite = proj4(LONGLAT_DEF, defVisite);
    const n = Math.hypot(georef.abscisseX, georef.ordonneeX) || 1;
    const ax = georef.abscisseX / n, bx = georef.ordonneeX / n;
    const k = georef.echelle;
    // Altitude NGF de la maquette vers hauteur ellipsoïdale de la visite : + N.
    const passeGeoide = visite.heightRef === 'ellipsoid' && altitudeOrthometrique(georef.datumVertical);
    if (passeGeoide && !options.ondulation) return { erreur: 'grille du géoïde indisponible' };

    const exact = (x: number, y: number, z: number): P3 | null => {
        const E = georef.est + k * (ax * x - bx * y);
        const N = georef.nord + k * (bx * x + ax * y);
        const H = georef.hauteur + k * z;
        const [lon, lat] = versLonLat.forward([E, N]);
        const [e, nn] = versVisite.forward([lon, lat]);
        let h = H;
        if (passeGeoide) {
            const u = options.ondulation!(lat, lon);
            if (u === null || !Number.isFinite(u)) return null;
            h += u;
        }
        return [e - visite.offset[0], nn - visite.offset[1], h - visite.offset[2]];
    };

    const [cx0, cy0] = options.centre ?? [0, 0];
    const rayon = Math.max(25, options.rayon ?? 150);
    const pas = rayon / 6;
    const S: number[][] = [];
    const T: P3[] = [];
    for (let i = -6; i <= 6; i++) {
        for (let j = -6; j <= 6; j++) {
            const x = cx0 + i * pas, y = cy0 + j * pas;
            const t = exact(x, y, 0);
            if (!t) return { erreur: 'maquette hors de la grille du géoïde (RAF20 : France continentale)' };
            S.push([x, y]);
            T.push(t);
        }
    }
    if (T.some(t => !t.every(Number.isFinite))) return { erreur: 'conversion impossible (coordonnées hors du système)' };

    const { a, b, cx, cy } = similitude(S, T);
    // Hauteur : plan ajusté plutôt qu'un décalage seul. Le géoïde penche de
    // 1 à 5 cm par kilomètre (RAF20) : sur 200 m, un décalage constant
    // laisserait jusqu'à un centimètre aux bords.
    const pente = planHauteur(S, T.map(t => t[2]));
    if (!pente) return { erreur: 'conversion impossible (grille dégénérée)' };
    const pose: Pose = [a, -b, 0, cx, b, a, 0, cy, pente[0], pente[1], k, pente[2]];

    // Contrôle : la grille au sol et à 10 m de haut (l'échelle verticale).
    let residu = 0;
    for (let m = 0; m < S.length; m++) {
        for (const z of [0, 10]) {
            const t = z === 0 ? T[m] : exact(S[m][0], S[m][1], z);
            if (!t) continue;
            const p = appliquer(pose, [S[m][0], S[m][1], z]);
            residu = Math.max(residu, Math.hypot(p[0] - t[0], p[1] - t[1], p[2] - t[2]));
        }
    }
    let ondulation: number | null = null;
    if (passeGeoide) {
        const E = georef.est + k * (ax * cx0 - bx * cy0);
        const N = georef.nord + k * (bx * cx0 + ax * cy0);
        const [lon, lat] = versLonLat.forward([E, N]);
        ondulation = options.ondulation!(lat, lon);
    }
    const controle: ControlePose = {
        rotationDeg: Math.atan2(b, a) * 180 / Math.PI,
        echelle: Math.hypot(a, b),
        ondulation,
        residu,
        points: S.length * 2
    };
    if (residu > RESIDU_MAX) {
        return { erreur: `résidu de ${(residu * 1000).toFixed(1)} mm sur la zone de la maquette` };
    }
    return { pose, controle };
};

/** Un point désigné deux fois : dans la maquette (repère IFC) et dans la visite (repère source). */
type CouplePoints = { maquette: P3, visite: P3 };

type ResultatTroisPoints = {
    pose: Pose;
    rotationDeg: number;
    ecarts: number[];           // écart de chaque couple après pose (m)
    controle: number;           // écart du troisième point (m)
} | { erreur: string };

/** Écart horizontal minimal entre les deux points qui orientent la pose. */
const BASE_MIN = 0.5;

/**
 * Pose par trois points : verticale imposée, sans échelle. Les deux premiers
 * couples donnent la rotation et la translation, le troisième contrôle.
 *
 * @param {CouplePoints[]} couples - Trois couples (maquette, visite).
 * @returns {ResultatTroisPoints} Pose et écarts, ou la raison du refus.
 */
const poseParTroisPoints = (couples: CouplePoints[]): ResultatTroisPoints => {
    if (couples.length !== 3) return { erreur: 'il faut trois points' };
    const [p1, p2] = couples;
    const ux = p2.maquette[0] - p1.maquette[0], uy = p2.maquette[1] - p1.maquette[1];
    const vx = p2.visite[0] - p1.visite[0], vy = p2.visite[1] - p1.visite[1];
    if (Math.hypot(ux, uy) < BASE_MIN || Math.hypot(vx, vy) < BASE_MIN) {
        return { erreur: 'les deux premiers points sont trop proches (50 cm au moins, à plat)' };
    }
    const angle = Math.atan2(vy, vx) - Math.atan2(uy, ux);
    const c = Math.cos(angle), s = Math.sin(angle);
    // Translation sur le milieu des deux premiers couples.
    const mx = (p1.maquette[0] + p2.maquette[0]) / 2, my = (p1.maquette[1] + p2.maquette[1]) / 2;
    const mz = (p1.maquette[2] + p2.maquette[2]) / 2;
    const wx = (p1.visite[0] + p2.visite[0]) / 2, wy = (p1.visite[1] + p2.visite[1]) / 2;
    const wz = (p1.visite[2] + p2.visite[2]) / 2;
    const pose: Pose = [
        c, -s, 0, wx - (c * mx - s * my),
        s, c, 0, wy - (s * mx + c * my),
        0, 0, 1, wz - mz
    ];
    const ecarts = couples.map((p) => {
        const q = appliquer(pose, p.maquette);
        return Math.hypot(q[0] - p.visite[0], q[1] - p.visite[1], q[2] - p.visite[2]);
    });
    return { pose, rotationDeg: angle * 180 / Math.PI, ecarts, controle: ecarts[2] };
};

/** Une face verticale de la maquette (repère IFC) : un point et sa normale horizontale. */
type FaceMur = { point: P3, normale: [number, number] };

type ResultatAffinage = {
    pose: Pose;
    rotationDeg: number;        // correction apportée
    translation: [number, number];
    retenus: number;            // points gardés au dernier tour
    ecartMedian: number;        // m, après affinage
} | { erreur: string };

/** Bande autour des murs où un centre de splat compte (m). */
const BANDE_MUR = 0.15;

/** Part des points les plus éloignés écartée à chaque tour. */
const PART_REJETEE = 0.3;

/**
 * Affinage sur les murs : la pose garde sa verticale et son échelle, une
 * rotation autour de la verticale (pivot : `pivot`, repère source) et une
 * translation horizontale sont ajustées pour coller les faces aux centres
 * de splats. Moindres carrés point à plan, 30 % des points écartés à chaque
 * tour (mobilier, végétation, reflets).
 *
 * @param {Pose} pose - Pose de départ.
 * @param {FaceMur[]} faces - Faces verticales de la maquette.
 * @param {P3[]} points - Centres de splats proches (repère source).
 * @param {P3} pivot - Centre de la rotation (repère source).
 * @returns {ResultatAffinage} Pose affinée, ou la raison du refus.
 */
const affinerSurMurs = (pose: Pose, faces: FaceMur[], points: P3[], pivot: P3): ResultatAffinage => {
    if (faces.length < 2) return { erreur: 'pas assez de murs dans la maquette' };
    // Faces dans le repère source.
    const versSource = (f: FaceMur) => {
        const p = appliquer(pose, f.point);
        const nx = pose[0] * f.normale[0] + pose[1] * f.normale[1];
        const ny = pose[4] * f.normale[0] + pose[5] * f.normale[1];
        const l = Math.hypot(nx, ny) || 1;
        return { p, n: [nx / l, ny / l] as [number, number] };
    };
    const plans = faces.map(versSource);
    // Les directions des murs doivent être au moins deux (sinon la translation le long d'un mur est libre).
    const angles = plans.map(f => Math.atan2(f.n[1], f.n[0]));
    const varie = angles.some(a => Math.abs(Math.sin(a - angles[0])) > 0.5);
    if (!varie) return { erreur: 'les murs de la maquette sont tous parallèles' };

    let theta = 0, tx = 0, ty = 0;
    let retenus = 0, ecartMedian = Infinity;
    const corrige = (q: P3): [number, number] => {
        // Inverse de la correction : on déplace les points vers la maquette.
        const x = q[0] - pivot[0] - tx, y = q[1] - pivot[1] - ty;
        const c = Math.cos(-theta), s = Math.sin(-theta);
        return [pivot[0] + c * x - s * y, pivot[1] + s * x + c * y];
    };
    for (let tour = 0; tour < 12; tour++) {
        // Chaque point va au plan le plus proche dans la bande.
        const couples: { q: P3, f: typeof plans[number], d: number }[] = [];
        for (const q of points) {
            const [x, y] = corrige(q);
            let best: typeof plans[number] | null = null, dBest = Infinity;
            for (const f of plans) {
                const d = (x - f.p[0]) * f.n[0] + (y - f.p[1]) * f.n[1];
                if (Math.abs(d) < Math.abs(dBest)) {
                    dBest = d; best = f;
                }
            }
            if (best && Math.abs(dBest) <= BANDE_MUR) couples.push({ q, f: best, d: dBest });
        }
        if (couples.length < 20) return { erreur: 'trop peu de points du relevé le long des murs' };
        couples.sort((u, v) => Math.abs(u.d) - Math.abs(v.d));
        const gardes = couples.slice(0, Math.max(20, Math.floor(couples.length * (1 - PART_REJETEE))));
        retenus = gardes.length;
        ecartMedian = Math.abs(gardes[Math.floor(gardes.length / 2)].d);
        // Linéarisation : d(θ, t) ≈ d0 + J·[δθ, δtx, δty], J pour un point corrigé.
        const H = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
        const g = [0, 0, 0];
        for (const { q, f } of gardes) {
            const [x, y] = corrige(q);
            const d = (x - f.p[0]) * f.n[0] + (y - f.p[1]) * f.n[1];
            // Dérivées de (x, y) corrigés par rapport à θ, tx, ty.
            const rx = x - pivot[0], ry = y - pivot[1];
            const dth = ry * f.n[0] - rx * f.n[1];
            const J = [dth, -f.n[0], -f.n[1]];
            for (let i = 0; i < 3; i++) {
                g[i] += J[i] * d;
                for (let j = 0; j < 3; j++) H[i][j] += J[i] * J[j];
            }
        }
        const delta = resoudre3(H, g.map(v => -v));
        if (!delta) return { erreur: 'affinage instable' };
        theta += delta[0]; tx += delta[1]; ty += delta[2];
        if (Math.abs(delta[0]) < 1e-7 && Math.hypot(delta[1], delta[2]) < 1e-5) break;
    }
    if (Math.abs(theta) > Math.PI / 36 || Math.hypot(tx, ty) > 0.5) {
        return { erreur: 'la correction dépasse 5° ou 50 cm : la pose de départ est trop loin' };
    }
    // Correction appliquée à la pose : rotation autour de `pivot` puis translation.
    const c = Math.cos(theta), s = Math.sin(theta);
    const out = [...pose];
    for (const col of [0, 1, 2]) {
        const x = pose[col], y = pose[4 + col];
        out[col] = c * x - s * y;
        out[4 + col] = s * x + c * y;
    }
    const x = pose[3] - pivot[0], y = pose[7] - pivot[1];
    out[3] = pivot[0] + c * x - s * y + tx;
    out[7] = pivot[1] + s * x + c * y + ty;
    return { pose: out, rotationDeg: theta * 180 / Math.PI, translation: [tx, ty], retenus, ecartMedian };
};

export {
    POSE_IDENTITE,
    RESIDU_MAX,
    affinerSurMurs,
    appliquer,
    epsgDuSysteme,
    inverser,
    lirePose,
    poseParGeoref,
    poseParTroisPoints
};
export type { ControlePose, CouplePoints, FaceMur, GeorefMaquette, P3, Pose, RepereVisite };
