// ARTLIGHT (outils v2, lot F) : réunir le carnet de l'appareil et celui du
// compte du client (espace client). Pur : bancs dans tests/fusion.test.mjs.
//
// - un relevé présent des deux côtés : le plus récemment modifié gagne ;
// - un relevé effacé d'un côté (pierre tombale de 30 jours) l'est des deux,
//   sauf s'il a été modifié après l'effacement ;
// - deux relevés différents qui portent la même référence (M1 fait sur deux
//   appareils) : le plus récent prend la référence suivante, jamais un
//   doublon dans le carnet ;
// - compteurs : le plus grand des deux, par nature.

import { cleDe, compteursAuMoins, refSuivante } from './releves-model.ts';
import type { Compteurs, Releve, Supprime } from './releves-model.ts';

const JOURS_PIERRE_TOMBALE = 30;

type Carnet = { releves: Releve[]; compteurs: Compteurs; supprimes: Supprime[] };

type Fusion = Carnet & {
    // relevés renumérotés (leur modification part au compte)
    renumerotes: string[];
};

const t = (iso: string) => {
    const v = Date.parse(iso);
    return Number.isFinite(v) ? v : 0;
};

const fusionnerCarnets = (appareil: Carnet, compte: Carnet, maintenant = new Date()): Fusion => {
    const limite = maintenant.getTime() - JOURS_PIERRE_TOMBALE * 86400e3;

    // pierres tombales : la plus récente par relevé, de moins de 30 jours
    const tombes = new Map<string, string>();
    for (const s of [...appareil.supprimes, ...compte.supprimes]) {
        if (t(s.le) < limite) continue;
        const deja = tombes.get(s.id);
        if (!deja || t(s.le) > t(deja)) tombes.set(s.id, s.le);
    }

    const parId = new Map<string, Releve>();
    for (const r of appareil.releves) parId.set(r.id, r);
    for (const r of compte.releves) {
        const local = parId.get(r.id);
        if (!local || t(r.modifie) > t(local.modifie)) {
            parId.set(r.id, { ...r, visible: local?.visible ?? r.visible });
        }
    }

    // un relevé modifié après son effacement revit (et sa tombe disparaît)
    const releves: Releve[] = [];
    for (const r of parId.values()) {
        const tombe = tombes.get(r.id);
        if (tombe && t(tombe) >= t(r.modifie)) continue;
        if (tombe) tombes.delete(r.id);
        releves.push(r);
    }
    releves.sort((a, b) => t(a.cree) - t(b.cree) || (a.id < b.id ? -1 : 1));

    let compteurs: Compteurs = { ...appareil.compteurs };
    for (const [cle, n] of Object.entries(compte.compteurs)) {
        if (n > (compteurs[cle] ?? 0)) compteurs[cle] = n;
    }
    compteurs = compteursAuMoins(compteurs, releves);

    // références en double : le plus ancien garde la sienne
    const renumerotes: string[] = [];
    const prises = new Set<string>();
    const stamp = maintenant.toISOString();
    for (let i = 0; i < releves.length; i++) {
        const r = releves[i];
        if (!prises.has(r.ref)) {
            prises.add(r.ref);
            continue;
        }
        const suite = refSuivante(compteurs, cleDe(r));
        compteurs = suite.compteurs;
        releves[i] = { ...r, ref: suite.ref, modifie: stamp } as Releve;
        prises.add(suite.ref);
        renumerotes.push(r.id);
    }

    const supprimes = [...tombes.entries()].map(([id, le]) => ({ id, le }));
    return { releves, compteurs, supprimes, renumerotes };
};

export { fusionnerCarnets, JOURS_PIERRE_TOMBALE };

export type { Carnet, Fusion };
