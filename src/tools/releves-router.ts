import { getToolContext } from './context';
import type { ToolMode } from './context';
import type { Releve } from './releves-model';
import { allerAuReleve } from './releves-ui';
import type { PdfSheet } from '../section-pdf';

// ARTLIGHT (lot C) : rouvrir un relevé du carnet dans son outil. Chaque outil
// déclare sa fonction de réouverture ; le panneau « Relevés » et la
// mini-carte passent par ici.

type Ouverture = (r: Releve) => void;

const ouvertures = new Map<ToolMode, Ouverture>();

const enregistrerOuverture = (mode: ToolMode, ouvrir: Ouverture) => {
    ouvertures.set(mode, ouvrir);
};

// Outil d'un relevé.
const outilDe = (r: Releve): ToolMode => {
    switch (r.type) {
        case 'mesure': return 'measureMode';
        case 'point': return 'pointMode';
        case 'coupe': return 'sectionMode';
        default: return r.lecture === 'planeite' ? 'flatnessMeasureMode' : r.lecture === 'cubature' ? 'volumeMeasureMode' : 'areaMeasureMode';
    }
};

// La vue va au relevé et le carnet le sélectionne ; un relevé de l'appareil
// se rouvre en plus dans son outil. Un relevé reçu (lien, Artlight) ne se
// corrige pas : on le duplique d'abord.
const ouvrirReleve = (r: Releve, options: { aller?: boolean; outil?: boolean } = {}) => {
    const ctx = getToolContext();
    if (options.aller !== false) allerAuReleve(ctx.global, r);
    ctx.releves.select(r.id);
    if (options.outil === false || !ctx.releves.isMine(r.id)) return;
    const mode = outilDe(r);
    // visite réglée sur « essentiels » : la vue va au relevé, l'outil ne
    // s'ouvre pas (lot F)
    if (!ctx.toolAllowed(mode)) return;
    ctx.openTool(mode);
    ouvertures.get(mode)?.(r);
};

// Planches PDF des coupes du carnet : l'outil Coupe les dessine pour les
// coupes calculées pendant la visite (celles d'une visite précédente se
// recalculent en les rouvrant).
type Planches = (ids: Set<string>, traitsSeuls: boolean) => Promise<{ planches: PdfSheet[]; ids: Set<string> }>;

let planches: Planches | null = null;

const enregistrerPlanches = (fn: Planches) => {
    planches = fn;
};

const planchesDesCoupes = (ids: Set<string>, traitsSeuls: boolean) => (planches ? planches(ids, traitsSeuls) : Promise.resolve({ planches: [], ids: new Set<string>() }));

export { enregistrerOuverture, ouvrirReleve, outilDe, enregistrerPlanches, planchesDesCoupes };
