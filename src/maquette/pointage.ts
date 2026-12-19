// ARTLIGHT (maquette sur le relevé, TKT-468) : viser un élément de la maquette.
//
// Lancer de rayon sur les triangles de la maquette, dans le repère du moteur
// (positions déjà posées par couche.ts), par un arbre de boîtes bâti une fois
// au chargement. Module pur, sans moteur 3D : bancs sous Node
// (tests/pointage.test.mjs).

type P3 = [number, number, number];

// Arbre de boîtes à plat : pour chaque nœud, sa boîte (6 nombres) puis, pour
// une feuille, le début et le nombre de ses triangles dans `ordre`, et pour un
// nœud intérieur, l'index de son second enfant (le premier le suit).
type IndexMaquette = {
    positions: Float32Array;    // x, y, z par sommet
    triangles: Uint32Array;     // trois sommets par triangle
    ordre: Uint32Array;         // triangles rangés par feuille
    boites: Float64Array;       // 6 par nœud
    noeuds: Int32Array;         // 3 par nœud : feuille ? début : -1, feuille ? nombre : second enfant, réservé
    taille: number;             // nombre de nœuds
};

type Impact = {
    distance: number;           // le long du rayon (direction unitaire)
    triangle: number;           // index dans `triangles`
    point: P3;
    normale: P3;                // tournée vers le rayon
};

const FEUILLE_MAX = 8;

const construireIndex = (positions: Float32Array, triangles: Uint32Array): IndexMaquette => {
    const n = triangles.length / 3;
    const centres = new Float64Array(n * 3);
    const mins = new Float64Array(n * 3);
    const maxs = new Float64Array(n * 3);
    for (let t = 0; t < n; t++) {
        for (let a = 0; a < 3; a++) {
            let lo = Infinity, hi = -Infinity;
            for (let k = 0; k < 3; k++) {
                const v = positions[triangles[t * 3 + k] * 3 + a];
                if (v < lo) lo = v;
                if (v > hi) hi = v;
            }
            mins[t * 3 + a] = lo;
            maxs[t * 3 + a] = hi;
            centres[t * 3 + a] = (lo + hi) / 2;
        }
    }
    const ordre = new Uint32Array(n);
    for (let t = 0; t < n; t++) ordre[t] = t;
    const capacite = Math.max(1, 2 * Math.ceil(n / FEUILLE_MAX) * 2);
    let boites = new Float64Array(capacite * 6);
    let noeuds = new Int32Array(capacite * 3);
    let taille = 0;

    const nouveau = () => {
        if (taille * 6 >= boites.length) {
            const b = new Float64Array(boites.length * 2);
            b.set(boites);
            boites = b;
            const m = new Int32Array(noeuds.length * 2);
            m.set(noeuds);
            noeuds = m;
        }
        return taille++;
    };

    // Construction en profondeur, coupe au milieu du plus grand côté des
    // centres (repli : moitié des triangles).
    const pile: [number, number, number][] = [];
    const racine = nouveau();
    pile.push([racine, 0, n]);
    while (pile.length) {
        const [noeud, debut, fin] = pile.pop();
        let bx0 = Infinity, by0 = Infinity, bz0 = Infinity, bx1 = -Infinity, by1 = -Infinity, bz1 = -Infinity;
        let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
        for (let i = debut; i < fin; i++) {
            const t = ordre[i];
            bx0 = Math.min(bx0, mins[t * 3]); by0 = Math.min(by0, mins[t * 3 + 1]); bz0 = Math.min(bz0, mins[t * 3 + 2]);
            bx1 = Math.max(bx1, maxs[t * 3]); by1 = Math.max(by1, maxs[t * 3 + 1]); bz1 = Math.max(bz1, maxs[t * 3 + 2]);
            cx0 = Math.min(cx0, centres[t * 3]); cy0 = Math.min(cy0, centres[t * 3 + 1]); cz0 = Math.min(cz0, centres[t * 3 + 2]);
            cx1 = Math.max(cx1, centres[t * 3]); cy1 = Math.max(cy1, centres[t * 3 + 1]); cz1 = Math.max(cz1, centres[t * 3 + 2]);
        }
        boites.set([bx0, by0, bz0, bx1, by1, bz1], noeud * 6);
        const nombre = fin - debut;
        if (nombre <= FEUILLE_MAX) {
            noeuds[noeud * 3] = debut;
            noeuds[noeud * 3 + 1] = nombre;
            continue;
        }
        const ex = cx1 - cx0, ey = cy1 - cy0, ez = cz1 - cz0;
        const axe = ex >= ey && ex >= ez ? 0 : (ey >= ez ? 1 : 2);
        const milieu = axe === 0 ? (cx0 + cx1) / 2 : (axe === 1 ? (cy0 + cy1) / 2 : (cz0 + cz1) / 2);
        let i = debut, j = fin - 1;
        while (i <= j) {
            if (centres[ordre[i] * 3 + axe] < milieu) {
                i++;
            } else {
                const tmp = ordre[i];
                ordre[i] = ordre[j];
                ordre[j] = tmp;
                j--;
            }
        }
        let coupe = i;
        if (coupe === debut || coupe === fin) coupe = (debut + fin) >> 1;
        const gauche = nouveau();
        const droite = nouveau();
        noeuds[noeud * 3] = -1;
        noeuds[noeud * 3 + 1] = droite;
        noeuds[noeud * 3 + 2] = gauche;
        pile.push([droite, coupe, fin], [gauche, debut, coupe]);
    }
    return { positions, triangles, ordre, boites, noeuds, taille };
};

