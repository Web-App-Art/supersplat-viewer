// ARTLIGHT (maquette sur le relevé, lot B, TKT-469) : la carte des écarts.
//
// COPIE de la partie « lecture et règles » de `packages/visualisateur-bim/src/ecarts.ts` du dépôt
// artlight, qui définit le fichier d'affichage `artlight.ecarts/1` (écrit par le CRM depuis le
// rapport du moteur). Les deux doivent lire le même fichier et colorer de la même façon : le banc
// tests/ecarts.test.mjs rejoue les cas du banc du package. Les textes, eux, vivent dans
// src/locales (le visualisateur parle français et anglais).
//
// Signe : celui du moteur. `ecart` POSITIF = le relevé est devant la face, côté du vide (la
// maquette est en retrait) ; NÉGATIF = le relevé est dans le solide (la maquette est en avant).
// Pour un sol : positif = le relevé est au-dessus du dessus de la dalle.
//
// Module pur : ni PlayCanvas, ni DOM, ni réseau.

const FORMAT_ECARTS = 'artlight.ecarts/1';

// Tolérances proposées (m), liste fermée ; 2 cm par défaut. Au-delà d'ECART_SATURE, teinte saturée.
const TOLERANCES = [0.01, 0.02, 0.03, 0.05] as const;
const TOLERANCE_DEFAUT = 0.02;
const ECART_SATURE = 0.08;

type EtatFace = 'bon' | 'alerte' | 'non-conclu' | 'deduite';
type OrigineFace = 'mesure' | 'deduit' | 'suppose';
type CoteFace = '+' | '-' | 'dessus';
type Rgb01 = [number, number, number];

type FaceEcart = {
    element: string;            // GlobalId de l'élément IFC
    nom: string | null;         // nom lisible, repris du fichier de superposition par le CRM
    face: CoteFace;             // `+` / `-` : faces d'un mur ; `dessus` : dalle de sol
    plan: { point: Rgb01, normale: Rgb01 } | null; // repère IFC ; null en version 1 du moteur
    ecart: number | null;       // décalage d'ensemble signé (m) ; null : trop peu de points
    medianeSignee: number | null;
    medianeAbsolue: number | null;
    p95: number | null;
    parts: { '2cm': number, '4cm': number, '8cm': number } | null;
    points: number;
    vue: number | null;         // part de la face vue par le relevé (0 à 1)
    surface: number | null;     // m², hors parties déclarées non vues
    etat: EtatFace;             // verdict du contrôle du moteur, à sa tolérance
    alertes: string[];
    origine: OrigineFace;
    carreaux: null;
};

type SyntheseEcarts = {
    faces: { total: number, bon: number, alerte: number, nonConclu: number, deduite: number };
    surfaceVue: number | null;
    dansTolerance: number | null;
    points: { n: number, moins2cm: number | null, moins4cm: number | null, moins8cm: number | null };
};

type FichierEcarts = {
    format: typeof FORMAT_ECARTS;
    unite: 'm';
    tolerance: number;
    calcul: { le: string | null, carreauMur: number | null, carreauSol: number | null, pointsMin: number | null };
    faces: FaceEcart[];
    synthese: SyntheseEcarts;
};

type EtatAffiche = 'dans' | 'en-avant' | 'en-retrait' | 'non-conclu' | 'deduite';

const nombre = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const ETATS: readonly EtatFace[] = ['bon', 'alerte', 'non-conclu', 'deduite'];
const ORIGINES: readonly OrigineFace[] = ['mesure', 'deduit', 'suppose'];
const COTES: readonly CoteFace[] = ['+', '-', 'dessus'];

const lirePlan = (v: unknown): FaceEcart['plan'] => {
    if (!v || typeof v !== 'object') return null;
    const o = v as Record<string, unknown>;
    const trois = (a: unknown) => (Array.isArray(a) && a.length === 3 && a.every(x => nombre(x) !== null) ? a as Rgb01 : null);
    const point = trois(o.point), normale = trois(o.normale);
    return point && normale ? { point, normale } : null;
};

