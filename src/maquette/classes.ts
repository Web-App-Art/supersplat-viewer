// ARTLIGHT (maquette sur le relevé, TKT-468) : les classes IFC dites en
// français. COPIE de `packages/visualisateur-bim/src/classes.ts` du dépôt
// artlight (libellés des catégories, nom d'une classe au singulier) : à tenir
// en phase. Module pur.

const LIBELLES_CATEGORIES: Record<string, string> = {
    murs: 'Murs',
    mursRideaux: 'Murs-rideaux',
    dalles: 'Dalles et planchers',
    toitures: 'Toitures',
    portes: 'Portes',
    fenetres: 'Fenêtres',
    escaliers: 'Escaliers et rampes',
    gardeCorps: 'Garde-corps',
    poteaux: 'Poteaux',
    poutres: 'Poutres',
    ossatures: 'Ossatures et plaques',
    revetements: 'Revêtements et plafonds',
    fondations: 'Fondations',
    mobilier: 'Mobilier',
    equipements: 'Équipements techniques',
    terrain: 'Terrain',
    generiques: 'Éléments génériques',
    autres: 'Autres éléments',
    espaces: 'Pièces (volumes)',
    ouvertures: 'Ouvertures'
};

// Ordre du panneau « Niveaux et catégories ».
const ORDRE_CATEGORIES = ['murs', 'mursRideaux', 'dalles', 'toitures', 'portes', 'fenetres', 'escaliers', 'gardeCorps', 'poteaux', 'poutres', 'ossatures', 'revetements', 'fondations', 'mobilier', 'equipements', 'terrain', 'generiques', 'autres', 'espaces', 'ouvertures'];

const CLASSES: Record<string, string> = {
    IFCWALL: 'Mur',
    IFCWALLSTANDARDCASE: 'Mur',
    IFCWALLELEMENTEDCASE: 'Mur',
    IFCCURTAINWALL: 'Mur-rideau',
    IFCSLAB: 'Dalle',
    IFCSLABSTANDARDCASE: 'Dalle',
    IFCSLABELEMENTEDCASE: 'Dalle',
    IFCROOF: 'Toiture',
    IFCDOOR: 'Porte',
    IFCDOORSTANDARDCASE: 'Porte',
    IFCWINDOW: 'Fenêtre',
    IFCWINDOWSTANDARDCASE: 'Fenêtre',
    IFCSTAIR: 'Escalier',
    IFCSTAIRFLIGHT: 'Volée d\'escalier',
    IFCRAMP: 'Rampe',
    IFCRAMPFLIGHT: 'Volée de rampe',
    IFCRAILING: 'Garde-corps',
    IFCCOLUMN: 'Poteau',
    IFCCOLUMNSTANDARDCASE: 'Poteau',
    IFCBEAM: 'Poutre',
    IFCBEAMSTANDARDCASE: 'Poutre',
    IFCMEMBER: 'Élément d\'ossature',
    IFCMEMBERSTANDARDCASE: 'Élément d\'ossature',
    IFCPLATE: 'Plaque',
    IFCPLATESTANDARDCASE: 'Plaque',
    IFCCOVERING: 'Revêtement',
    IFCFOOTING: 'Fondation',
    IFCPILE: 'Pieu',
    IFCFURNISHINGELEMENT: 'Mobilier',
    IFCFURNITURE: 'Mobilier',
    IFCSYSTEMFURNITUREELEMENT: 'Mobilier',
    IFCSITE: 'Terrain',
    IFCGEOGRAPHICELEMENT: 'Élément du terrain',
    IFCBUILDINGELEMENTPROXY: 'Élément générique',
    IFCBUILDINGELEMENTPART: 'Partie d\'élément',
    IFCSPACE: 'Pièce',
    IFCOPENINGELEMENT: 'Ouverture',
    IFCOPENINGSTANDARDCASE: 'Ouverture',
    IFCCHIMNEY: 'Cheminée',
    IFCSHADINGDEVICE: 'Protection solaire',
    IFCTRANSPORTELEMENT: 'Ascenseur ou monte-charge'
};

const PREFIXES_EQUIPEMENTS = [
    'IFCFLOW', 'IFCDISTRIBUTION', 'IFCENERGYCONVERSION', 'IFCPIPE',
    'IFCDUCT', 'IFCCABLE', 'IFCSANITARY', 'IFCAIRTERMINAL',
    'IFCLIGHTFIXTURE', 'IFCLAMP', 'IFCOUTLET', 'IFCSWITCHINGDEVICE',
    'IFCVALVE', 'IFCPUMP', 'IFCFAN', 'IFCBOILER',
    'IFCSPACEHEATER', 'IFCELECTRIC', 'IFCFIRESUPPRESSION', 'IFCALARM',
    'IFCSENSOR', 'IFCUNITARYEQUIPMENT', 'IFCAIRTOAIR', 'IFCCHILLER',
    'IFCCOIL', 'IFCTANK', 'IFCSTACKTERMINAL', 'IFCWASTETERMINAL',
    'IFCPROTECTIVEDEVICE', 'IFCJUNCTIONBOX'
];

/**
 * Libellé d'une catégorie (« Murs »).
 *
 * @param {string} cle - Clé de la catégorie.
 * @returns {string} Son libellé, ou la clé si elle est inconnue.
 */
const libelleCategorie = (cle: string): string => LIBELLES_CATEGORIES[cle] ?? cle;

/**
 * Nom d'une classe IFC au singulier (« IFCWALLSTANDARDCASE » → « Mur »). Une
 * classe inconnue garde son nom IFC lisible (« IfcTendon »).
 *
 * @param {string} classe - Classe IFC.
 * @returns {string} Son nom en français.
 */
const nomClasse = (classe: string): string => {
    const c = classe.toUpperCase();
    if (CLASSES[c]) return CLASSES[c];
    if (PREFIXES_EQUIPEMENTS.some(p => c.startsWith(p))) return 'Équipement technique';
    if (!c.startsWith('IFC')) return classe;
    const reste = c.slice(3).toLowerCase();
    return `Ifc${reste.charAt(0).toUpperCase()}${reste.slice(1)}`;
};

export { libelleCategorie, nomClasse, ORDRE_CATEGORIES };
