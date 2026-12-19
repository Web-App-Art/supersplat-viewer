// ARTLIGHT (outils v2, lot C) : le relevé, le carnet et leurs écritures.
//
// Module PUR (ni DOM, ni playcanvas) : types des relevés, numérotation par
// nature, validation de tout ce qui entre (stockage de l'appareil, lien,
// fichier importé, page hôte), écriture du fichier de relevés et du lien.
// Essayé par tests/releves.test.mjs. Voir docs/outils-v2.md, §4.
//
// Tout est dans le repère du moteur, en mètres ; le repère affiché (UTM,
// Lambert-93, NGF, Relatif…) ne s'applique qu'à l'affichage et aux exports.

type Triple = [number, number, number];

type Origine = 'visiteur' | 'lien' | 'artlight' | 'compte';

type TypeReleve = 'mesure' | 'zone' | 'coupe' | 'point';

type ModeMesure = 'points' | 'chaine' | 'hauteur' | 'mur' | 'angle';

type LectureZone = 'surface' | 'planeite' | 'cubature';

type ModeCoupe = 'verticale' | 'horizontale' | 'points';

// Point de vue d'où le relevé a été fait : la vue y retourne.
type Vue = { position: Triple; cible: Triple };

interface ReleveBase {
    id: string;
    type: TypeReleve;
    nom: string;            // « Façade sud » ; vide : la référence suffit
    ref: string;            // « M1 », « S1 », « PL1 », « V1 », « A-A », « PR1 », « H1 », « P1 »
    visible: boolean;
    cree: string;           // ISO
    modifie: string;        // ISO, pour réunir deux carnets (lot F)
    origine: Origine;
    vue?: Vue;
}

interface ReleveMesure extends ReleveBase {
    type: 'mesure';
    mode: ModeMesure;
    points: Triple[];
    normales?: Triple[];    // Angle : normales des deux surfaces visées
    valeur: number;         // m, ou degrés pour un angle
    grossier?: boolean;     // sondage fait sur le niveau de détail affiché
}

type Reference = { mode: 'sol' | 'points' | 'altitude'; points?: Triple[]; altitude?: number };

// Cubature par boîte (outil actuel) : centre, demi-tailles et cap autour de
// la verticale, en radians. points porte alors l'emprise au sol.
type Boite = { centre: Triple; demiTailles: Triple; cap: number };

interface ReleveZone extends ReleveBase {
    type: 'zone';
    lecture: LectureZone;
    points: Triple[];
    ouvertures: Triple[][];
    reference?: Reference;
    boite?: Boite;
    resultats: Record<string, number>;
}

type PlacementCoupe = { ancre: Triple; long: Triple; normale: Triple; decalage: number; sol: boolean };

type ReglagesCoupe = { epaisseur: number; filtrerIsoles: boolean; exageration: number };

interface ReleveCoupe extends ReleveBase {
    type: 'coupe';
    mode: ModeCoupe;
    trace: Triple[];        // trait de coupe (2 points) ou emprise d'un plan (4 points)
    placement: PlacementCoupe | null;
    extremites: Triple[];   // profil entre deux points : A et B
    haut: Triple;
    poignee: Triple;
    longueurPoignee: number;
    reglages: ReglagesCoupe;
    resultats: Record<string, number>;
}

interface RelevePoint extends ReleveBase {
    type: 'point';
    position: Triple;
}

type Releve = ReleveMesure | ReleveZone | ReleveCoupe | RelevePoint;

// Compteurs par nature : le dernier numéro donné. Jamais redescendus.
type Compteurs = Record<string, number>;

type Supprime = { id: string; le: string };

const FORMAT = 'artlight.releves/1';

interface CarnetFichier {
    format: typeof FORMAT;
    cree?: string;
    vue?: Vue;
    releves: Releve[];
    compteurs: Compteurs;
    supprimes?: Supprime[];
}

const LIMITES = {
    releves: 500,
    sommets: 200,
    nom: 80,
    coordonnee: 1e7,
    lien: 6000,             // caractères après « #releves= »
    lienLu: 20000,          // au-delà, le fragment n'est même pas décodé
    lienDecompresse: 2_000_000,
    fichier: 8_000_000,
    supprimes: 2000
};

// ── Numérotation ──

// Clé de compteur d'un relevé.
const CLES = ['M', 'S', 'PL', 'V', 'P', 'CV', 'PR', 'H'] as const;

type CleCompteur = typeof CLES[number];

