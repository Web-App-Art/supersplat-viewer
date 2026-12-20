// ARTLIGHT (maquette sur le relevé, TKT-468) : ce que la maquette affichée
// prête aux autres outils.
// - Ses sommets et ses arêtes à l'accrochage (aim.ts) : la visée le consulte
//   après les points déjà posés. Les outils visent toujours le relevé : seul
//   le point accroché vient de la maquette.
// - Sa section par le plan de la Coupe (section-tool.ts), tracée sur le
//   profil et exportée sur son propre calque.
// L'outil « Maquette » déclare ses fournisseurs à sa création ; ils ne
// rendent rien tant que la maquette n'est pas affichée. L'événement
// `maquette:dessin` dit que ce qui est dessiné a changé.

type P3 = [number, number, number];

type AccrocheMaquette = { point: P3, sorte: 'sommet' | 'arete' };

type Fournisseur = (origine: P3, direction: P3) => AccrocheMaquette | null;

let fournisseur: Fournisseur | null = null;

/**
 * Déclare (ou retire, avec null) le fournisseur d'accroche de la maquette.
 *
 * @param {Fournisseur | null} f - Fonction qui rend le sommet ou le point d'arête visé.
 */
const definirAccrocheMaquette = (f: Fournisseur | null) => {
    fournisseur = f;
};

/**
 * Sommet ou point d'arête de la maquette sous un rayon, s'il y en a un.
 *
 * @param {P3} origine - Origine du rayon (repère du moteur).
 * @param {P3} direction - Direction unitaire.
 * @returns {AccrocheMaquette | null} Le point, ou null.
 */
const accrocheMaquette = (origine: P3, direction: P3): AccrocheMaquette | null => fournisseur?.(origine, direction) ?? null;

type SegmentMaquette = { a: P3, b: P3 };

type FournisseurCoupe = (point: P3, normale: P3) => SegmentMaquette[];

let fournisseurCoupe: FournisseurCoupe | null = null;

/**
 * Déclare (ou retire, avec null) le fournisseur de la section de la maquette.
 *
 * @param {FournisseurCoupe | null} f - Fonction qui rend les segments de la section.
 */
const definirCoupeMaquette = (f: FournisseurCoupe | null) => {
    fournisseurCoupe = f;
};

/**
 * Section de la maquette affichée par un plan : vide si elle n'est pas affichée.
 *
 * @param {P3} point - Un point du plan (repère du moteur).
 * @param {P3} normale - Normale unitaire du plan.
 * @returns {SegmentMaquette[]} Un segment par triangle coupé.
 */
const coupeMaquette = (point: P3, normale: P3): SegmentMaquette[] => fournisseurCoupe?.(point, normale) ?? [];

export { accrocheMaquette, coupeMaquette, definirAccrocheMaquette, definirCoupeMaquette };
export type { AccrocheMaquette, SegmentMaquette };