// Entrée du rayon dans une boîte, Infinity s'il la manque.
const entreeBoite = (b: Float64Array, o: number, origine: P3, inv: P3, plusLoin: number) => {
    let t0 = 0, t1 = plusLoin;
    for (let a = 0; a < 3; a++) {
        let ta = (b[o + a] - origine[a]) * inv[a];
        let tb = (b[o + 3 + a] - origine[a]) * inv[a];
        if (ta > tb) {
            const tmp = ta;
            ta = tb;
            tb = tmp;
        }
        if (ta > t0) t0 = ta;
        if (tb < t1) t1 = tb;
        if (t0 > t1) return Infinity;
    }
    return t0;
};

/**
 * Premier triangle touché par le rayon.
 *
 * @param {IndexMaquette} index - Arbre bâti par construireIndex.
 * @param {P3} origine - Origine du rayon.
 * @param {P3} direction - Direction, unitaire.
 * @param {(triangle: number) => boolean} [visible] - Triangles à prendre (éléments masqués exclus).
 * @param {number} [plusLoin] - Distance au-delà de laquelle on ne cherche pas.
 * @returns {Impact | null} Le plus proche, ou null.
 */
const lancerRayon = (index: IndexMaquette, origine: P3, direction: P3, visible?: (triangle: number) => boolean, plusLoin = Infinity): Impact | null => {
    const { positions: p, triangles: tri, ordre, boites, noeuds } = index;
    if (!index.taille || !ordre.length) return null;
    const inv: P3 = [1 / direction[0], 1 / direction[1], 1 / direction[2]];
    let meilleur = plusLoin;
    let touche = -1;
    const pile = [0];
    while (pile.length) {
        const noeud = pile.pop();
        if (entreeBoite(boites, noeud * 6, origine, inv, meilleur) === Infinity) continue;
        const debut = noeuds[noeud * 3];
        if (debut >= 0) {
            const nombre = noeuds[noeud * 3 + 1];
            for (let i = debut; i < debut + nombre; i++) {
                const t = ordre[i];
                if (visible && !visible(t)) continue;
                const a = tri[t * 3] * 3, b = tri[t * 3 + 1] * 3, c = tri[t * 3 + 2] * 3;
                // Möller-Trumbore, des deux côtés.
                const e1x = p[b] - p[a], e1y = p[b + 1] - p[a + 1], e1z = p[b + 2] - p[a + 2];
                const e2x = p[c] - p[a], e2y = p[c + 1] - p[a + 1], e2z = p[c + 2] - p[a + 2];
                const hx = direction[1] * e2z - direction[2] * e2y;
                const hy = direction[2] * e2x - direction[0] * e2z;
                const hz = direction[0] * e2y - direction[1] * e2x;
                const det = e1x * hx + e1y * hy + e1z * hz;
                if (Math.abs(det) < 1e-12) continue;
                const f = 1 / det;
                const sx = origine[0] - p[a], sy = origine[1] - p[a + 1], sz = origine[2] - p[a + 2];
                const u = f * (sx * hx + sy * hy + sz * hz);
                if (u < 0 || u > 1) continue;
                const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
                const v = f * (direction[0] * qx + direction[1] * qy + direction[2] * qz);
                if (v < 0 || u + v > 1) continue;
                const d = f * (e2x * qx + e2y * qy + e2z * qz);
                if (d > 1e-6 && d < meilleur) {
                    meilleur = d;
                    touche = t;
                }
            }
        } else {
            pile.push(noeuds[noeud * 3 + 1], noeuds[noeud * 3 + 2]);
        }
    }
    if (touche < 0) return null;
    const a = tri[touche * 3] * 3, b = tri[touche * 3 + 1] * 3, c = tri[touche * 3 + 2] * 3;
    const e1: P3 = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
    const e2: P3 = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    let normale: P3 = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const l = Math.hypot(...normale) || 1;
    normale = [normale[0] / l, normale[1] / l, normale[2] / l];
    if (normale[0] * direction[0] + normale[1] * direction[1] + normale[2] * direction[2] > 0) {
        normale = [-normale[0], -normale[1], -normale[2]];
    }
    return {
        distance: meilleur,
        triangle: touche,
        point: [origine[0] + direction[0] * meilleur, origine[1] + direction[1] * meilleur, origine[2] + direction[2] * meilleur],
        normale
    };
};