const cleDe = (r: Pick<Releve, 'type'> & { lecture?: LectureZone; mode?: string }): CleCompteur => {
    switch (r.type) {
        case 'mesure': return 'M';
        case 'point': return 'P';
        case 'zone': return r.lecture === 'planeite' ? 'PL' : r.lecture === 'cubature' ? 'V' : 'S';
        default: return r.mode === 'points' ? 'PR' : r.mode === 'horizontale' ? 'H' : 'CV';
    }
};

// Lettre d'une coupe verticale : A à Z, puis AA, AB…
const lettre = (n: number): string => (n < 26 ? '' : lettre(Math.floor(n / 26) - 1)) + String.fromCharCode(65 + n % 26);

const refPour = (cle: CleCompteur, n: number): string => {
    if (cle === 'CV') {
        const l = lettre(n - 1);
        return `${l}-${l}`;
    }
    return `${cle}${n}`;
};

// Numéro porté par une référence (« M12 » : 12, « B-B » : 2), ou 0.
const numeroDe = (cle: CleCompteur, ref: string): number => {
    if (cle === 'CV') {
        const m = /^([A-Z]{1,3})-\1$/.exec(ref);
        if (!m) return 0;
        let n = 0;
        for (const c of m[1]) n = n * 26 + (c.charCodeAt(0) - 64);
        return n;
    }
    const m = new RegExp(`^${cle}(\\d{1,6})$`).exec(ref);
    return m ? Number(m[1]) : 0;
};

// Prochaine référence d'une nature ; les compteurs rendus sont neufs.
const refSuivante = (compteurs: Compteurs, cle: CleCompteur): { ref: string; compteurs: Compteurs } => {
    const n = (compteurs[cle] ?? 0) + 1;
    return { ref: refPour(cle, n), compteurs: { ...compteurs, [cle]: n } };
};

// Compteurs relevés au moins au plus grand numéro présent : un relevé
// importé ou reçu ne fait jamais réutiliser une référence.
const compteursAuMoins = (compteurs: Compteurs, releves: Releve[]): Compteurs => {
    const out: Compteurs = { ...compteurs };
    for (const r of releves) {
        const cle = cleDe(r as Releve & { lecture?: LectureZone; mode?: string });
        const n = numeroDe(cle, r.ref);
        if (n > (out[cle] ?? 0)) out[cle] = n;
    }
    return out;
};

// ── Validation ──

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

const nombre = (x: unknown, max = LIMITES.coordonnee): number | null => (
    typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= max ? x : null
);

const triple = (x: unknown): Triple | null => {
    if (!Array.isArray(x) || x.length !== 3) return null;
    const a = nombre(x[0]), b = nombre(x[1]), c = nombre(x[2]);
    return a === null || b === null || c === null ? null : [a, b, c];
};

const triples = (x: unknown, min: number, max = LIMITES.sommets): Triple[] | null => {
    if (!Array.isArray(x) || x.length < min || x.length > max) return null;
    const out: Triple[] = [];
    for (const p of x) {
        const t = triple(p);
        if (!t) return null;
        out.push(t);
    }
    return out;
};

const texte = (x: unknown, max: number): string | null => {
    if (typeof x !== 'string') return null;
    // Caractères de contrôle retirés, espaces resserrés.
    const t = x.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim(); // eslint-disable-line no-control-regex
    return t.length > max ? t.slice(0, max).trim() : t;
};

