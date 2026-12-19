import { Vec3 } from 'playcanvas';

import type { Global } from '../types';
import { centreDe, rayonDe, valeurPrincipale } from './releves-model';
import type { Releve, Triple, Vue } from './releves-model';
import { area, len, num, vol } from './unit-setting';

// ARTLIGHT (outils v2, lot C) : ce que les outils, le calque et le carnet
// lisent pareil d'un relevé : sa valeur écrite, sa nature, la vue d'où il a
// été fait et le chemin pour y retourner. Voir docs/outils-v2.md, §4.

const toTriple = (v: Vec3): Triple => [v.x, v.y, v.z];
const toVec3 = (t: Triple) => new Vec3(t[0], t[1], t[2]);

// Valeur écrite, dans l'unité réglée (« 7,97 m », « 15,60 m² », « 90,0° »).
const valeurTexte = (r: Releve): string => {
    const v = valeurPrincipale(r);
    if (!v) return '';
    switch (v.grandeur) {
        case 'angle': return `${num(v.valeur, 1)}°`;
        case 'surface': return area(v.valeur);
        case 'volume': return vol(v.valeur);
        default: return len(v.valeur);
    }
};

// Clé de la nature (texte `artlight.releves.nature.<clé>`).
const natureCle = (r: Releve): string => {
    switch (r.type) {
        case 'mesure': return r.mode;
        case 'zone': return r.lecture;
        case 'coupe': return r.mode === 'points' ? 'profil' : r.mode;
        default: return 'point';
    }
};

// Vue d'où l'on regarde : la caméra et le point visé (le relevé quand il est
// donné, sinon trois mètres devant).
const vueCourante = (global: Global, vers?: Triple): Vue => {
    const camera = global.camera;
    const p = camera.getPosition();
    const f = camera.forward;
    let d = 3;
    if (vers) {
        const along = (vers[0] - p.x) * f.x + (vers[1] - p.y) * f.y + (vers[2] - p.z) * f.z;
        if (along > 0.2) d = along;
    }
    return { position: [p.x, p.y, p.z], cible: [p.x + f.x * d, p.y + f.y * d, p.z + f.z * d] };
};

// Va au relevé : sa vue s'il en porte une, sinon une vue qui l'englobe, prise
// du côté d'où l'on regarde déjà.
const allerAuReleve = (global: Global, r: Releve) => {
    let vue = r.vue;
    if (!vue) {
        const c = centreDe(r);
        const p = global.camera.getPosition();
        let dir = new Vec3(c[0] - p.x, c[1] - p.y, c[2] - p.z);
        if (dir.length() < 1e-3) dir = global.camera.forward.clone();
        dir.normalize();
        const d = Math.max(rayonDe(r) * 2.5, 2.5);
        vue = { position: [c[0] - dir.x * d, c[1] - dir.y * d, c[2] - dir.z * d], cible: c };
    }
    global.events.fire('equipement:goto', toVec3(vue.position), toVec3(vue.cible));
};

export { toTriple, toVec3, valeurTexte, natureCle, vueCourante, allerAuReleve };
