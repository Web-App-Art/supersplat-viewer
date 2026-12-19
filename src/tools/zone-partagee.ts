// ARTLIGHT (outils v2, lot D, D4) : un tracé de zone partagé par Surface,
// Planéité et Cubature. Chaque outil garde son propre relevé (S1, PL1, V1),
// mais la dernière zone fermée ou corrigée dans l'un se retrouve dans les
// deux autres sans la retracer.
//
// Une zone a un numéro (une zone tracée de nouveau en a un autre) et une
// version, qui monte à chaque correction, tous outils confondus. Un outil
// retient le numéro et la version de ce qu'il montre : à son ouverture, il
// reprend la zone commune si elle est plus récente. Voir docs/outils-v2.md,
// §5.1.

type V3 = [number, number, number];

type LienZone = { id: number; version: number };

type ZoneCommune = LienZone & { points: V3[] };

let courante: ZoneCommune | null = null;
let prochainId = 1;
let horloge = 0;

const copie = (points: V3[]): V3[] => points.map(p => [p[0], p[1], p[2]] as V3);

const sameContour = (a: V3[], b: V3[]) => a.length === b.length && a.every((p, i) => p[0] === b[i][0] && p[1] === b[i][1] && p[2] === b[i][2]);

// Publie le contour d'un outil : une correction de sa zone (lien donné) ou
// une zone nouvelle (lien nul). Rend le lien à retenir.
const publierZone = (lien: LienZone | null, points: V3[]): LienZone => {
    const id = lien?.id ?? prochainId++;
    if (courante && courante.id === id && sameContour(courante.points, points)) {
        return { id, version: courante.version };
    }
    courante = { id, version: ++horloge, points: copie(points) };
    return { id, version: courante.version };
};

// La zone commune, si elle est plus récente que ce que l'outil montre.
const zoneAReprendre = (lien: LienZone | null): ZoneCommune | null => {
    if (!courante) return null;
    if (lien && lien.id === courante.id && lien.version >= courante.version) return null;
    if (lien && lien.id !== courante.id && lien.version >= courante.version) return null;
    return { id: courante.id, version: courante.version, points: copie(courante.points) };
};

// La zone commune est effacée (l'outil qui la portait l'a abandonnée).
const oublierZone = (lien: LienZone | null) => {
    if (lien && courante?.id === lien.id) courante = null;
};

// La Cubature a deux formes, la boîte (par défaut) et le contour : ouverte
// depuis l'onglet d'une zone, elle doit lire cette zone, donc s'ouvrir en
// contour. L'onglet le demande, la Cubature le prend à son ouverture.
let contourDemande = false;

const demanderContour = () => {
    contourDemande = true;
};

const prendreDemandeContour = () => {
    const d = contourDemande;
    contourDemande = false;
    return d;
};

export { publierZone, zoneAReprendre, oublierZone, demanderContour, prendreDemandeContour };
export type { LienZone, ZoneCommune };