const date = (x: unknown): string | null => {
    if (typeof x !== 'string' || x.length > 40) return null;
    const t = Date.parse(x);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

const ID_RE = /^[\w-]{1,64}$/;

const ORIGINES: Origine[] = ['visiteur', 'lien', 'artlight', 'compte'];
const MODES_MESURE: ModeMesure[] = ['points', 'chaine', 'hauteur', 'mur', 'angle'];
const LECTURES: LectureZone[] = ['surface', 'planeite', 'cubature'];
const MODES_COUPE: ModeCoupe[] = ['verticale', 'horizontale', 'points'];

const resultats = (x: unknown): Record<string, number> | null => {
    if (x === undefined) return {};
    if (!isObj(x)) return null;
    const out: Record<string, number> = {};
    const keys = Object.keys(x);
    if (keys.length > 40) return null;
    for (const k of keys) {
        if (!/^[a-z][a-z\d]{0,31}$/i.test(k)) return null;
        const v = nombre(x[k], 1e12);
        if (v === null) return null;
        out[k] = v;
    }
    return out;
};

const vue = (x: unknown): Vue | null => {
    if (!isObj(x)) return null;
    const position = triple(x.position), cible = triple(x.cible);
    return position && cible ? { position, cible } : null;
};

// Lit un relevé ; null s'il est mal formé. origine, si elle est donnée,
// remplace celle du texte (un relevé reçu par lien est « reçu par lien »,
// quoi qu'il dise de lui-même).
const lireReleve = (x: unknown, origine?: Origine): Releve | null => {
    if (!isObj(x)) return null;
    const id = typeof x.id === 'string' && ID_RE.test(x.id) ? x.id : null;
    const nom = x.nom === undefined ? '' : texte(x.nom, LIMITES.nom);
    const ref = texte(x.ref, 16);
    const cree = date(x.cree);
    const modifie = x.modifie === undefined ? cree : date(x.modifie);
    if (!id || nom === null || !ref || !cree || !modifie) return null;
    if (x.visible !== undefined && typeof x.visible !== 'boolean') return null;
    let vueLue: Vue | undefined;
    if (x.vue !== undefined) {
        vueLue = vue(x.vue);
        if (!vueLue) return null;
    }
    const base = {
        id,
        nom,
        ref,
        visible: x.visible !== false,
        cree,
        modifie,
        origine: origine ?? (ORIGINES.includes(x.origine as Origine) ? x.origine as Origine : 'visiteur'),
        ...(vueLue ? { vue: vueLue } : {})
    };

    switch (x.type) {
        case 'mesure': {
            const mode = x.mode as ModeMesure;
            if (!MODES_MESURE.includes(mode)) return null;
            const points = triples(x.points, 2);
            const valeur = nombre(x.valeur, 1e7);
            if (!points || valeur === null || valeur < 0) return null;
            if (mode !== 'chaine' && points.length !== 2) return null;
            const r: ReleveMesure = { ...base, type: 'mesure', mode, points, valeur };
            if (mode === 'angle') {
                const normales = triples(x.normales, 2, 2);
                if (!normales || valeur > 180) return null;
                r.normales = normales;
            }
            if (x.grossier === true) r.grossier = true;
            return r;
        }
        case 'zone': {
            const lecture = x.lecture as LectureZone;
            if (!LECTURES.includes(lecture)) return null;
            let boite: Boite | undefined;
            if (x.boite !== undefined) {
                if (lecture !== 'cubature' || !isObj(x.boite)) return null;
                const centre = triple(x.boite.centre), demi = triple(x.boite.demiTailles), cap = nombre(x.boite.cap, 100);
                if (!centre || !demi || cap === null || demi.some(v => v <= 0)) return null;
                boite = { centre, demiTailles: demi, cap };
            }
            const points = triples(x.points, boite ? 0 : 3);
            if (!points) return null;
            const ouvertures: Triple[][] = [];
            let sommets = points.length;
            if (x.ouvertures !== undefined) {
                if (!Array.isArray(x.ouvertures) || x.ouvertures.length > 50) return null;
                for (const o of x.ouvertures) {
                    const t = triples(o, 3);
                    if (!t) return null;
                    sommets += t.length;
                    ouvertures.push(t);
                }
            }
            if (sommets > LIMITES.sommets) return null;
            const res = resultats(x.resultats);
            if (!res) return null;
            const r: ReleveZone = { ...base, type: 'zone', lecture, points, ouvertures, resultats: res };
            if (boite) r.boite = boite;
            if (x.reference !== undefined) {
                const ref0 = x.reference;
                if (!isObj(ref0) || !['sol', 'points', 'altitude'].includes(ref0.mode as string)) return null;
                const reference: Reference = { mode: ref0.mode as Reference['mode'] };
                if (ref0.points !== undefined) {
                    const p = triples(ref0.points, 1, 20);
                    if (!p) return null;
                    reference.points = p;
                }
                if (ref0.altitude !== undefined) {
                    const a = nombre(ref0.altitude);
                    if (a === null) return null;
                    reference.altitude = a;
                }
                r.reference = reference;
            }
            return r;
        }
        case 'coupe': {
            const mode = x.mode as ModeCoupe;
            if (!MODES_COUPE.includes(mode)) return null;
            const trace = triples(x.trace, 2, 8);
            const extremites = triples(x.extremites ?? [], 0, 2);
            const haut = triple(x.haut), poignee = triple(x.poignee);
            const longueurPoignee = nombre(x.longueurPoignee, 1e5);
            if (!trace || !extremites || !haut || !poignee || longueurPoignee === null) return null;
            if (mode === 'points' && extremites.length !== 2) return null;
            let placement: PlacementCoupe | null = null;
            if (x.placement !== null && x.placement !== undefined) {
                const p = x.placement;
                if (!isObj(p)) return null;
                const ancre = triple(p.ancre), long = triple(p.long), normale = triple(p.normale), decalage = nombre(p.decalage);
                if (!ancre || !long || !normale || decalage === null || typeof p.sol !== 'boolean') return null;
                placement = { ancre, long, normale, decalage, sol: p.sol };
            }
            if (mode !== 'points' && !placement) return null;
            const g = x.reglages;
            if (!isObj(g)) return null;
            const epaisseur = nombre(g.epaisseur, 100), exageration = nombre(g.exageration, 1000);
            if (epaisseur === null || epaisseur <= 0 || exageration === null || exageration <= 0 || typeof g.filtrerIsoles !== 'boolean') return null;
            const res = resultats(x.resultats);
            if (!res) return null;
            return {
                ...base,
                type: 'coupe',
                mode,
                trace,
                placement,
                extremites,
                haut,
                poignee,
                longueurPoignee,
                reglages: { epaisseur, filtrerIsoles: g.filtrerIsoles, exageration },
                resultats: res
            };
        }
        case 'point': {
            const position = triple(x.position);
            return position ? { ...base, type: 'point', position } : null;
        }
        default:
            return null;
    }
};

const lireCompteurs = (x: unknown): Compteurs => {
    const out: Compteurs = {};
    if (!isObj(x)) return out;
    for (const cle of CLES) {
        const v = x[cle];
        if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1e6) out[cle] = v;
    }
    return out;
};

