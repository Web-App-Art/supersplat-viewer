// ARTLIGHT (outils v2, retour de Maxime du 19/12/2026) : cubature d'une
// boîte, le mode simple de la Cubature.
//
// La boîte a un fond horizontal (la verticale est l'axe Y du moteur) et
// tourne autour de la verticale. Le volume est celui de la matière contenue
// dans la boîte, au-dessus de son fond, considérée comme pleine : on
// quadrille l'emprise, on prend pour chaque case la hauteur médiane de ses
// points et on somme hauteur × aire de case. C'est l'algorithme de la boîte
// du TKT-170, sorti de l'outil pour être lu par les bancs, à une différence
// près : la boîte prenait le centile 90, qui compte pleine toute case à
// cheval sur un flanc (les points du flanc y montent jusqu'au dessus) et
// surestimait un bloc de 10 à 15 %. La médiane coupe ces cases à peu près à
// mi-hauteur ; sous un plateau, la case reste pleine tant que le dessus y
// porte plus de points que le sol. Voir docs/outils-v2.md, §5.2 bis.

type P3 = [number, number, number];

type ResultatBoite = {
    volume: number;         // m³
    couverture: number;     // part des cases de l'emprise portant de la matière
    points: number;         // points lus dans la boîte
    hauteurMax: number;     // m, plus haut dessus de matière au-dessus du fond
};

type Boite = {
    centre: P3;
    demi: P3;               // demi-dimensions sur les axes locaux (X, Y, Z)
    cap: number;            // rad, rotation autour de la verticale
};

const MIN_POINTS_CASE = 2;      // en dessous, la case est un flotteur isolé
const CENTILE_DESSUS = 0.5;
const POINTS_PAR_CASE = 8;
const CASES_MIN = 8;
const CASES_MAX = 150;
const PASSES_TROUS = 3;
const VOISINES_MIN = 4;         // sur 8 : ne bouche que les trous entourés

// Axes horizontaux de la boîte : X local et Z local, dans le plan (x, z).
const axesBoite = (cap: number) => {
    const c = Math.cos(cap), s = Math.sin(cap);
    return { ax: [c, 0, -s] as P3, az: [s, 0, c] as P3 };
};

const cubatureBoite = (positions: ArrayLike<number>, boite: Boite): ResultatBoite => {
    const [cx, cy, cz] = boite.centre;
    const [hx, hy, hz] = boite.demi;
    const { ax, az } = axesBoite(boite.cap);
    const fond = cy - hy;
    const haut = 2 * hy;

    // Points de la boîte en coordonnées locales (u, w) et hauteur h au-dessus
    // du fond.
    const us: number[] = [], ws: number[] = [], hs: number[] = [];
    const n = Math.floor(positions.length / 3);
    for (let i = 0; i < n; i++) {
        const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
        const h = y - fond;
        if (h < 0 || h > haut) continue;
        const dx = x - cx, dz = z - cz;
        const u = dx * ax[0] + dz * ax[2];
        if (u < -hx || u > hx) continue;
        const w = dx * az[0] + dz * az[2];
        if (w < -hz || w > hz) continue;
        us.push(u);
        ws.push(w);
        hs.push(h);
    }

    const k = hs.length;
    if (k === 0) return { volume: 0, couverture: 0, points: 0, hauteurMax: 0 };

    // Grille adaptée à la densité, proportionnée à l'emprise.
    const aspect = hx / hz;
    const borne = (v: number) => Math.max(CASES_MIN, Math.min(CASES_MAX, Math.round(v)));
    const nz = borne(Math.sqrt(k / POINTS_PAR_CASE / aspect));
    const nx = borne(nz * aspect);
    const total = nx * nz;
    const aireCase = (2 * hx / nx) * (2 * hz / nz);

    // Tri des hauteurs par case (comptage).
    const caseDe = new Int32Array(k);
    const compte = new Int32Array(total + 1);
    for (let q = 0; q < k; q++) {
        const i = Math.min(Math.floor((us[q] + hx) / (2 * hx) * nx), nx - 1);
        const j = Math.min(Math.floor((ws[q] + hz) / (2 * hz) * nz), nz - 1);
        caseDe[q] = j * nx + i;
        compte[j * nx + i + 1]++;
    }
    for (let c = 0; c < total; c++) compte[c + 1] += compte[c];
    const tri = new Float32Array(k);
    const rang = compte.slice(0, total);
    for (let q = 0; q < k; q++) tri[rang[caseDe[q]]++] = hs[q];

    // Hauteur de la matière par case ; NaN = pas de donnée.
    let dessus = new Float32Array(total).fill(NaN);
    let pleines = 0;
    for (let c = 0; c < total; c++) {
        const a = compte[c], b = compte[c + 1];
        if (b - a < MIN_POINTS_CASE) continue;
        const col = tri.subarray(a, b).sort();
        dessus[c] = col[Math.floor(CENTILE_DESSUS * (b - a - 1))];
        pleines++;
    }
    const couverture = pleines / total;

    // Bouche les trous entourés de matière, sans étendre la matière vers les
    // bords vides de la boîte.
    for (let pass = 0; pass < PASSES_TROUS; pass++) {
        const suite = dessus.slice();
        let change = false;
        for (let j = 0; j < nz; j++) {
            for (let i = 0; i < nx; i++) {
                if (!Number.isNaN(dessus[j * nx + i])) continue;
                let s = 0, m = 0;
                for (let dj = -1; dj <= 1; dj++) {
                    for (let di = -1; di <= 1; di++) {
                        const ni = i + di, nj = j + dj;
                        if ((di === 0 && dj === 0) || ni < 0 || nj < 0 || ni >= nx || nj >= nz) continue;
                        const v = dessus[nj * nx + ni];
                        if (!Number.isNaN(v)) {
                            s += v;
                            m++;
                        }
                    }
                }
                if (m >= VOISINES_MIN) {
                    suite[j * nx + i] = s / m;
                    change = true;
                }
            }
        }
        dessus = suite;
        if (!change) break;
    }

    let volume = 0, hauteurMax = 0;
    for (let c = 0; c < total; c++) {
        const t = dessus[c];
        if (Number.isNaN(t)) continue;
        volume += t * aireCase;
        if (t > hauteurMax) hauteurMax = t;
    }
    return { volume, couverture, points: k, hauteurMax };
};

export { axesBoite, cubatureBoite };
export type { Boite, ResultatBoite };