const lireFace = (v: unknown): FaceEcart | null => {
    if (!v || typeof v !== 'object') return null;
    const o = v as Record<string, unknown>;
    if (typeof o.element !== 'string' || !o.element) return null;
    if (!COTES.includes(o.face as CoteFace) || !ETATS.includes(o.etat as EtatFace)) return null;
    const p = o.parts as Record<string, unknown> | null | undefined;
    const parts = p && nombre(p['2cm']) !== null && nombre(p['4cm']) !== null && nombre(p['8cm']) !== null ?
        { '2cm': p['2cm'] as number, '4cm': p['4cm'] as number, '8cm': p['8cm'] as number } :
        null;
    return {
        element: o.element,
        nom: typeof o.nom === 'string' && o.nom ? o.nom.slice(0, 200) : null,
        face: o.face as CoteFace,
        plan: lirePlan(o.plan),
        ecart: nombre(o.ecart),
        medianeSignee: nombre(o.medianeSignee),
        medianeAbsolue: nombre(o.medianeAbsolue),
        p95: nombre(o.p95),
        parts,
        points: nombre(o.points) ?? 0,
        vue: nombre(o.vue),
        surface: nombre(o.surface),
        etat: o.etat as EtatFace,
        alertes: Array.isArray(o.alertes) ? o.alertes.filter((x): x is string => typeof x === 'string') : [],
        origine: ORIGINES.includes(o.origine as OrigineFace) ? o.origine as OrigineFace : 'mesure',
        carreaux: null
    };
};

/**
 * Ce que l'écran montre d'une face à une tolérance donnée.
 *
 * @param {Pick<FaceEcart, 'etat' | 'ecart' | 'origine'>} f - La face.
 * @param {number} tolerance - Tolérance (m).
 * @returns {EtatAffiche} `en-avant` : maquette en avant du relevé (écart négatif).
 */
const etatAffiche = (f: Pick<FaceEcart, 'etat' | 'ecart' | 'origine'>, tolerance: number): EtatAffiche => {
    if (f.etat === 'deduite' || f.origine !== 'mesure') return 'deduite';
    if (f.ecart === null) return 'non-conclu';
    if (Math.abs(f.ecart) <= tolerance + 1e-9) return 'dans';
    return f.ecart < 0 ? 'en-avant' : 'en-retrait';
};

/**
 * Synthèse à une tolérance : comptes par verdict, surface vue, part de la surface vue dans la
 * tolérance (faces conclues, pondérées par leur surface vue), parts des points.
 *
 * @param {readonly FaceEcart[]} faces - Les faces.
 * @param {number} tolerance - Tolérance (m).
 * @returns {SyntheseEcarts} La synthèse.
 */
const synthetiser = (faces: readonly FaceEcart[], tolerance: number): SyntheseEcarts => {
    const compte = { total: faces.length, bon: 0, alerte: 0, nonConclu: 0, deduite: 0 };
    let surface = 0, surfaceVue = 0, conclue = 0, dans = 0, n = 0, p2 = 0, p4 = 0, p8 = 0;
    for (const f of faces) {
        if (f.etat === 'bon') compte.bon++;
        else if (f.etat === 'alerte') compte.alerte++;
        else if (f.etat === 'non-conclu') compte.nonConclu++;
        else compte.deduite++;
        const e = etatAffiche(f, tolerance);
        if (e === 'deduite') continue;
        const s = f.surface ?? 0;
        const sv = s * (f.vue ?? 0);
        surface += s;
        surfaceVue += sv;
        if (e !== 'non-conclu') {
            conclue += sv;
            if (e === 'dans') dans += sv;
        }
        if (f.parts && f.points > 0) {
            n += f.points;
            p2 += f.parts['2cm'] * f.points;
            p4 += f.parts['4cm'] * f.points;
            p8 += f.parts['8cm'] * f.points;
        }
    }
    const part = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 1000 : null);
    return {
        faces: compte,
        surfaceVue: part(surfaceVue, surface),
        dansTolerance: part(dans, conclue),
        points: { n, moins2cm: part(p2, n), moins4cm: part(p4, n), moins8cm: part(p8, n) }
    };
};

/**
 * Relit un fichier d'écarts (JSON déjà analysé). Une face mal formée est écartée sans faire
 * tomber les autres.
 *
 * @param {unknown} v - Le JSON.
 * @returns {FichierEcarts | null} Le fichier, ou null s'il n'en est pas un.
 */
const lireEcarts = (v: unknown): FichierEcarts | null => {
    if (!v || typeof v !== 'object') return null;
    const o = v as Record<string, unknown>;
    if (o.format !== FORMAT_ECARTS || !Array.isArray(o.faces)) return null;
    const faces = o.faces.map(lireFace).filter((f): f is FaceEcart => f !== null);
    const c = (o.calcul ?? {}) as Record<string, unknown>;
    const tolerance = nombre(o.tolerance) ?? TOLERANCE_DEFAUT;
    return {
        format: FORMAT_ECARTS,
        unite: 'm',
        tolerance,
        calcul: {
            le: typeof c.le === 'string' ? c.le : null,
            carreauMur: nombre(c.carreauMur),
            carreauSol: nombre(c.carreauSol),
            pointsMin: nombre(c.pointsMin)
        },
        faces,
        synthese: synthetiser(faces, tolerance)
    };
};