type Lecture =
    | { ok: true; carnet: CarnetFichier; ignores: number }
    | { ok: false; raison: 'illisible' | 'format' | 'trop' };

// Lit un carnet (objet déjà analysé). Un relevé mal formé est écarté et
// compté ; le carnet entier est refusé s'il n'en est pas un, ou s'il porte
// plus de 500 relevés.
const lireCarnet = (x: unknown, origine?: Origine): Lecture => {
    if (!isObj(x) || x.format !== FORMAT || !Array.isArray(x.releves)) return { ok: false, raison: 'format' };
    if (x.releves.length > LIMITES.releves) return { ok: false, raison: 'trop' };
    const releves: Releve[] = [];
    const ids = new Set<string>();
    let ignores = 0;
    for (const item of x.releves) {
        const r = lireReleve(item, origine);
        if (!r || ids.has(r.id)) {
            ignores++;
            continue;
        }
        ids.add(r.id);
        releves.push(r);
    }
    const carnet: CarnetFichier = { format: FORMAT, releves, compteurs: compteursAuMoins(lireCompteurs(x.compteurs), releves) };
    const c = date(x.cree);
    if (c) carnet.cree = c;
    const v = x.vue === undefined ? null : vue(x.vue);
    if (v) carnet.vue = v;
    if (Array.isArray(x.supprimes)) {
        const supprimes: Supprime[] = [];
        for (const s of x.supprimes.slice(0, LIMITES.supprimes)) {
            if (!isObj(s) || typeof s.id !== 'string' || !ID_RE.test(s.id)) continue;
            const le = date(s.le);
            if (le) supprimes.push({ id: s.id, le });
        }
        if (supprimes.length) carnet.supprimes = supprimes;
    }
    return { ok: true, carnet, ignores };
};

// Lit le texte d'un fichier ou du stockage : jamais d'exception.
const lireCarnetTexte = (text: string, origine?: Origine): Lecture => {
    if (typeof text !== 'string' || text.length > LIMITES.fichier) return { ok: false, raison: 'illisible' };
    let data: unknown;
    try {
        data = JSON.parse(text);
    } catch {
        return { ok: false, raison: 'illisible' };
    }
    return lireCarnet(data, origine);
};

// ── Écriture ──

const arrondi = (pas: number) => (v: number) => {
    const r = Math.round(v / pas) * pas;
    // −0 et le bruit des flottants : 0,1 + 0,2 s'écrit 0,3
    return Object.is(r, -0) ? 0 : Number(r.toFixed(Math.max(0, Math.ceil(-Math.log10(pas)))));
};

const copieTriple = (t: Triple, f: (v: number) => number): Triple => [f(t[0]), f(t[1]), f(t[2])];