/**
 * Sommet de la maquette le plus proche d'un point (accrochage d'un coin) :
 * parcours de tous les sommets, quelques millisecondes par clic.
 *
 * @param {IndexMaquette} index - Arbre de la maquette.
 * @param {P3} point - Point d'impact.
 * @param {number} rayon - Distance au-delà de laquelle on ne s'accroche pas.
 * @returns {{ point: P3, distance: number } | null} Le sommet, ou null.
 */
const sommetProche = (index: IndexMaquette, point: P3, rayon: number) => {
    const p = index.positions;
    let meilleur = -1;
    let d2 = rayon * rayon;
    for (let s = 0; s < p.length; s += 3) {
        const dx = p[s] - point[0], dy = p[s + 1] - point[1], dz = p[s + 2] - point[2];
        const d = dx * dx + dy * dy + dz * dz;
        if (d < d2) {
            d2 = d;
            meilleur = s;
        }
    }
    if (meilleur < 0) return null;
    return { point: [p[meilleur], p[meilleur + 1], p[meilleur + 2]] as P3, distance: Math.sqrt(d2) };
};

/**
 * Point d'arête vive le plus proche, parmi les arêtes d'un élément.
 *
 * @param {Float32Array} positions - Sommets (x, y, z).
 * @param {Uint32Array} aretes - Deux sommets par arête.
 * @param {Uint32Array} areteElement - Élément de chaque arête.
 * @param {number} element - Élément visé.
 * @param {P3} point - Point de départ.
 * @param {number} rayon - Distance maximale (m).
 * @returns {{ point: P3, distance: number } | null} Le point sur l'arête, ou null.
 */
const areteProche = (positions: Float32Array, aretes: Uint32Array, areteElement: Uint32Array, element: number, point: P3, rayon: number) => {
    let meilleur: P3 | null = null;
    let d2 = rayon * rayon;
    for (let a = 0; a < areteElement.length; a++) {
        if (areteElement[a] !== element) continue;
        const i = aretes[a * 2] * 3, j = aretes[a * 2 + 1] * 3;
        const ax = positions[i], ay = positions[i + 1], az = positions[i + 2];
        const ux = positions[j] - ax, uy = positions[j + 1] - ay, uz = positions[j + 2] - az;
        const l2 = ux * ux + uy * uy + uz * uz;
        if (l2 < 1e-12) continue;
        const t = Math.max(0, Math.min(1, ((point[0] - ax) * ux + (point[1] - ay) * uy + (point[2] - az) * uz) / l2));
        const q: P3 = [ax + t * ux, ay + t * uy, az + t * uz];
        const d = (q[0] - point[0]) ** 2 + (q[1] - point[1]) ** 2 + (q[2] - point[2]) ** 2;
        if (d < d2) {
            d2 = d;
            meilleur = q;
        }
    }
    return meilleur ? { point: meilleur, distance: Math.sqrt(d2) } : null;
};

export { areteProche, construireIndex, lancerRayon, sommetProche };
export type { Impact, IndexMaquette };