// Ordre de gravité pour choisir la face qui colore un élément entier : la plus éloignée du relevé
// l'emporte, puis une face conclue dans la tolérance, puis non conclue, puis déduite.
const rang = (f: FaceEcart, tolerance: number) => {
    const e = etatAffiche(f, tolerance);
    if (e === 'en-avant' || e === 'en-retrait') return 10 + Math.abs(f.ecart ?? 0);
    if (e === 'dans') return 5 + Math.abs(f.ecart ?? 0);
    if (e === 'non-conclu') return 2;
    return 1;
};

/**
 * Les faces de chaque élément, la plus grave d'abord.
 *
 * @param {FichierEcarts} fichier - Le fichier.
 * @param {number} tolerance - Tolérance (m).
 * @returns {Map<string, FaceEcart[]>} Par GlobalId.
 */
const facesParElement = (fichier: FichierEcarts, tolerance: number): Map<string, FaceEcart[]> => {
    const m = new Map<string, FaceEcart[]>();
    for (const f of fichier.faces) {
        const l = m.get(f.element);
        if (l) l.push(f);
        else m.set(f.element, [f]);
    }
    for (const l of m.values()) l.sort((a, b) => rang(b, tolerance) - rang(a, tolerance));
    return m;
};

// Teintes qui se distinguent sans le rouge ni le vert : bleu « en retrait », orange « en avant »,
// graduées de la tolérance à ECART_SATURE ; gris clair dans la tolérance, gris foncé non conclu,
// violet déduit ou supposé.
const COULEURS_ECART = {
    dans: [0.86, 0.88, 0.9],
    enAvant: [0.96, 0.52, 0.04],
    enRetrait: [0.15, 0.45, 0.95],
    nonConclu: [0.36, 0.37, 0.4],
    deduite: [0.58, 0.36, 0.86]
} as const;

/**
 * Couleur d'une face (RVB de 0 à 1).
 *
 * @param {Pick<FaceEcart, 'etat' | 'ecart' | 'origine'>} f - La face.
 * @param {number} tolerance - Tolérance (m).
 * @returns {Rgb01} La couleur.
 */
const couleurEcart = (f: Pick<FaceEcart, 'etat' | 'ecart' | 'origine'>, tolerance: number): Rgb01 => {
    const e = etatAffiche(f, tolerance);
    if (e === 'dans') return [...COULEURS_ECART.dans];
    if (e === 'non-conclu') return [...COULEURS_ECART.nonConclu];
    if (e === 'deduite') return [...COULEURS_ECART.deduite];
    const cible = e === 'en-avant' ? COULEURS_ECART.enAvant : COULEURS_ECART.enRetrait;
    const t = Math.min(1, Math.max(0, (Math.abs(f.ecart ?? 0) - tolerance) / Math.max(1e-6, ECART_SATURE - tolerance)));
    const k = 0.45 + 0.55 * t; // jamais trop pâle : une face hors tolérance se voit tout de suite
    return [0, 1, 2].map(i => COULEURS_ECART.dans[i] + (cible[i] - COULEURS_ECART.dans[i]) * k) as Rgb01;
};

/**
 * Les faces hors tolérance, de la plus éloignée à la moins éloignée.
 *
 * @param {FichierEcarts} fichier - Le fichier.
 * @param {number} tolerance - Tolérance (m).
 * @returns {FaceEcart[]} La liste des écarts.
 */
const facesHorsTolerance = (fichier: FichierEcarts, tolerance: number): FaceEcart[] => {
    return fichier.faces
    .filter((f) => {
        const e = etatAffiche(f, tolerance);
        return e === 'en-avant' || e === 'en-retrait';
    })
    .sort((a, b) => Math.abs(b.ecart ?? 0) - Math.abs(a.ecart ?? 0));
};

const LEGENDE_ECARTS: { cle: EtatAffiche, couleur: readonly number[] }[] = [
    { cle: 'dans', couleur: COULEURS_ECART.dans },
    { cle: 'en-avant', couleur: COULEURS_ECART.enAvant },
    { cle: 'en-retrait', couleur: COULEURS_ECART.enRetrait },
    { cle: 'non-conclu', couleur: COULEURS_ECART.nonConclu },
    { cle: 'deduite', couleur: COULEURS_ECART.deduite }
];

export {
    COULEURS_ECART,
    ECART_SATURE,
    FORMAT_ECARTS,
    LEGENDE_ECARTS,
    TOLERANCES,
    TOLERANCE_DEFAUT,
    couleurEcart,
    etatAffiche,
    facesHorsTolerance,
    facesParElement,
    lireEcarts,
    synthetiser
};
export type { EtatAffiche, FaceEcart, FichierEcarts, Rgb01, SyntheseEcarts };