// Copie simple d'un relevé, coordonnées arrondies au pas donné (en m).
const copieReleve = (r: Releve, pas = 1e-6): Releve => {
    const f = arrondi(pas);
    const T = (t: Triple) => copieTriple(t, f);
    const base = { id: r.id, type: r.type, nom: r.nom, ref: r.ref, visible: r.visible, cree: r.cree, modifie: r.modifie, origine: r.origine };
    const v = r.vue ? { vue: { position: T(r.vue.position), cible: T(r.vue.cible) } } : {};
    const res = (x: Record<string, number>) => Object.fromEntries(Object.entries(x).map(([k, n]) => [k, Number(n.toPrecision(12))]));
    switch (r.type) {
        case 'mesure': {
            const out: ReleveMesure = { ...base, ...v, type: 'mesure', mode: r.mode, points: r.points.map(T), valeur: Number(r.valeur.toPrecision(12)) };
            if (r.normales) out.normales = r.normales.map(n => copieTriple(n, arrondi(1e-6)));
            if (r.grossier) out.grossier = true;
            return out;
        }
        case 'zone': {
            const out: ReleveZone = { ...base, ...v, type: 'zone', lecture: r.lecture, points: r.points.map(T), ouvertures: r.ouvertures.map(o => o.map(T)), resultats: res(r.resultats) };
            if (r.boite) out.boite = { centre: T(r.boite.centre), demiTailles: T(r.boite.demiTailles), cap: arrondi(1e-6)(r.boite.cap) };
            if (r.reference) {
                out.reference = { mode: r.reference.mode };
                if (r.reference.points) out.reference.points = r.reference.points.map(T);
                if (r.reference.altitude !== undefined) out.reference.altitude = f(r.reference.altitude);
            }
            return out;
        }
        case 'coupe': {
            const u = arrondi(1e-6);
            const p = r.placement;
            return {
                ...base,
                ...v,
                type: 'coupe',
                mode: r.mode,
                trace: r.trace.map(T),
                placement: p ? { ancre: T(p.ancre), long: copieTriple(p.long, u), normale: copieTriple(p.normale, u), decalage: f(p.decalage), sol: p.sol } : null,
                extremites: r.extremites.map(T),
                haut: copieTriple(r.haut, u),
                poignee: T(r.poignee),
                longueurPoignee: f(r.longueurPoignee),
                reglages: { ...r.reglages },
                resultats: res(r.resultats)
            };
        }
        default:
            return { ...base, ...v, type: 'point', position: T(r.position) };
    }
};

const ecrireCarnet = (releves: Releve[], compteurs: Compteurs, extra: { vue?: Vue; cree?: string; supprimes?: Supprime[] } = {}, pas = 1e-6): CarnetFichier => {
    const carnet: CarnetFichier = {
        format: FORMAT,
        releves: releves.map(r => copieReleve(r, pas)),
        compteurs: compteursAuMoins(lireCompteurs(compteurs), releves)
    };
    if (extra.cree) carnet.cree = extra.cree;
    if (extra.vue) carnet.vue = { position: copieTriple(extra.vue.position, arrondi(pas)), cible: copieTriple(extra.vue.cible, arrondi(pas)) };
    if (extra.supprimes?.length) carnet.supprimes = extra.supprimes.slice(-LIMITES.supprimes);
    return carnet;
};

// ── Lien ──

const toBase64Url = (bytes: Uint8Array): string => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/[=]+$/, '');
};

const fromBase64Url = (text: string): Uint8Array | null => {
    if (!/^[\w-]*$/.test(text)) return null;
    try {
        const s = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - text.length % 4) % 4));
        const out = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
        return out;
    } catch {
        return null;
    }
};

const lireFlux = async (stream: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array | null> => {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        // Lecture séquentielle d'un flux : chaque morceau attend le précédent.
        // eslint-disable-next-line no-await-in-loop
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > max) {
            // eslint-disable-next-line no-await-in-loop
            await reader.cancel().catch((): void => undefined);
            return null;
        }
        chunks.push(value);
    }
    const out = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) {
        out.set(c, o);
        o += c.length;
    }
    return out;
};

const transformer = (bytes: Uint8Array, stream: CompressionStream | DecompressionStream): ReadableStream<Uint8Array> => {
    const writer = stream.writable.getWriter();
    writer.write(bytes as Uint8Array<ArrayBuffer>).catch((): void => undefined);
    writer.close().catch((): void => undefined);
    return stream.readable as ReadableStream<Uint8Array>;
};

