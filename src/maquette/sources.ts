// ARTLIGHT (maquette sur le relevé, TKT-468) : d'où viennent les maquettes.
//
// Une forme, `artlight.maquettes/1`, donnée par la page hôte (`artlight:config`,
// src/tools/hote.ts) ou lue à `maquettesApi=` avec la session, et un raccourci
// de développement, `?maquette=<url.glb>&maquettePose=<12 nombres>` (et
// `&maquetteEcarts=<url.json>`, lot B), réservé à localhost. Module pur
// (tests/maquette-sources.test.mjs).

import { lirePose } from './pose.ts';
import type { Pose } from './pose.ts';

type DroitsMaquette = { caler: boolean, relire: boolean };

type MaquetteRecue = {
    id: string;
    titre: string;
    url: string;                // fichier de superposition (.glb), URL signée
    pose: Pose | null;          // repère IFC → repère source de la visite
    poseValidee: boolean;
    lienMaquette: string | null; // visionneuse BIM, sans fragment
    ecarts: string | null;      // lot B
    droits: DroitsMaquette;
};

// Ce que l'adresse de la visite demande, venant de la visionneuse BIM.
type DemandeAdresse = {
    maquette: string | null;    // id, ou URL d'un .glb en local
    pose: Pose | null;          // local seulement
    ecarts: string | null;      // local seulement : `maquetteEcarts=<url.json>` (lot B)
    api: string | null;
    vueIfc: { position: [number, number, number], cible: [number, number, number] } | null;
    element: string | null;     // GlobalId
};

const FORMAT_MAQUETTES = 'artlight.maquettes/1';
const MAQUETTES_MAX = 20;

const texte = (v: unknown, max = 300): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);

// http(s) seulement : une URL de fichier ou de script ne passe pas.
const adresse = (v: unknown): string | null => {
    const s = texte(v, 4000);
    if (!s) return null;
    try {
        const u = new URL(s);
        return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
    } catch {
        return null;
    }
};

/**
 * Lit la liste des maquettes donnée par la page hôte ou l'API.
 *
 * @param {unknown} brut - Objet `artlight.maquettes/1` (ou sa seule liste).
 * @returns {{ maquettes: MaquetteRecue[] } | { raison: string }} Les maquettes lisibles, ou la raison du refus.
 */
const lireListeMaquettes = (brut: unknown): { maquettes: MaquetteRecue[] } | { raison: string } => {
    if (!brut || typeof brut !== 'object') return { raison: 'liste absente' };
    const objet = brut as { format?: unknown, maquettes?: unknown };
    if (objet.format !== undefined && objet.format !== FORMAT_MAQUETTES) return { raison: 'format inconnu' };
    if (!Array.isArray(objet.maquettes)) return { raison: 'liste absente' };
    const maquettes: MaquetteRecue[] = [];
    for (const m of objet.maquettes.slice(0, MAQUETTES_MAX) as Record<string, unknown>[]) {
        if (!m || typeof m !== 'object') continue;
        const id = texte(m.id, 100);
        const url = adresse(m.url);
        if (!id || !url) continue;
        const pose = m.pose === null || m.pose === undefined ? null : lirePose(m.pose);
        const droits = (m.droits && typeof m.droits === 'object' ? m.droits : {}) as Record<string, unknown>;
        maquettes.push({
            id,
            titre: texte(m.titre) ?? id,
            url,
            pose,
            poseValidee: m.poseValidee === true && pose !== null,
            lienMaquette: adresse(m.lienMaquette),
            ecarts: adresse(m.ecarts),
            droits: { caler: droits.caler === true, relire: droits.relire === true }
        });
    }
    return { maquettes };
};

// Hôtes qui servent une liste de maquettes en pleine page : espace client et
// CRM (production, préprod), et le développement.
const HOTES_API = new Set([
    'clients.artlight.fr', 'clients.preprod.artlight.fr', 'crm.artlight.fr', 'crm.preprod.artlight.fr', 'localhost', '127.0.0.1'
]);

const adresseApi = (v: string | null): string | null => {
    const s = adresse(v);
    if (!s) return null;
    const u = new URL(s);
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (!HOTES_API.has(u.hostname) || (u.protocol !== 'https:' && !local)) return null;
    return u.href;
};

const triple = (s: string | undefined): [number, number, number] | null => {
    if (!s) return null;
    const v = s.split(',').map(Number);
    return v.length === 3 && v.every(Number.isFinite) ? [v[0], v[1], v[2]] : null;
};

/**
 * Lit la demande de l'adresse de la visite.
 *
 * @param {string} recherche - `location.search`.
 * @param {boolean} local - Page servie par localhost (raccourci de développement permis).
 * @returns {DemandeAdresse} Ce que l'adresse demande.
 */
const lireDemandeAdresse = (recherche: string, local: boolean): DemandeAdresse => {
    const p = new URLSearchParams(recherche);
    const brute = p.get('maquette');
    let maquette = texte(brute, 4000);
    // Un .glb n'est pris par son adresse qu'en local ; ailleurs, un id.
    if (maquette && /^https?:/i.test(maquette) && !local) maquette = null;
    const vue = p.get('vueIfc')?.split(';');
    const position = triple(vue?.[0]);
    const cible = triple(vue?.[1]);
    return {
        maquette,
        pose: local && p.has('maquettePose') ? lirePose(p.get('maquettePose')) : null,
        ecarts: local ? texte(p.get('maquetteEcarts'), 4000) : null,
        api: adresseApi(p.get('maquettesApi')),
        vueIfc: position && cible ? { position, cible } : null,
        element: texte(p.get('element'), 64)
    };
};

export { FORMAT_MAQUETTES, lireDemandeAdresse, lireListeMaquettes };
export type { DemandeAdresse, DroitsMaquette, MaquetteRecue };
