// ARTLIGHT (outils v2, lot B) : les centres des splats autour du point visé.
//
// La profondeur que rend le sélecteur (picker) est une moyenne des centres
// pondérée par l'opacité : sur une surface vue de biais, les splats de devant
// pèsent plus, et le point lu sort de 2 à 3 cm vers la caméra (mesuré sur la
// maison d'essai : sol à +3,0 cm, façade à +2,1 cm, tableau à +2,4 cm). Les
// faces et les arêtes se cherchent donc dans les CENTRES des splats, sans ce
// biais ; les points du sélecteur ne servent qu'à garder ce qui se voit (un
// mur caché derrière la façade n'est pas loin dans l'espace, mais il l'est
// de toute surface vue). Pur : ni moteur ni DOM.

import type { P3 } from './geometry';

// Centres (repère local, x y z à la suite) dans la sphère `center`, `radius`
// (repère du monde). `matrix` : matrice du monde du modèle (colonnes, comme
// PlayCanvas), `inverse` : son inverse. Au plus `max` centres, pris à pas
// régulier quand il y en a plus.
export const centersInSphere = (
    local: ArrayLike<number>,
    matrix: ArrayLike<number>,
    inverse: ArrayLike<number>,
    center: P3,
    radius: number,
    max = 6000
): P3[] => {
    const m = matrix, v = inverse;
    const [cx, cy, cz] = center;
    const lx = v[0] * cx + v[4] * cy + v[8] * cz + v[12];
    const ly = v[1] * cx + v[5] * cy + v[9] * cz + v[13];
    const lz = v[2] * cx + v[6] * cy + v[10] * cz + v[14];
    // Plus petite échelle du modèle : la sphère locale contient la sphère du
    // monde ; le tri exact se fait ensuite dans le repère du monde.
    const s = Math.min(
        Math.hypot(m[0], m[1], m[2]),
        Math.hypot(m[4], m[5], m[6]),
        Math.hypot(m[8], m[9], m[10])
    ) || 1;
    const lr = radius / s;
    const lr2 = lr * lr;
    const r2 = radius * radius;

    const hits: number[] = [];
    for (let i = 0; i + 2 < local.length; i += 3) {
        const dx = local[i] - lx;
        if (dx > lr || dx < -lr) continue;
        const dy = local[i + 1] - ly;
        if (dy > lr || dy < -lr) continue;
        const dz = local[i + 2] - lz;
        if (dz > lr || dz < -lr) continue;
        if (dx * dx + dy * dy + dz * dz <= lr2) hits.push(i);
    }

    const step = hits.length > max ? hits.length / max : 1;
    const out: P3[] = [];
    for (let k = 0; k < hits.length; k += step) {
        const i = hits[Math.floor(k)];
        const x = local[i], y = local[i + 1], z = local[i + 2];
        const w: P3 = [
            m[0] * x + m[4] * y + m[8] * z + m[12],
            m[1] * x + m[5] * y + m[9] * z + m[13],
            m[2] * x + m[6] * y + m[10] * z + m[14]
        ];
        const ex = w[0] - cx, ey = w[1] - cy, ez = w[2] - cz;
        if (ex * ex + ey * ey + ez * ez <= r2) out.push(w);
    }
    return out;
};

// Ne garde que les centres à moins de `reach` d'un point vu (rendu par le
// sélecteur). Grille de cases de côté `reach`, 27 voisines.
export const visibleOnly = (centers: P3[], seen: P3[], reach: number): P3[] => {
    const cell = reach;
    const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
    const grid = new Map<string, P3[]>();
    for (const p of seen) {
        const k = key(Math.floor(p[0] / cell), Math.floor(p[1] / cell), Math.floor(p[2] / cell));
        const list = grid.get(k);
        if (list) list.push(p);
        else grid.set(k, [p]);
    }
    const r2 = reach * reach;
    return centers.filter((c) => {
        const ix = Math.floor(c[0] / cell), iy = Math.floor(c[1] / cell), iz = Math.floor(c[2] / cell);
        for (let a = -1; a <= 1; a++) {
            for (let b = -1; b <= 1; b++) {
                for (let d = -1; d <= 1; d++) {
                    const list = grid.get(key(ix + a, iy + b, iz + d));
                    if (!list) continue;
                    for (const p of list) {
                        const ex = p[0] - c[0], ey = p[1] - c[1], ez = p[2] - c[2];
                        if (ex * ex + ey * ey + ez * ez <= r2) return true;
                    }
                }
            }
        }
        return false;
    });
};

// Écart admis à une face, sur les centres : 1 cm, plus 1 mm par mètre de
// distance à la caméra (le niveau de détail affiché s'épaissit au loin).
export const centerTolerance = (cameraDistance: number) => 0.01 + 0.001 * cameraDistance;

// Portée du tri « vu » : le biais du sélecteur (quelques centimètres) et la
// taille des splats au loin.
export const seenReach = (cameraDistance: number) => 0.06 + 0.004 * cameraDistance;