// Fragment « releves=… » d'un carnet (coordonnées au dixième de mm), ou
// null s'il dépasse 6 000 caractères.
const encoderLien = async (carnet: CarnetFichier): Promise<string | null> => {
    const json = JSON.stringify(ecrireCarnet(carnet.releves, carnet.compteurs, { vue: carnet.vue }, 1e-4));
    const bytes = await lireFlux(transformer(new TextEncoder().encode(json), new CompressionStream('deflate-raw')), Infinity);
    const text = toBase64Url(bytes);
    return text.length > LIMITES.lien ? null : text;
};

// Lit le texte qui suit « releves= » ; jamais d'exception.
const decoderLien = async (text: string): Promise<Lecture> => {
    if (typeof text !== 'string' || text.length > LIMITES.lienLu) return { ok: false, raison: 'trop' };
    const bytes = fromBase64Url(text);
    if (!bytes || !bytes.length) return { ok: false, raison: 'illisible' };
    try {
        const out = await lireFlux(transformer(bytes, new DecompressionStream('deflate-raw')), LIMITES.lienDecompresse);
        if (!out) return { ok: false, raison: 'trop' };
        return lireCarnetTexte(new TextDecoder('utf-8', { fatal: true }).decode(out), 'lien');
    } catch {
        return { ok: false, raison: 'illisible' };
    }
};

// ── Lectures communes ──

type Grandeur = 'longueur' | 'angle' | 'surface' | 'volume' | 'ecart';

// Valeur qu'on affiche d'un relevé (ligne du carnet, étiquette, exports).
const valeurPrincipale = (r: Releve): { grandeur: Grandeur; valeur: number } | null => {
    switch (r.type) {
        case 'mesure':
            return { grandeur: r.mode === 'angle' ? 'angle' : 'longueur', valeur: r.valeur };
        case 'zone': {
            const k = r.lecture === 'surface' ? 'aire' : r.lecture === 'cubature' ? 'volume' : 'ecartMax';
            const v = r.resultats[k];
            if (v === undefined) return null;
            return { grandeur: r.lecture === 'surface' ? 'surface' : r.lecture === 'cubature' ? 'volume' : 'ecart', valeur: v };
        }
        case 'coupe':
            return r.resultats.longueur === undefined ? null : { grandeur: 'longueur', valeur: r.resultats.longueur };
        default:
            return null;
    }
};

// Sommets à dessiner ou à cadrer : trait d'une mesure, contour d'une zone,
// trace d'une coupe, position d'un point.
const sommetsDe = (r: Releve): Triple[] => {
    switch (r.type) {
        case 'mesure': return r.points;
        case 'zone': return r.points;
        case 'coupe': return r.trace;
        default: return [r.position];
    }
};

const centreDe = (r: Releve): Triple => {
    const pts = sommetsDe(r);
    if (r.type === 'zone' && r.boite) return r.boite.centre;
    const c: Triple = [0, 0, 0];
    for (const p of pts) for (let i = 0; i < 3; i++) c[i] += p[i] / pts.length;
    return c;
};

// Rayon de la sphère qui englobe le relevé autour de son centre.
const rayonDe = (r: Releve): number => {
    const c = centreDe(r);
    let m = 0;
    for (const p of sommetsDe(r)) m = Math.max(m, Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]));
    if (r.type === 'zone' && r.boite) m = Math.max(m, Math.hypot(...r.boite.demiTailles));
    return m;
};

// Nom lisible : « M3 · Façade sud », ou la référence seule.
const titreDe = (r: Pick<Releve, 'ref' | 'nom'>): string => (r.nom ? `${r.ref} · ${r.nom}` : r.ref);

// Identifiant neuf (uuid quand il existe, sinon tiré au hasard).
const nouvelId = (): string => {
    const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (c?.randomUUID) return c.randomUUID();
    return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
};

export {
    FORMAT, LIMITES, CLES,
    cleDe, refPour, numeroDe, refSuivante, compteursAuMoins, lettre,
    lireReleve, lireCarnet, lireCarnetTexte, lireCompteurs, copieReleve, ecrireCarnet,
    encoderLien, decoderLien, toBase64Url, fromBase64Url,
    valeurPrincipale, sommetsDe, centreDe, rayonDe, titreDe, nouvelId
};

export type {
    Triple, Origine, TypeReleve, ModeMesure, LectureZone, ModeCoupe, Vue,
    ReleveBase, ReleveMesure, ReleveZone, ReleveCoupe, RelevePoint, Releve,
    Reference, Boite, PlacementCoupe, ReglagesCoupe, Compteurs, Supprime,
    CarnetFichier, Lecture, Grandeur, CleCompteur
};
