// ARTLIGHT (maquette sur le relevé, TKT-468) : section de la maquette par le
// plan de la Coupe. Chaque triangle coupé donne un segment ; les segments
// partent avec ceux du relevé, sur leur propre calque (MAQUETTE) du DXF.
// Module pur (tests/pointage.test.mjs).

type P3 = [number, number, number];

type Segment = { a: P3, b: P3, element: number };

/**
 * Segments de la section des triangles par un plan.
 *
 * @param {Float32Array} positions - Sommets (repère du moteur).
 * @param {Uint32Array} triangles - Trois sommets par triangle.
 * @param {ArrayLike<number>} elements - Élément de chaque sommet.
 * @param {P3} point - Un point du plan.
 * @param {P3} normale - Normale du plan, unitaire.
 * @param {(element: number, triangle: number) => boolean} [visible] - Triangles à couper.
 * @returns {Segment[]} Un segment par triangle coupé.
 */
const couperMaquette = (positions: Float32Array, triangles: Uint32Array, elements: ArrayLike<number>, point: P3, normale: P3,
    visible?: (element: number, triangle: number) => boolean): Segment[] => {
    const d0 = normale[0] * point[0] + normale[1] * point[1] + normale[2] * point[2];
    const dist = (s: number) => normale[0] * positions[s * 3] + normale[1] * positions[s * 3 + 1] + normale[2] * positions[s * 3 + 2] - d0;
    const sur = (s: number, t: number, ds: number, dt: number): P3 => {
        const k = ds / (ds - dt);
        return [
            positions[s * 3] + k * (positions[t * 3] - positions[s * 3]),
            positions[s * 3 + 1] + k * (positions[t * 3 + 1] - positions[s * 3 + 1]),
            positions[s * 3 + 2] + k * (positions[t * 3 + 2] - positions[s * 3 + 2])
        ];
    };
    const segments: Segment[] = [];
    for (let i = 0; i < triangles.length; i += 3) {
        const s = [triangles[i], triangles[i + 1], triangles[i + 2]];
        const element = elements[s[0]];
        if (visible && !visible(element, i / 3)) continue;
        // Règle du +1e-9 (comme @repo/cao) : un sommet sur le plan compte
        // au-dessus, pour ne jamais donner deux fois la même arête.
        const d = s.map(v => dist(v) + 1e-9);
        const points: P3[] = [];
        for (let k = 0; k < 3; k++) {
            const a = s[k], b = s[(k + 1) % 3];
            const da = d[k], db = d[(k + 1) % 3];
            if ((da > 0) !== (db > 0)) points.push(sur(a, b, da, db));
        }
        if (points.length === 2) segments.push({ a: points[0], b: points[1], element });
    }
    return segments;
};

type Cadre = { s0: number, s1: number, t0: number, t1: number };

/**
 * Segments de la section ramenés dans le repère du profil (s le long de `x`,
 * t le long de `y`, depuis `origine`) et coupés au cadre (Liang et Barsky).
 *
 * @param {{ a: P3, b: P3 }[]} segments - Segments de la section (repère du moteur).
 * @param {P3} origine - Origine du profil.
 * @param {P3} x - Axe horizontal du profil, unitaire.
 * @param {P3} y - Axe vertical du profil, unitaire.
 * @param {Cadre} cadre - Partie gardée du profil (m).
 * @returns {number[]} s0, t0, s1, t1 par segment gardé.
 */
const sectionDansProfil = (segments: { a: P3, b: P3 }[], origine: P3, x: P3, y: P3, cadre: Cadre): number[] => {
    const st = (p: P3): [number, number] => {
        const d = [p[0] - origine[0], p[1] - origine[1], p[2] - origine[2]];
        return [d[0] * x[0] + d[1] * x[1] + d[2] * x[2], d[0] * y[0] + d[1] * y[1] + d[2] * y[2]];
    };
    const out: number[] = [];
    for (const seg of segments) {
        const [as, at] = st(seg.a);
        const [bs, bt] = st(seg.b);
        const ds = bs - as, dt = bt - at;
        let u0 = 0, u1 = 1;
        let garde = true;
        for (const [p, q] of [[-ds, as - cadre.s0], [ds, cadre.s1 - as], [-dt, at - cadre.t0], [dt, cadre.t1 - at]]) {
            if (p === 0) {
                if (q < 0) garde = false;
            } else {
                const r = q / p;
                if (p < 0) u0 = Math.max(u0, r);
                else u1 = Math.min(u1, r);
            }
            if (!garde || u0 > u1) {
                garde = false;
                break;
            }
        }
        if (garde) out.push(as + u0 * ds, at + u0 * dt, as + u1 * ds, at + u1 * dt);
    }
    return out;
};

export { couperMaquette, sectionDansProfil };
export type { Segment };
