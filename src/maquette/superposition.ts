// ARTLIGHT (maquette BIM sur la visite, lot A) : lecture du fichier de
// superposition `artlight.superposition/1`.
//
// COPIE de `lireSuperposition` du dépôt artlight
// (packages/visualisateur-bim/src/superposition.ts), qui l'écrit à la
// préparation d'une maquette. Les deux doivent lire le même fichier : le banc
// tests/superposition.test.mjs relit un fichier écrit par le package
// (tests/donnees/maison-releve.glb) et compare au résumé qu'il en donne.
//
// Le fichier : un GLB 2.0, une maille par catégorie IFC (murs, dalles…),
// triangles et arêtes vives (LINES), un attribut `_ELEMENT` (float32) qui
// donne l'index de l'élément de chaque sommet. Repère glTF (Y en haut, mètres)
// relatif à `meta.origine`, qui est dans le repère du projet IFC.

type Vec3 = [number, number, number];

type OrigineReleve = 'mesure' | 'deduit' | 'suppose';

type ElementSuperposition = {
    id: string;                 // GlobalId de l'IFC
    tag: string | null;
    classe: string;             // « IFCWALL »
    nom: string | null;
    niveau: number | null;      // index dans `niveaux`
    categorie: string;
    origine?: OrigineReleve;    // lue dans `Artlight_Releve.Origine`
};

type NiveauSuperposition = { nom: string, sol: number | null };

type GeorefSuperposition = {
    crs: string;
    datumVertical: string | null;
    est: number;
    nord: number;
    hauteur: number;
    abscisseX: number;
    ordonneeX: number;
    echelle: number;
};

type MetaSuperposition = {
    format: 'artlight.superposition/1';
    unite: 'm';
    origine: Vec3;
    boite: { min: Vec3, max: Vec3 };
    elements: ElementSuperposition[];
    niveaux: NiveauSuperposition[];
    georef: GeorefSuperposition | null;
    empreinteRepere: string;
    source: { rang: number, octetsIfc: number, moteur: string };
    retirees: string[];
    triangles: number;
};

type CategorieLue = {
    cle: string;
    positions: Float32Array;    // repère du fichier (glTF, relatif à l'origine)
    elements: Float32Array;     // index de l'élément de chaque sommet
    triangles: Uint32Array;
    aretes: Uint32Array;
};

type SuperpositionLue = { meta: MetaSuperposition, categories: CategorieLue[] };

const FORMAT_SUPERPOSITION = 'artlight.superposition/1';

// Au-delà, le téléphone ne dessine que les arêtes.
const TRIANGLES_TELEPHONE_MAX = 150000;

const UNSIGNED_INT = 5125;
const TRIANGLES = 4;
const LINES = 1;

class ErreurSuperposition extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ErreurSuperposition';
    }
}

type JsonGlb = {
    asset?: { extras?: MetaSuperposition };
    meshes?: { name?: string, extras?: { categorie?: string }, primitives: { attributes: Record<string, number>, indices: number, mode?: number }[] }[];
    accessors?: { bufferView: number, componentType: number, count: number, type: string }[];
    bufferViews?: { byteOffset?: number, byteLength: number }[];
};

/**
 * Relit un fichier de superposition. Refuse tout GLB qui n'en est pas un.
 *
 * @param {Uint8Array} octets - Le fichier.
 * @returns {SuperpositionLue} Résumé et géométrie par catégorie.
 */
const lireSuperposition = (octets: Uint8Array): SuperpositionLue => {
    if (octets.length < 20) throw new ErreurSuperposition('fichier trop court');
    const dv = new DataView(octets.buffer, octets.byteOffset, octets.byteLength);
    if (dv.getUint32(0, true) !== 0x46546c67 || dv.getUint32(4, true) !== 2) throw new ErreurSuperposition('pas un GLB 2.0');
    const longueurJson = dv.getUint32(12, true);
    if (dv.getUint32(16, true) !== 0x4e4f534a) throw new ErreurSuperposition('premier bloc qui n\'est pas du JSON');
    const json = JSON.parse(new TextDecoder().decode(octets.subarray(20, 20 + longueurJson))) as JsonGlb;
    const meta = json.asset?.extras;
    if (!meta || meta.format !== FORMAT_SUPERPOSITION) throw new ErreurSuperposition('format inconnu');
    let bin: Uint8Array | null = null;
    const p = 20 + longueurJson;
    if (p + 8 <= octets.length && dv.getUint32(p + 4, true) === 0x004e4942) {
        const l = dv.getUint32(p, true);
        bin = octets.slice(p + 8, p + 8 + l); // copie : alignée, et détachée du fichier
    }
    const lire = (index: number): Float32Array | Uint32Array => {
        const a = json.accessors?.[index];
        const v = a ? json.bufferViews?.[a.bufferView] : undefined;
        if (!a || !v || !bin) throw new ErreurSuperposition('accesseur manquant');
        const n = a.count * (a.type === 'VEC3' ? 3 : 1);
        const debut = v.byteOffset ?? 0;
        if (debut + n * 4 > bin.length) throw new ErreurSuperposition('accesseur hors du fichier');
        return a.componentType === UNSIGNED_INT ? new Uint32Array(bin.buffer, debut, n) : new Float32Array(bin.buffer, debut, n);
    };
    const categories: CategorieLue[] = (json.meshes ?? []).map((m) => {
        const tri = m.primitives.find(pr => (pr.mode ?? TRIANGLES) === TRIANGLES);
        const lig = m.primitives.find(pr => pr.mode === LINES);
        if (!tri) throw new ErreurSuperposition('catégorie sans triangles');
        return {
            cle: m.extras?.categorie ?? m.name ?? 'autres',
            positions: lire(tri.attributes.POSITION) as Float32Array,
            elements: lire(tri.attributes._ELEMENT) as Float32Array,
            triangles: lire(tri.indices) as Uint32Array,
            aretes: lig ? (lire(lig.indices) as Uint32Array) : new Uint32Array(0)
        };
    });
    return { meta, categories };
};

// Repère du fichier (glTF, relatif à l'origine) vers repère du projet IFC.
const versIfc = (p: ArrayLike<number>, origine: ArrayLike<number>): Vec3 => [
    p[0] + origine[0],
    origine[1] - p[2],
    p[1] + origine[2]
];

// Repère du projet IFC vers repère du fichier.
const versGltf = (p: ArrayLike<number>, origine: ArrayLike<number>): Vec3 => [
    p[0] - origine[0],
    p[2] - origine[2],
    -(p[1] - origine[1])
];

export {
    ErreurSuperposition,
    FORMAT_SUPERPOSITION,
    TRIANGLES_TELEPHONE_MAX,
    lireSuperposition,
    versGltf,
    versIfc
};
export type {
    CategorieLue,
    ElementSuperposition,
    GeorefSuperposition,
    MetaSuperposition,
    NiveauSuperposition,
    OrigineReleve,
    SuperpositionLue,
    Vec3
};
