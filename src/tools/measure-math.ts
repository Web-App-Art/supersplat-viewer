// ARTLIGHT (outils v2, lot B) : les calculs de la mesure, purs.
//
// Longueur d'une mesure enchaînée, angle entre deux murs, équerre.
// Voir docs/outils-v2.md, §3.5.

import { dot, horizontal, normalize, vectorAngle } from './geometry.ts';
import type { P3 } from './geometry.ts';

// Tolérance de « D'équerre » : de 89,5° à 90,5°.
const SQUARE_TOLERANCE_DEG = 0.5;

// Au-delà, une normale est dite « d'un mur » (presque horizontale).
const WALL_MAX_UP = 0.7;

const polylineLength = (points: P3[]): number => {
    let total = 0;
    for (let i = 1; i < points.length; i++) {
        total += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1], points[i][2] - points[i - 1][2]);
    }
    return total;
};

const isWallNormal = (n: P3, up: P3) => {
    const u = normalize(n);
    return !!u && Math.abs(dot(u, up)) < WALL_MAX_UP;
};

// Angle entre deux surfaces, vu du côté où l'on se tient : les normales
// pointent vers l'observateur, donc vers l'intérieur de l'angle. Deux murs
// se lisent en plan (normales ramenées à l'horizontale), comme on mesure
// l'équerre d'une pièce ; sinon l'angle est celui de l'espace.
const surfaceAngle = (n1: P3, n2: P3, up: P3 = [0, 1, 0]): number | null => {
    let a = normalize(n1);
    let b = normalize(n2);
    if (!a || !b) return null;
    if (isWallNormal(a, up) && isWallNormal(b, up)) {
        a = horizontal(a, up);
        b = horizontal(b, up);
        if (!a || !b) return null;
    }
    return 180 - vectorAngle(a, b);
};

const isSquare = (angleDeg: number) => Math.abs(angleDeg - 90) <= SQUARE_TOLERANCE_DEG + 1e-9;

export { polylineLength, surfaceAngle, isSquare, isWallNormal, SQUARE_TOLERANCE_DEG };
