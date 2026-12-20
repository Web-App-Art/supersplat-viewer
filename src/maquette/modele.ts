// ARTLIGHT (maquette BIM sur la visite, lot A) : la maquette assemblée pour
// la scène. Les catégories du fichier de superposition sont mises bout à
// bout (une seule liste de sommets, de triangles et d'arêtes), chaque sommet
// passant du repère du fichier au repère du projet IFC, puis au repère du
// moteur par la fonction donnée (pose, puis repère source vers moteur).
// Le chemin inverse (un point visé, rendu en repère IFC) passe par l'inverse
// de la pose : la maquette ne garde pas ses coordonnées d'origine.
//
// Pur : ni moteur ni DOM. La couche (couche.ts) en tire ses maillages, le
// pointage (pointage.ts) son index.

import type { CategorieLue, ElementSuperposition, MetaSuperposition, SuperpositionLue } from './superposition.ts';
import { versIfc } from './superposition.ts';

type P3 = [number, number, number];

type ModeleMaquette = {
    meta: MetaSuperposition;
    cles: string[];                 // catégorie de chaque rang
    positions: Float32Array;        // repère du moteur (monde), 3 par sommet
    sommetElement: Uint32Array;     // élément de chaque sommet
    triangles: Uint32Array;         // 3 par triangle, sommets globaux
    triangleCategorie: Uint16Array; // rang de catégorie de chaque triangle
    triangleElement: Uint32Array;   // élément de chaque triangle
    aretes: Uint32Array;            // 2 par arête, sommets globaux
    areteCategorie: Uint16Array;
    areteElement: Uint32Array;
    normales: Float32Array;         // normale (monde) de chaque triangle
};

const assembler = (lue: SuperpositionLue, versMonde: (ifc: P3) => P3): ModeleMaquette => {
    const { meta, categories } = lue;
    let sommets = 0;
    let tris = 0;
    let lignes = 0;
    for (const c of categories) {
        sommets += c.positions.length / 3;
        tris += c.triangles.length / 3;
        lignes += c.aretes.length / 2;
    }
    const positions = new Float32Array(sommets * 3);
    const sommetElement = new Uint32Array(sommets);
    const triangles = new Uint32Array(tris * 3);
    const triangleCategorie = new Uint16Array(tris);
    const triangleElement = new Uint32Array(tris);
    const aretes = new Uint32Array(lignes * 2);
    const areteCategorie = new Uint16Array(lignes);
    const areteElement = new Uint32Array(lignes);

    let s0 = 0;
    let t0 = 0;
    let a0 = 0;
    categories.forEach((c: CategorieLue, rang) => {
        const n = c.positions.length / 3;
        for (let i = 0; i < n; i++) {
            const p = versIfc([c.positions[i * 3], c.positions[i * 3 + 1], c.positions[i * 3 + 2]], meta.origine);
            const w = versMonde(p);
            const k = (s0 + i) * 3;
            positions[k] = w[0];
            positions[k + 1] = w[1];
            positions[k + 2] = w[2];
            sommetElement[s0 + i] = Math.round(c.elements[i]);
        }
        const nt = c.triangles.length / 3;
        for (let t = 0; t < nt; t++) {
            for (let j = 0; j < 3; j++) triangles[(t0 + t) * 3 + j] = c.triangles[t * 3 + j] + s0;
            triangleCategorie[t0 + t] = rang;
            triangleElement[t0 + t] = sommetElement[c.triangles[t * 3] + s0];
        }
        const na = c.aretes.length / 2;
        for (let a = 0; a < na; a++) {
            aretes[(a0 + a) * 2] = c.aretes[a * 2] + s0;
            aretes[(a0 + a) * 2 + 1] = c.aretes[a * 2 + 1] + s0;
            areteCategorie[a0 + a] = rang;
            areteElement[a0 + a] = sommetElement[c.aretes[a * 2] + s0];
        }
        s0 += n;
        t0 += nt;
        a0 += na;
    });

    const normales = new Float32Array(tris * 3);
    for (let t = 0; t < tris; t++) {
        const a = triangles[t * 3] * 3, b = triangles[t * 3 + 1] * 3, c = triangles[t * 3 + 2] * 3;
        const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
        const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const l = Math.hypot(nx, ny, nz) || 1;
        normales[t * 3] = nx / l;
        normales[t * 3 + 1] = ny / l;
        normales[t * 3 + 2] = nz / l;
    }

    return {
        meta,
        cles: categories.map(c => c.cle),
        positions,
        sommetElement,
        triangles,
        triangleCategorie,
        triangleElement,
        aretes,
        areteCategorie,
        areteElement,
        normales
    };
};

// Élément d'un rang, ou null.
const element = (m: ModeleMaquette, index: number): ElementSuperposition | null => m.meta.elements[index] ?? null;

// Rang d'un élément par son GlobalId.
const rangElement = (m: ModeleMaquette, globalId: string): number => m.meta.elements.findIndex(e => e.id === globalId);

// Centre (monde) des sommets d'un élément.
const centreElement = (m: ModeleMaquette, index: number): P3 | null => {
    let n = 0;
    const s: P3 = [0, 0, 0];
    for (let i = 0; i < m.sommetElement.length; i++) {
        if (m.sommetElement[i] !== index) continue;
        s[0] += m.positions[i * 3];
        s[1] += m.positions[i * 3 + 1];
        s[2] += m.positions[i * 3 + 2];
        n++;
    }
    return n ? [s[0] / n, s[1] / n, s[2] / n] : null;
};

export { assembler, centreElement, element, rangElement };
export type { ModeleMaquette, P3 };
