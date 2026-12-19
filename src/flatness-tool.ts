import { BoundingBox, Vec3 } from 'playcanvas';

import { coordsForClipboard, formatCoordsInline } from './coordinates';
import { getLocale } from './localization';
import {
    translator, formatNumber, formatCount, formatLength, readStoredNumber, storeNumber, readStoredText, storeText,
    sceneName, exportBaseName, exportNumber, decimalSeparator, downloadBlob, downloadCsv, createRow, createNote,
    createField, createSegmented, createStepper, createRange, createSwitch, createTabs
} from './tool-panel';
import { ToolPointerHandler } from './tool-pointer-handler';
import {
    worldToScreen, screenToRay, drawEdgeLabel, getSplatCenters, displayedLodInBox, loadFinestCenters, copyTable,
    median, subsample, fitPlaneLS, verticalAxis, ACCENT_COLOR, accentRgba, firstDenseLayer, measureWindow,
    HIDDEN_MIN_POINTS, HIDDEN_MIN_DEPTH, HIDDEN_SIGMAS, RULE_LENGTHS, RULE_MIN_SAMPLES, RULE_MIN_COVERAGE,
    RULE_CELLS_PER_LENGTH, RULE_POINTS_PER_CELL, RULE_MIN_CELL_POINTS, RULE_SPIKE_MIN, WAVE_WIDTHS
} from './tool-utils';
import type { FinestResult, LodUsage, Plane, SplatCenters, WindowResult } from './tool-utils';
import { getToolContext } from './tools/context';
import type { ToolContext } from './tools/context';
import { setEditingReleve } from './tools/overlay';
import type { ReleveZone } from './tools/releves-model';
import { enregistrerOuverture } from './tools/releves-router';
import { toTriple, toVec3, vueCourante } from './tools/releves-ui';
import { addNote } from './tools/shell-dom';
import { fermerContour, ongletsZone, versTriple, versVec3 } from './tools/zone-dessin';
import { oublierZone, publierZone, zoneAReprendre } from './tools/zone-partagee';
import type { LienZone } from './tools/zone-partagee';
import type { Global } from './types';

type FlatnessMeasureState = 'idle' | 'placing' | 'closed';

// Plan de référence des écarts : le plan moyen (planéité), un plan horizontal
// (niveau d'un sol) ou vertical (aplomb d'un mur).
type ReferenceMode = 'mean' | 'horizontal' | 'vertical';

// Grid cell data for heatmap
interface GridData {
    grid: (number | null)[][];  // signed deviation values per cell (null = no data)
    measured: boolean[][];      // true = valeur issue de splats, false = interpolée
    hatched: boolean[][];       // cases estimées montrées hachurées (hors trous d'une case)
    resX: number;
    resY: number;
}

// Position de la grille dans le repère (U, V) du plan : coin et taille des cases.
interface GridGeometry {
    uMin: number;
    vMin: number;
    du: number;
    dv: number;
}

interface FlatnessStats {
    hollow: number;      // écart le plus creux (m, ≤ 0)
    bump: number;        // écart le plus en bosse (m, ≥ 0)
    rms: number;         // écart type au plan (m)
    area: number;        // surface de la zone (m²)
    emptyPct: number;    // part de la zone sans points
    noise: number;       // dispersion typique des splats dans une case (m)
    spikeCells: number;  // cases isolées écartées
}

// Point dans le repère du plan : (u, v) sur le plan, h selon la normale.
interface PlanePoint {
    u: number;
    v: number;
    h: number;
}

interface RuleOk {
    status: 'ok';
    worst: number;              // flèche maximale (m)
    fleches: Float32Array;      // flèche de chaque position de la règle, triée
    cellSize: number;           // pas de la grille de la règle (m)
    noiseFloor: number;         // flèche que le bruit seul produirait (m)
    // Règle la plus défavorable : (u, v) sur le plan de référence, h au-dessus
    // du plan moyen (voir rulePoint).
    start: PlanePoint;
    end: PlanePoint;
    gapSurface: PlanePoint;     // surface sous la flèche maximale
    gapRule: PlanePoint;        // règle au-dessus
}

type RuleResult = RuleOk | {
    status: 'zone-too-small' | 'cells-too-coarse' | 'no-data';
    cellSize: number;
};

// ARTLIGHT (TKT-236) : le plan de référence est ajusté sur le nuage et non plus
// sur les sommets cliqués. Le pointage donne une profondeur moyenne pondérée
// par l'opacité : sur une surface clairsemée (toiture), un sommet peut tomber
// sous la surface ou vers le fond, et un plan passant par les sommets penchait
// alors toute la carte. Les sommets ne servent plus qu'à délimiter la zone.

// Demi-épaisseur de recherche autour du plan des sommets : couvre l'erreur de
// pointage des sommets plus l'épaisseur analysée maximale.
const SEARCH_BAND = 0.6;

// RANSAC : tolérance d'appartenance au plan, taille de l'échantillon, tirages.
const RANSAC_TOL = 0.02;
const RANSAC_SAMPLE = 4000;
const RANSAC_ITERATIONS = 256;
// Écart d'orientation maximal toléré avec le plan des sommets : écarte un mur
// voisin ou une poutre qui entrerait dans la zone.
const RANSAC_MAX_TILT_COS = Math.cos(45 * Math.PI / 180);

// Affinage par moindres carrés : on garde les points à moins de 3 σ (σ estimé
// par la MAD), avec un plancher pour ne pas s'effondrer sur une surface lisse.
const REFINE_ITERATIONS = 5;
const REFINE_SIGMAS = 3;
const REFINE_MIN_TOL = 0.005;

// Demi-épaisseur analysée par défaut, réglable dans le panneau. Au-delà, un
// splat est compté comme hors surface (objet posé, charpente, végétation).
const DEFAULT_BAND = 0.15;
const MIN_BAND_CM = 2;
const MAX_BAND_CM = 50;

// Reflets : un sol vitrifié, un carrelage brillant ou une vitre sont souvent
// modélisés avec une couche de splats fantômes derrière la surface (le reflet
// vu comme une pièce en miroir). Sur l'appartement de Yannick, 54 000 splats
// entre 2 et 12 cm sous le parquet, gros et épais, contre des pastilles fines
// pour la vraie surface. On ne garde que la couche visible depuis
// l'observateur : par case d'environ 4 cm (30 splats), la première fenêtre de
// 2 cm qui contient 30 % des splats de la case en partant de l'observateur.
// Une case en retrait de ses voisines (5 × 5 cases), ou trop peu fournie,
// prend leur niveau. Les splats en retrait de plus de 1,5 cm (ou 3,5 σ de la
// couche) sont écartés. Sur 7 dalles de 1 m du parquet : écart type de 16-24
// à 1-2,5 mm, flèche sous 1 m de 64-177 à 8-16 mm. Sur une toiture en tuiles
// canal synthétique, le relief des tuiles est conservé (seuil calé ici).
// Fenêtre, part et retrait : voir firstDenseLayer (tool-utils.ts).
const HIDDEN_CELL_MIN = 0.04;
const HIDDEN_CELL_POINTS = 30;
const HIDDEN_NEIGHBOR_RADIUS = 2;

// Sens des écarts : + = bosse. Pour une pente de moins de 60° (sol, dalle,
// toiture), la bosse est vers le haut ; pour un mur, vers l'observateur.
const UP_MIN_COS = Math.cos(60 * Math.PI / 180);

// Plan de référence : « Horizontal » n'est proposé que si le plan moyen est à
// moins de 10° de l'horizontale (sol, dalle, chape), « Vertical » que s'il est
// à moins de 10° de la verticale (mur). Entre les deux (toiture, rampe), seul
// le plan moyen a un sens.
const REFERENCE_MAX_TILT = 10 * Math.PI / 180;

// Cases isolées : écart à la médiane des voisines de plus de 4 σ (1 cm au
// moins) et moins de 2 voisines qui le confirment. C'est typiquement un splat
// flottant seul dans sa case ; une bosse ou une marche réelle couvre plusieurs
// cases et reste.
const SPIKE_SIGMAS = 4;
const SPIKE_MIN = 0.01;

// Règle : longueurs, grille et seuils communs avec la coupe (tool-utils.ts) ;
// directions testées (tous les 22,5°).
const RULE_DIRECTIONS = 8;
const RULE_MAX_CELLS = 300000;
const DEFAULT_RULE_LENGTH = 2;
const DEFAULT_TOLERANCE = 0.005;
const RULE_LENGTH_STORAGE_KEY = 'artlight.flatness.rule';
const TAB_STORAGE_KEY = 'artlight.flatness.tab';

type FlatnessTab = 'deviations' | 'rule' | 'settings' | 'export';
const FLATNESS_TABS: FlatnessTab[] = ['deviations', 'rule', 'settings', 'export'];
const TOLERANCE_STORAGE_KEY = 'artlight.flatness.tolerance';

// Flèche produite par le bruit seul, en multiple du bruit d'une case de la
// règle : 6,3 à 7,5 sur des dalles parfaitement planes (bruit de 0,5 à 10 mm).
// Une tolérance plus fine mesure surtout le bruit : on le signale.
const RULE_NOISE_FACTOR = 7;
// Taille des échantillons pour les estimations de dispersion.
const NOISE_SAMPLE = 10000;

// Lissage des tuiles, largeurs proposées : WAVE_WIDTHS (tool-utils.ts). Sur
// une toiture en tuiles canal affaissée de 4 cm (synthétique), lisser sur
// 40 cm donne une flèche de 43,7 mm, sur 20 cm 48,9 mm (les recouvrements
// restent).
// Moyenne gaussienne d'écart type λ/2 : une ondulation de période λ est
// atténuée à moins de 1 % (exp(−2π²σ²/λ²)), une forme de plusieurs mètres
// presque pas.
const WAVE_SIGMA_RATIO = 0.5;
// En dessous d'un tiers de case, le lissage n'a pas d'effet : on s'en passe.
const WAVE_MIN_SIGMA_CELLS = 0.33;

// Palette divergente des écarts, lisible par les daltoniens : bleu (creux),
// gris clair (0), orange (bosse). Construite en OKLCH, même clarté pour −x et
// +x (0,46 aux pôles, 0,96 au centre) et une seule teinte par bras. Vérifiée
// en simulation (Machado 2009) : un creux et une bosse de même valeur restent
// distincts en deutéranopie (ΔE OKLab ≥ 11), protanopie (≥ 10) et tritanopie
// (≥ 13). La même pour la carte, la légende, la vue 3D et l'image PNG.
const PALETTE = ['#24569f', '#3a7fce', '#6dabdf', '#b1d3ec', '#f1f0ed', '#f0c49f', '#e99355', '#ce5d1e', '#95330f'];

// 256 couleurs interpolées entre les paliers, de −échelle à +échelle.
const PALETTE_LUT = (() => {
    const rgb = PALETTE.map(hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)));
    const lut = new Uint8ClampedArray(256 * 3);
    for (let k = 0; k < 256; k++) {
        const x = k / 255 * (rgb.length - 1);
        const i = Math.min(rgb.length - 2, Math.floor(x));
        const f = x - i;
        for (let c = 0; c < 3; c++) lut[k * 3 + c] = Math.round(rgb[i][c] + f * (rgb[i + 1][c] - rgb[i][c]));
    }
    return lut;
})();

const PALETTE_CSS = `linear-gradient(to right, ${PALETTE.map((c, i) => `${c} ${Math.round(i / (PALETTE.length - 1) * 1000) / 10}%`).join(', ')})`;

// Échelle des couleurs : valeurs prédéfinies et bornes du curseur (log).
const SCALE_PRESETS = [0.005, 0.01, 0.02, 0.05, 0.10];
const SCALE_MIN = 0.002;
const SCALE_MAX = 0.30;

// Au-delà, le polygone se ferme de lui-même.
const MAX_POINTS = 16;

// Délai avant de relancer le calcul après le déplacement d'un sommet.
const RECOMPUTE_DELAY = 150;

// Modèles LOD : marge autour de la zone pour le chargement du niveau fin.
const FINEST_MARGIN = 0.25;

// Carte sur la vue 3D : opacité du calque, opacité relative des zones sans
// points (hachurées dans le panneau) et nombre de morceaux par côté. Chaque
// morceau est dessiné en deux triangles à transformation affine : plus il y
// en a, plus la perspective est juste.
const VIEW_MAP_OPACITY = 0.7;
const VIEW_ESTIMATED_ALPHA = 0.45;
const VIEW_MAP_PATCHES = 16;
const VIEW_MAP_STORAGE_KEY = 'artlight.flatness.onview';

// Triangle d'image dessiné à l'écran : transformation affine qui envoie les
// points `src` (pixels de l'image) sur `dst` (pixels CSS), limitée au
// triangle élargi d'un demi-pixel pour ne pas laisser de jour entre voisins.
const drawImageTriangle = (ctx: CanvasRenderingContext2D, image: HTMLCanvasElement, imageW: number, imageH: number,
    src: { x: number; y: number }[], dst: { x: number; y: number }[], dpr: number) => {
    const [s0, s1, s2] = src, [d0, d1, d2] = dst;
    const area = (d1.x - d0.x) * (d2.y - d0.y) - (d2.x - d0.x) * (d1.y - d0.y);
    const denom = s0.x * (s1.y - s2.y) + s1.x * (s2.y - s0.y) + s2.x * (s0.y - s1.y);
    if (Math.abs(area) < 0.01 || Math.abs(denom) < 1e-12) return;

    const solve = (k0: number, k1: number, k2: number) => [
        (k0 * (s1.y - s2.y) + k1 * (s2.y - s0.y) + k2 * (s0.y - s1.y)) / denom,
        (k0 * (s2.x - s1.x) + k1 * (s0.x - s2.x) + k2 * (s1.x - s0.x)) / denom,
        (k0 * (s1.x * s2.y - s2.x * s1.y) + k1 * (s2.x * s0.y - s0.x * s2.y) + k2 * (s0.x * s1.y - s1.x * s0.y)) / denom
    ];
    const [a, c, e] = solve(d0.x, d1.x, d2.x);
    const [b, d, f] = solve(d0.y, d1.y, d2.y);

    const cx = (d0.x + d1.x + d2.x) / 3, cy = (d0.y + d1.y + d2.y) / 3;
    const grow = (p: { x: number; y: number }): [number, number] => {
        const dx = p.x - cx, dy = p.y - cy;
        const len = Math.hypot(dx, dy) || 1;
        return [p.x + dx / len * 0.6, p.y + dy / len * 0.6];
    };

    // Seule la partie utile de l'image, avec une case de marge
    const x0 = Math.max(0, Math.floor(Math.min(s0.x, s1.x, s2.x)) - 1);
    const y0 = Math.max(0, Math.floor(Math.min(s0.y, s1.y, s2.y)) - 1);
    const x1 = Math.min(imageW, Math.ceil(Math.max(s0.x, s1.x, s2.x)) + 1);
    const y1 = Math.min(imageH, Math.ceil(Math.max(s0.y, s1.y, s2.y)) + 1);
    if (x1 <= x0 || y1 <= y0) return;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.beginPath();
    ctx.moveTo(...grow(d0));
    ctx.lineTo(...grow(d1));
    ctx.lineTo(...grow(d2));
    ctx.closePath();
    ctx.clip();
    ctx.transform(a, b, c, d, e, f);
    ctx.drawImage(image, x0, y0, x1 - x0, y1 - y0, x0, y0, x1 - x0, y1 - y0);
    ctx.restore();
};

// Splat retenu, dans le repère du plan de référence : position (pu, pv),
// écart au plan. `fit` : écart au plan moyen, qui sert à trier les splats
// (épaisseur analysée, reflets) quel que soit le plan de référence.
interface KeptPoint {
    dist: number;
    pu: number;
    pv: number;
    fit: number;
}

// Orientation de la caméra au moment du calcul : la carte et le côté de
// l'observateur ne changent pas quand on tourne autour de la zone.
interface ViewSnapshot {
    position: Vec3;
    right: Vec3;
    up: Vec3;
    forward: Vec3;
}

// Générateur pseudo-aléatoire à graine fixe (mulberry32) : deux calculs sur la
// même zone donnent le même plan.
const createRandom = (seed: number) => {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};

// Texte du panneau, de l'aide et des exports (clés artlight.flatness.* des
// fichiers de langue) ; {nom} est remplacé par params.nom.
const tr = translator('artlight.flatness');

const OWNER = 'flatnessMeasureMode';

type FlatnessSnapshot = {
    state: FlatnessMeasureState;
    points: [number, number, number][];
    id: string | null;
};

// Lissage gaussien d'une grille à trous (convolution normalisée, séparable) :
// chaque case mesurée devient la moyenne pondérée des cases mesurées voisines.
// sx, sy : écart type en cases. Les cases vides restent vides.
const smoothGrid = (grid: (number | null)[][], resX: number, resY: number, sx: number, sy: number): (number | null)[][] => {
    const kernel = (sigma: number) => {
        const r = Math.max(1, Math.ceil(3 * sigma));
        const k = new Float64Array(2 * r + 1);
        for (let d = -r; d <= r; d++) k[d + r] = Math.exp(-0.5 * (d / sigma) ** 2);
        return { k, r };
    };
    const kx = kernel(sx), ky = kernel(sy);
    const values = new Float64Array(resX * resY);
    const weights = new Float64Array(resX * resY);

    for (let j = 0; j < resY; j++) {
        for (let i = 0; i < resX; i++) {
            let sv = 0, sw = 0;
            for (let d = -kx.r; d <= kx.r; d++) {
                const v = grid[j][i + d];
                if (v === null || v === undefined) continue;
                const w = kx.k[d + kx.r];
                sv += w * v;
                sw += w;
            }
            values[j * resX + i] = sv;
            weights[j * resX + i] = sw;
        }
    }

    const out: (number | null)[][] = [];
    for (let j = 0; j < resY; j++) {
        const row: (number | null)[] = [];
        for (let i = 0; i < resX; i++) {
            if (grid[j][i] === null) {
                row.push(null);
                continue;
            }
            let sv = 0, sw = 0;
            for (let d = -ky.r; d <= ky.r; d++) {
                const jj = j + d;
                if (jj < 0 || jj >= resY) continue;
                const w = ky.k[d + ky.r];
                sv += w * values[jj * resX + i];
                sw += w * weights[jj * resX + i];
            }
            row.push(sw > 0 ? sv / sw : null);
        }
        out.push(row);
    }
    return out;
};

// Tolérance toujours en mm, comme dans le compteur : « 5 mm », « 12,5 mm ».
const formatTolerance = (m: number) => {
    const mm = Math.round(m * 10000) / 10;
    return `${formatNumber(mm, Number.isInteger(mm) ? 0 : 1)} mm`;
};

class FlatnessTool {
    private global: Global;

    private pointerHandler: ToolPointerHandler;

    private state: FlatnessMeasureState = 'idle';

    // Relevé du carnet qui porte la zone fermée (lot C) : écrit à la
    // fermeture, mis à jour quand le contour ou l'analyse change.
    private releveId: string | null = null;

    private lastSyncKey = '';

    // Zone partagée avec Surface et Cubature (lot D).
    private lien: LienZone | null = null;

    // Panneau réduit aux onglets et à une phrase, tant qu'aucune analyse
    // n'est affichée.
    private idlePanel = false;

    private currentPoints: Vec3[] = [];

    // Sommets au moment du dernier calcul : détecte leur déplacement.
    private analyzedPoints: Vec3[] = [];

    private recomputeTimer: ReturnType<typeof setTimeout> | null = null;

    private view: ViewSnapshot | null = null;

    // Verticale du relevé dans le repère du moteur (voir verticalAxis).
    private up = Vec3.UP.clone();

    // Modèle LOD : niveaux de détail analysés. 'finer' : zone trop grande
    // pour le niveau 0, on a chargé le plus fin possible ; 'loading' : mesure
    // provisoire sur le niveau affiché, un plus fin est en cours de
    // chargement ; 'too-large', 'failed' : on en reste au niveau affiché.
    private lod: { usage: LodUsage; status: 'finest' | 'finer' | 'loading' | 'too-large' | 'failed' } | null = null;

    // Niveau le plus fin chargé, et la zone qu'il couvre.
    private finest: { box: BoundingBox; data: SplatCenters } | null = null;

    private finestRequest = 0;

    // Plan moyen ajusté sur le nuage, normale orientée côté bosse.
    private fittedPlane: Plane | null = null;

    // Plan de référence choisi. S'il n'a pas de sens pour la zone (horizontal
    // sur un mur), c'est le plan moyen qui s'applique ; le choix reste pour
    // la zone suivante.
    private reference: ReferenceMode = 'mean';

    // Plan de référence (repère planeOrigin, planeU, planeV, planeNormal).
    // Horizontal ou vertical, il passe par la médiane des écarts.
    private planeOrigin: Vec3 | null = null;

    private planeNormal: Vec3 | null = null;

    private planeU: Vec3 | null = null;

    private planeV: Vec3 | null = null;

    // Sens de la bosse (+) : vers le haut (sol, toiture) ou vers l'observateur (mur).
    private bumpTowards: 'up' | 'viewer' = 'viewer';

    private gridData: GridData | null = null;

    private gridGeom: GridGeometry | null = null;

    private gridResX = 50;

    private gridResY = 50;

    // Splats candidats (xyz monde) : ceux de la zone, proches du plan des sommets.
    private candidates: Float64Array | null = null;

    // Raw data for post-processing
    private rawGrid: (number | null)[][] | null = null;

    private insideMask: boolean[][] | null = null;

    private polyUV: { u: number; v: number }[] | null = null;

    private rawSplatCount = 0;

    private excludedSplatCount = 0;

    // Splats écartés parce que derrière la surface visible (reflets)
    private hiddenSplatCount = 0;

    private hiddenFilterEnabled = true;

    // Splats retenus, dans le repère du plan : (u, v, écart) entrelacés.
    private keptPoints: Float64Array | null = null;

    // Écart de chaque splat retenu au plan moyen, pour la règle.
    private keptFit: Float64Array | null = null;

    private stats: FlatnessStats | null = null;

    private rule: RuleResult | null = null;

    // Réglages
    private interpolationEnabled = true;

    private bandHalfWidth = DEFAULT_BAND; // meters — splats plus loin du plan exclus

    // Largeur d'ondulation lissée (tuiles, tôle ondulée), 0 = pas de lissage.
    private waveWidth = 0;

    private colorScale = 0.10; // meters — symmetric range [-scale, +scale]

    // Tant que l'utilisateur n'a pas choisi d'échelle, elle suit les données.
    private colorScaleManual = false;

    private ruleLength = readStoredNumber(RULE_LENGTH_STORAGE_KEY, DEFAULT_RULE_LENGTH, v => RULE_LENGTHS.includes(v));

    private tolerance = readStoredNumber(TOLERANCE_STORAGE_KEY, DEFAULT_TOLERANCE, v => v >= 0.0005 && v <= 0.1);

    private overlay: HTMLDivElement | null = null;

    private drawCanvas: HTMLCanvasElement | null = null;

    private active = false;

    private updateHandler: ((dt: number) => void) | null = null;

    private keyHandler: ((event: KeyboardEvent) => void) | null = null;

    // Heatmap panel elements
    private panel: HTMLElement | null = null;

    private banner: HTMLDivElement | null = null;

    private ruleResults: HTMLDivElement | null = null;

    private activeTab = readStoredText(TAB_STORAGE_KEY, 'deviations', v => FLATNESS_TABS.includes(v as FlatnessTab)) as FlatnessTab;

    private heatmapCanvas: HTMLCanvasElement | null = null;

    // Carte plaquée sur la zone dans la vue 3D : calque plein écran, redessiné
    // seulement quand la caméra ou la carte changent.
    private showOnView = readStoredText(VIEW_MAP_STORAGE_KEY, '1', v => v === '0' || v === '1') === '1';

    private mapCanvas: HTMLCanvasElement | null = null;

    private viewMapKey = '';

    // Images de la carte, une case par pixel, et la carte qu'elles représentent.
    private viewTextures: { measured: HTMLCanvasElement; estimated: HTMLCanvasElement | null } | null = null;

    // Calque des zones sans points, composé atténué sur la carte de la vue.
    private estimatedLayer: HTMLCanvasElement | null = null;

    private viewTextureKey = '';

    // Incrémenté à chaque nouvelle carte (postProcessGrid).
    private mapVersion = 0;

    // Valeur survolée, sur la vue ou sur la carte du panneau : position sur
    // le plan de référence.
    private probe: { u: number; v: number; from: 'view' | 'map' } | null = null;

    private probeMarker: HTMLDivElement | null = null;

    private pointerMoveHandler: ((event: PointerEvent) => void) | null = null;

    constructor(global: Global) {
        enregistrerOuverture(OWNER, r => r.type === 'zone' && this.openReleve(r));
        this.global = global;
        this.pointerHandler = new ToolPointerHandler(global, {
            owner: OWNER,
            onCanvasClick: (pos, clientX, clientY) => this.handleClick(pos, clientX, clientY),
            getDraggablePoints: () => (this.state === 'closed' ? this.currentPoints : []),
            getSnapPoints: () => this.currentPoints,
            getAnchor: () => (this.state === 'placing' && this.currentPoints.length ? this.currentPoints[this.currentPoints.length - 1] : null),
            dragOnSurface: () => true,
            isTracing: () => this.state === 'placing',
            removeLastPoint: () => this.undoLastPoint(),
            abandonTracing: () => this.clearAll(),
            closeTracing: () => this.closePolygon(),
            closeLabel: () => this.ctx.say('history.zone-closed'),
            snapshot: () => this.snapshot(),
            restore: s => this.restore(s as FlatnessSnapshot),
            clickLabel: () => this.ctx.say(this.clickWillClose() ? 'history.zone-closed' : 'history.point-added')
        });
    }

    private get ctx(): ToolContext {
        return getToolContext();
    }

    // ── Historique ──

    private snapshot(): FlatnessSnapshot {
        this.sync();
        return { state: this.state, points: this.currentPoints.map(p => [p.x, p.y, p.z]), id: this.releveId };
    }

    private restore(s: FlatnessSnapshot) {
        this.resetAnalysis();
        this.currentPoints = s.points.map(p => new Vec3(p[0], p[1], p[2]));
        this.state = s.state;
        this.releveId = s.id;
        this.lastSyncKey = '';
        this.pointerHandler.reset();
        this.publish();
        if (this.state === 'closed') {
            this.analyze();
            this.showPanel();
        } else {
            this.removePanel();
        }
        this.updateHint();
        this.global.app.renderNextFrame = true;
    }

    // ── Carnet ──

    // Écrit la zone fermée dans le carnet, avec les écarts de la dernière
    // analyse. Une zone dont le relevé a été effacé ailleurs est lâchée.
    private sync() {
        const store = this.ctx.releves;
        if (this.releveId && !store.isMine(this.releveId)) {
            this.releveId = null;
            this.lastSyncKey = '';
            this.clearAll();
            return;
        }
        if (this.state !== 'closed' || this.currentPoints.length < 3) return;
        this.publish();
        const points = this.currentPoints.map(toTriple);
        const resultats: Record<string, number> = {};
        if (this.stats) {
            resultats.ecartMax = Math.max(-this.stats.hollow, this.stats.bump);
            resultats.creux = this.stats.hollow;
            resultats.bosse = this.stats.bump;
            resultats.ecartType = this.stats.rms;
            resultats.aire = this.stats.area;
        }
        if (this.rule?.status === 'ok') resultats.fleche = this.rule.worst;
        const key = JSON.stringify([points, resultats]);
        if (key === this.lastSyncKey && this.releveId) return;
        const old = store.get(this.releveId);
        const centre = points.reduce<[number, number, number]>((c, p) => [c[0] + p[0] / points.length, c[1] + p[1] / points.length, c[2] + p[2] / points.length], [0, 0, 0]);
        const r = store.upsert({
            id: this.releveId ?? undefined,
            type: 'zone',
            lecture: 'planeite',
            points,
            ouvertures: [],
            resultats,
            vue: old?.vue ?? vueCourante(this.global, centre)
        });
        this.releveId = r.id;
        this.lastSyncKey = key;
    }

    // Rouvre une zone du carnet : son contour revient et l'analyse est
    // refaite sur le détail chargé.
    openReleve(r: ReleveZone) {
        this.sync();
        this.resetAnalysis();
        this.releveId = r.id;
        this.lastSyncKey = '';
        this.currentPoints = r.points.map(toVec3);
        this.state = 'closed';
        this.lien = null;
        this.publish();
        this.pointerHandler.reset();
        if (this.active) {
            this.analyze();
            this.showPanel();
            this.updateHint();
        }
        this.global.app.renderNextFrame = true;
    }

    // La zone reste dans le carnet ; une nouvelle commence.
    private startNewZone() {
        this.pointerHandler.track(this.ctx.say('history.zone-new'), () => {
            this.sync();
            this.releveId = null;
            this.lastSyncKey = '';
            this.clearAll();
        });
    }

    // Le prochain clic fermerait-il la zone (près du premier sommet) ?
    private clickWillClose() {
        if (this.state !== 'placing') return false;
        if (this.currentPoints.length + 1 >= MAX_POINTS) return true;
        if (this.currentPoints.length < 3) return false;
        const first = worldToScreen(this.global.camera, this.currentPoints[0]);
        if (first.behind) return false;
        const dx = this.pointerHandler.mouseX - first.x;
        const dy = this.pointerHandler.mouseY - first.y;
        return dx * dx + dy * dy < (this.ctx.isTouch() ? 484 : 400);
    }

    activate() {
        const { app } = this.global;

        this.overlay = document.createElement('div');
        this.overlay.id = 'flatnessMeasureOverlay';
        const ui = document.querySelector('#ui');
        ui.insertBefore(this.overlay, ui.firstChild);

        // Sous le tracé de la zone et de la règle
        this.mapCanvas = document.createElement('canvas');
        this.mapCanvas.style.cssText = `position:fixed;top:0;left:0;pointer-events:none;opacity:${VIEW_MAP_OPACITY};`;
        this.overlay.appendChild(this.mapCanvas);
        this.viewMapKey = '';

        this.drawCanvas = document.createElement('canvas');
        this.drawCanvas.style.cssText = 'position:fixed;top:0;left:0;pointer-events:none;';
        this.overlay.appendChild(this.drawCanvas);

        this.active = true;
        this.updateHint();

        this.pointerHandler.activate();

        // La zone fermée ou corrigée entre-temps en Surface ou en Cubature
        // remplace celle d'ici ; une autre zone commence un autre relevé.
        this.adoptSharedZone();

        // La zone de la fois précédente revient, analysée de nouveau (le
        // détail chargé a pu changer).
        if (this.state === 'closed') {
            this.analyze();
            this.showPanel();
        } else {
            this.showIdlePanel();
        }

        // Retour arrière retire le dernier sommet (Entrée et le double-clic
        // ferment la zone : ToolPointerHandler, commun aux trois lectures).
        this.keyHandler = (event: KeyboardEvent) => {
            const target = event.target as HTMLElement | null;
            if (target?.closest?.('input, textarea, select, [contenteditable]')) return;
            if (this.state !== 'placing') return;
            if (event.key === 'Backspace' || event.key === 'Delete') {
                event.preventDefault();
                this.pointerHandler.track(this.ctx.say('history.point-removed'), () => this.undoLastPoint());
            }
        };
        document.addEventListener('keydown', this.keyHandler);

        // Valeur au survol de la zone dans la vue (souris seulement ; au
        // doigt, un appui sur la zone l'affiche, voir handleClick).
        this.pointerMoveHandler = (event: PointerEvent) => {
            if (event.pointerType !== 'mouse' || this.probe?.from === 'map') return;
            const canvas = app.graphicsDevice.canvas as HTMLCanvasElement;
            const onSurface = event.target === canvas && event.buttons === 0 && this.state === 'closed';
            this.setProbe(onSurface ? this.probeAtScreen(event.clientX, event.clientY) : null);
        };
        document.addEventListener('pointermove', this.pointerMoveHandler);

        this.updateHandler = () => {
            this.syncFromPoints();
            if (!this.pointerHandler.isDragging) this.sync();
            setEditingReleve(OWNER, this.releveId);
            this.render();
        };
        app.on('update', this.updateHandler);
    }

    deactivate() {
        const { app } = this.global;

        if (this.updateHandler) {
            app.off('update', this.updateHandler);
            this.updateHandler = null;
        }

        if (this.keyHandler) {
            document.removeEventListener('keydown', this.keyHandler);
            this.keyHandler = null;
        }

        if (this.pointerMoveHandler) {
            document.removeEventListener('pointermove', this.pointerMoveHandler);
            this.pointerMoveHandler = null;
        }

        this.sync();
        setEditingReleve(OWNER, null);
        this.active = false;
        this.pointerHandler.deactivate();
        this.cancelRecompute();
        this.removePanel();
        this.ctx.hint.clear(OWNER);

        if (this.overlay) {
            this.overlay.remove();
            this.overlay = null;
        }

        this.drawCanvas = null;
        this.mapCanvas = null;
        // La zone tracée reste (elle revient à la réouverture) ; l'analyse,
        // elle, est refaite à ce moment-là.
        this.resetAnalysis();
    }

    destroy() {
        this.deactivate();
        this.pointerHandler.destroy();
    }

    private handleClick(pos: Vec3, clientX: number, clientY: number) {
        if (this.state === 'idle') {
            this.currentPoints = [pos];
            this.state = 'placing';
        } else if (this.state === 'closed') {
            this.pointerHandler.selectedIndex = -1;
            // Au doigt, pas de survol : un appui sur la zone affiche la valeur.
            this.setProbe(this.probeAtWorld(pos));
        } else if (this.state === 'placing') {
            // Snap to first point to close polygon (>= 3 points, within 20px)
            if (this.currentPoints.length >= 3) {
                const firstScreen = worldToScreen(this.global.camera, this.currentPoints[0]);
                if (!firstScreen.behind) {
                    const sdx = clientX - firstScreen.x;
                    const sdy = clientY - firstScreen.y;
                    if (sdx * sdx + sdy * sdy < 400) {
                        this.closePolygon();
                        return;
                    }
                }
            }
            this.currentPoints.push(pos);
            if (this.currentPoints.length >= MAX_POINTS) {
                this.closePolygon();
                return;
            }
        }
        this.updateHint();
    }

    private closePolygon() {
        if (this.state !== 'placing') return;
        const pts = fermerContour(this.currentPoints);
        if (pts.length < 3) return;
        this.currentPoints = pts;
        this.state = 'closed';
        this.lien = null;
        this.publish();
        this.analyze();
        this.sync();
        this.showPanel();
        this.updateHint();
        this.global.app.renderNextFrame = true;
    }

    private undoLastPoint() {
        this.currentPoints.pop();
        if (this.currentPoints.length === 0) this.state = 'idle';
        this.updateHint();
        this.global.app.renderNextFrame = true;
    }

    // Abandonne la zone ; une zone fermée (« Effacer ») quitte le carnet.
    private clearAll() {
        if (this.releveId) this.ctx.releves.remove(this.releveId);
        oublierZone(this.lien);
        this.lien = null;
        this.releveId = null;
        this.lastSyncKey = '';
        this.resetAnalysis();
        this.currentPoints = [];
        this.state = 'idle';
        this.colorScaleManual = false;
        this.removePanel();
        this.pointerHandler.reset();
        this.updateHint();
        this.global.app.renderNextFrame = true;
    }

    private clearFromButton() {
        const ctx = this.ctx;
        const done = this.pointerHandler.track(ctx.say('history.zone-cleared'), () => this.clearAll());
        if (done) ctx.toast.show(ctx.say('flatness.cleared'), { label: ctx.say('history.undo'), onClick: () => ctx.undo() });
    }

    // Oublie l'analyse, garde le tracé.
    private resetAnalysis() {
        this.cancelRecompute();
        this.analyzedPoints = [];
        this.view = null;
        this.fittedPlane = null;
        this.lod = null;
        this.finest = null;
        this.finestRequest++;
        this.planeOrigin = null;
        this.planeNormal = null;
        this.planeU = null;
        this.planeV = null;
        this.gridData = null;
        this.gridGeom = null;
        this.candidates = null;
        this.rawGrid = null;
        this.insideMask = null;
        this.polyUV = null;
        this.rawSplatCount = 0;
        this.excludedSplatCount = 0;
        this.keptPoints = null;
        this.keptFit = null;
        this.stats = null;
        this.rule = null;
        this.probe = null;
    }

    // ── Aide contextuelle en haut de l'écran ──

    private updateHint() {
        if (!this.active) return;
        const ctx = this.ctx;

        const n = this.currentPoints.length;
        const keys = [
            { key: ctx.say('keys.right-click'), label: ctx.say('keys.remove-point') },
            { key: ctx.say('keys.esc'), label: ctx.say('keys.abandon') }
        ];
        if (this.state === 'idle') {
            ctx.hint.set(OWNER, { step: 1, of: 3, text: ctx.say('flatness.hint.idle') });
        } else if (this.state === 'placing' && n < 3) {
            ctx.hint.set(OWNER, { step: 2, of: 3, text: ctx.say('flatness.hint.more', { n: 3 - n }), keys });
        } else if (this.state === 'placing') {
            const close = document.createElement('button');
            close.className = 'tool-btn primary';
            close.textContent = tr('hint.close-button');
            close.addEventListener('click', () => {
                this.pointerHandler.track(ctx.say('history.zone-closed'), () => this.closePolygon());
            });
            ctx.hint.set(OWNER, {
                step: 3,
                of: 3,
                text: ctx.say('flatness.hint.close'),
                keys: [{ key: ctx.say('keys.enter'), label: ctx.say('keys.close-zone') }, ...keys],
                extra: [close]
            });
        } else {
            ctx.hint.set(OWNER, { text: ctx.say('flatness.hint.closed'), keys: [{ key: 'Ctrl Z', label: ctx.say('keys.undo') }] });
        }
    }

    // ── Relance du calcul quand un sommet a été déplacé ──

    private syncFromPoints() {
        if (this.state !== 'closed' || this.pointerHandler.isDragging) return;

        const pts = this.currentPoints;
        const changed = pts.length !== this.analyzedPoints.length ||
            pts.some((p, i) => !p.equals(this.analyzedPoints[i]));
        if (!changed) return;

        this.analyzedPoints = pts.map(p => p.clone());
        this.cancelRecompute();
        this.recomputeTimer = setTimeout(() => {
            this.recomputeTimer = null;
            this.analyze();
            this.showPanel();
            this.global.app.renderNextFrame = true;
        }, RECOMPUTE_DELAY);
    }

    private cancelRecompute() {
        if (this.recomputeTimer) {
            clearTimeout(this.recomputeTimer);
            this.recomputeTimer = null;
        }
    }

    // ── Analyse complète : zone, plan de référence, écarts ──

    // keepView : garder la caméra du calcul précédent (niveau fin arrivé après
    // coup) ; la carte ne tourne pas si l'utilisateur a bougé entre-temps.
    private analyze(keepView = false) {
        this.analyzedPoints = this.currentPoints.map(p => p.clone());
        this.gridData = null;
        this.gridGeom = null;
        this.rawGrid = null;
        this.insideMask = null;
        this.stats = null;
        this.rule = null;
        this.fittedPlane = null;

        if (!keepView || !this.view) {
            const camera = this.global.camera;
            this.view = {
                position: camera.getPosition().clone(),
                right: camera.right.clone(),
                up: camera.up.clone(),
                forward: camera.forward.clone()
            };
        }
        this.up = verticalAxis(this.global);

        const footprint = this.computeFootprintPlane();
        if (!footprint) return;

        const info = this.splatCenters();
        if (!info) return;
        this.candidates = this.gatherCandidates(footprint, info);
        if (!this.candidates) return;

        const plane = this.fitReferencePlane(this.candidates, footprint) ?? footprint;
        this.orientNormal(plane);
        this.fittedPlane = plane;
        this.applyReference();
        this.computeDeviations();
    }

    // Boîte (monde) des splats que l'analyse peut retenir : les sommets et la
    // bande de recherche autour.
    private zoneBox(): BoundingBox {
        const min = new Vec3(Infinity, Infinity, Infinity), max = new Vec3(-Infinity, -Infinity, -Infinity);
        for (const p of this.currentPoints) {
            min.min(p);
            max.max(p);
        }
        const box = new BoundingBox();
        box.setMinMax(min.subScalar(SEARCH_BAND), max.addScalar(SEARCH_BAND));
        return box;
    }

    // Splats à analyser. Modèle LOD : le niveau le plus fin s'il est chargé
    // pour la zone ; sinon le niveau affiché, qui dépend de la distance de la
    // caméra, et on lance le chargement du plus fin.
    private splatCenters(): SplatCenters | null {
        const box = this.zoneBox();
        const finest = this.finest;
        // Un chargement en cours pour une zone précédente est abandonné
        this.finestRequest++;
        if (finest && finest.box.containsPoint(box.getMin()) && finest.box.containsPoint(box.getMax())) {
            this.lod = { usage: finest.data.lod, status: finest.data.lod.min === 0 ? 'finest' : 'finer' };
            return finest.data;
        }

        const info = getSplatCenters(this.global);
        if (!info?.lod) {
            this.lod = null;
            return info;
        }
        const usage = displayedLodInBox(this.global, box) ?? info.lod;
        if (usage.max === 0) {
            this.lod = { usage, status: 'finest' };
        } else {
            this.lod = { usage, status: 'loading' };
            this.requestFinest(box, usage);
        }
        return info;
    }

    // Charge le niveau le plus fin possible sur la zone (élargie de 25 cm :
    // un sommet ajusté de peu ne relance pas le chargement), puis refait
    // l'analyse.
    private requestFinest(box: BoundingBox, displayed: LodUsage) {
        const request = this.finestRequest;
        const cancelled = () => request !== this.finestRequest || this.state !== 'closed';
        const padded = new BoundingBox(box.center.clone(), box.halfExtents.clone().addScalar(FINEST_MARGIN));
        loadFinestCenters(this.global, padded, displayed.min, cancelled)
        .catch((): FinestResult => ({ status: 'failed' }))
        .then((result) => {
            if (cancelled() || this.lod?.status !== 'loading') return;
            if (result.status === 'ok') {
                this.finest = { box: padded, data: result.data };
                this.analyze(true);
            } else {
                this.lod.status = result.status === 'too-large' ? 'too-large' : 'failed';
            }
            this.showPanel();
            this.global.app.renderNextFrame = true;
        });
    }

    // Plans de référence qui ont un sens pour la zone, selon l'orientation du
    // plan moyen.
    private availableReferences(): ReferenceMode[] {
        const fit = this.fittedPlane;
        if (!fit) return ['mean'];
        const tilt = Math.acos(Math.min(1, Math.abs(fit.normal.dot(this.up))));
        if (tilt <= REFERENCE_MAX_TILT) return ['mean', 'horizontal'];
        if (tilt >= Math.PI / 2 - REFERENCE_MAX_TILT) return ['mean', 'vertical'];
        return ['mean'];
    }

    private activeReference(): ReferenceMode {
        return this.availableReferences().includes(this.reference) ? this.reference : 'mean';
    }

    // Orientation du plan de référence, tirée du plan moyen. Sa position
    // (horizontal, vertical) est fixée ensuite sur la médiane des écarts,
    // dans computeDeviations. Les normales gardent le sens de la bosse :
    // vers le haut pour un sol (pente < 10°), vers l'observateur pour un mur.
    private applyReference() {
        const fit = this.fittedPlane;
        if (!fit) return;
        const normal = fit.normal.clone();
        const mode = this.activeReference();
        if (mode === 'horizontal') {
            normal.copy(this.up);
        } else if (mode === 'vertical') {
            const up = normal.dot(this.up);
            normal.sub(this.up.clone().mulScalar(up)).normalize();
        }
        this.setPlane({ origin: fit.origin.clone(), normal });
    }

    // Pente du plan moyen : par rapport à l'horizontale pour un sol ou une
    // toiture, faux aplomb (écart à la verticale) pour un mur. ratio = tangente
    // de l'angle ; lean : +1 si le haut du mur part en arrière, −1 s'il penche
    // vers l'observateur.
    private fittedSlope(): { kind: 'slope' | 'plumb'; ratio: number; angle: number; lean: number } | null {
        const fit = this.fittedPlane;
        if (!fit) return null;
        const up = fit.normal.dot(this.up);
        const cos = Math.min(1, Math.abs(up));
        const sin = Math.sqrt(1 - cos * cos);
        if (this.bumpTowards === 'up') {
            return { kind: 'slope', ratio: sin / Math.max(cos, 1e-9), angle: Math.acos(cos), lean: 0 };
        }
        return { kind: 'plumb', ratio: cos / Math.max(sin, 1e-9), angle: Math.asin(cos), lean: Math.sign(up) };
    }

    // Plan des sommets : ne sert qu'à délimiter la zone et à orienter la recherche.
    private computeFootprintPlane(): Plane | null {
        const pts = this.currentPoints;
        if (pts.length < 3) return null;

        const flat = new Float64Array(pts.length * 3);
        pts.forEach((p, i) => {
            flat[i * 3] = p.x; flat[i * 3 + 1] = p.y; flat[i * 3 + 2] = p.z;
        });
        const indices = pts.map((_, i) => i);

        // Départ de l'itération : la normale du triangle formé par les trois
        // premiers sommets, orientée vers la caméra.
        const hint = new Vec3().cross(new Vec3().sub2(pts[1], pts[0]), new Vec3().sub2(pts[2], pts[0]));
        if (hint.length() < 1e-12) hint.copy(this.global.camera.forward).mulScalar(-1);
        hint.normalize();
        const toCamera = new Vec3().sub2(this.global.camera.getPosition(), pts[0]);
        if (hint.dot(toCamera) < 0) hint.mulScalar(-1);

        const plane = fitPlaneLS(flat, indices, hint);
        if (!plane) return null;

        // Ensure normal points towards camera
        const toCam = new Vec3().sub2(this.global.camera.getPosition(), plane.origin);
        if (toCam.dot(plane.normal) < 0) plane.normal.mulScalar(-1);
        return plane;
    }

    // + = bosse : vers le haut pour une surface peu pentue, vers l'observateur sinon.
    private orientNormal(plane: Plane) {
        const N = plane.normal;
        const up = N.dot(this.up);
        if (Math.abs(up) >= UP_MIN_COS) {
            if (up < 0) N.mulScalar(-1);
            this.bumpTowards = 'up';
        } else {
            const toCamera = new Vec3().sub2(this.view.position, plane.origin);
            if (toCamera.dot(N) < 0) N.mulScalar(-1);
            this.bumpTowards = 'viewer';
        }
    }

    // Base 2D du plan alignée sur la caméra au moment du calcul :
    // U = droite caméra projetée sur le plan (horizontale de la carte ≈ écran),
    // V = N × U, calculé avec la normale tournée vers la caméra pour que la
    // verticale de la carte descende comme l'écran, quel que soit le sens de N.
    // « Vers la caméra » : du plan vers sa position, et non selon sa direction
    // de visée, qui est parallèle au sol quand on regarde à l'horizontale (la
    // carte sortait alors retournée par rapport à la vue).
    private planeBasis(normal: Vec3, origin: Vec3) {
        const view = this.view;
        const toCamera = new Vec3().sub2(view.position, origin);
        const N = normal.dot(toCamera) < 0 ? normal.clone().mulScalar(-1) : normal;
        const camRight = view.right.clone();
        const dotNR = camRight.dot(N);
        const U = new Vec3(camRight.x - dotNR * N.x, camRight.y - dotNR * N.y, camRight.z - dotNR * N.z);
        const uLen = U.length();
        // Surface vue en enfilade (mur longé du regard) : la droite de la
        // caméra est presque selon la normale, sa projection ne donne plus de
        // direction fiable. On prend l'horizontale de la surface, dans le
        // sens de la droite de la caméra.
        const horizontal = new Vec3().cross(this.up, N);
        if (uLen < 0.5 && horizontal.length() > 0.1) {
            U.copy(horizontal.normalize());
            if (U.dot(camRight) < 0) U.mulScalar(-1);
        } else if (uLen < 1e-10) {
            // Camera looking straight at the plane normal — fallback
            const camUp = view.up.clone();
            const dotNU = camUp.dot(N);
            U.set(camUp.x - dotNU * N.x, camUp.y - dotNU * N.y, camUp.z - dotNU * N.z).normalize();
        } else {
            U.mulScalar(1 / uLen);
        }
        const V = new Vec3().cross(U, N).normalize();
        return { U, V };
    }

    private setPlane(plane: Plane) {
        this.planeOrigin = plane.origin;
        this.planeNormal = plane.normal;
        const { U, V } = this.planeBasis(plane.normal, plane.origin);
        this.planeU = U;
        this.planeV = V;
    }

    private projectPolygon(O: Vec3, U: Vec3, V: Vec3) {
        return this.currentPoints.map((p) => {
            const dx = p.x - O.x, dy = p.y - O.y, dz = p.z - O.z;
            return { u: dx * U.x + dy * U.y + dz * U.z, v: dx * V.x + dy * V.y + dz * V.z };
        });
    }

    // Point du repère du plan → monde.
    private toWorld(p: PlanePoint): Vec3 {
        const O = this.planeOrigin, U = this.planeU, V = this.planeV, N = this.planeNormal;
        return new Vec3(
            O.x + U.x * p.u + V.x * p.v + N.x * p.h,
            O.y + U.y * p.u + V.y * p.v + N.y * p.h,
            O.z + U.z * p.u + V.z * p.v + N.z * p.h
        );
    }

    // Splats de la zone (polygone projeté sur le plan des sommets) à moins de
    // SEARCH_BAND de ce plan, en coordonnées monde.
    private gatherCandidates(footprint: Plane, info: SplatCenters): Float64Array | null {
        const { centers, numSplats, worldMatrix: m } = info;
        const O = footprint.origin;
        const N = footprint.normal;
        const { U, V } = this.planeBasis(N, O);
        const polyUV = this.projectPolygon(O, U, V);

        let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
        for (const q of polyUV) {
            if (q.u < uMin) uMin = q.u; if (q.u > uMax) uMax = q.u;
            if (q.v < vMin) vMin = q.v; if (q.v > vMax) vMax = q.v;
        }

        const out: number[] = [];
        for (let i = 0; i < numSplats; i++) {
            const idx = i * 3;
            const lx = centers[idx], ly = centers[idx + 1], lz = centers[idx + 2];
            const wx = m[0] * lx + m[4] * ly + m[8] * lz + m[12];
            const wy = m[1] * lx + m[5] * ly + m[9] * lz + m[13];
            const wz = m[2] * lx + m[6] * ly + m[10] * lz + m[14];
            const dx = wx - O.x, dy = wy - O.y, dz = wz - O.z;
            const dist = dx * N.x + dy * N.y + dz * N.z;
            if (Math.abs(dist) > SEARCH_BAND) continue;
            const pu = dx * U.x + dy * U.y + dz * U.z;
            const pv = dx * V.x + dy * V.y + dz * V.z;
            if (pu < uMin || pu > uMax || pv < vMin || pv > vMax) continue;
            if (!this.pointInPolygon(pu, pv, polyUV)) continue;
            out.push(wx, wy, wz);
        }

        return out.length >= 9 ? new Float64Array(out) : null;
    }

    // Plan de référence robuste : RANSAC sur un échantillon pour trouver la
    // surface dominante (sans se laisser tirer par la charpente, un objet posé
    // ou des splats isolés), puis moindres carrés sur ses points proches.
    private fitReferencePlane(pts: Float64Array, footprint: Plane): Plane | null {
        const count = pts.length / 3;
        const random = createRandom(0x236);
        const N0 = footprint.normal;

        // Échantillon : indices tirés sans remise partielle (suffisant ici).
        const sampleSize = Math.min(count, RANSAC_SAMPLE);
        const sample = new Uint32Array(sampleSize);
        for (let k = 0; k < sampleSize; k++) {
            sample[k] = sampleSize === count ? k : Math.floor(random() * count);
        }

        let bestInliers = 0;
        let best: Plane | null = null;
        const a = new Vec3(), b = new Vec3(), c = new Vec3(), n = new Vec3();

        for (let iter = 0; iter < RANSAC_ITERATIONS; iter++) {
            const i0 = sample[Math.floor(random() * sampleSize)] * 3;
            const i1 = sample[Math.floor(random() * sampleSize)] * 3;
            const i2 = sample[Math.floor(random() * sampleSize)] * 3;
            a.set(pts[i0], pts[i0 + 1], pts[i0 + 2]);
            b.set(pts[i1] - a.x, pts[i1 + 1] - a.y, pts[i1 + 2] - a.z);
            c.set(pts[i2] - a.x, pts[i2 + 1] - a.y, pts[i2 + 2] - a.z);
            n.cross(b, c);
            const len = n.length();
            if (len < 1e-9) continue;
            n.mulScalar(1 / len);
            if (Math.abs(n.dot(N0)) < RANSAC_MAX_TILT_COS) continue;

            let inliers = 0;
            for (let k = 0; k < sampleSize; k++) {
                const j = sample[k] * 3;
                const d = (pts[j] - a.x) * n.x + (pts[j + 1] - a.y) * n.y + (pts[j + 2] - a.z) * n.z;
                if (Math.abs(d) < RANSAC_TOL) inliers++;
            }
            if (inliers > bestInliers) {
                bestInliers = inliers;
                best = { origin: a.clone(), normal: n.clone() };
            }
        }

        if (!best) return null;
        if (best.normal.dot(N0) < 0) best.normal.mulScalar(-1);

        // Affinage : moindres carrés sur les points proches, tolérance resserrée
        // à chaque passe selon la dispersion mesurée.
        let plane = best;
        let tol = RANSAC_TOL;
        for (let iter = 0; iter < REFINE_ITERATIONS; iter++) {
            const inliers: number[] = [];
            const residuals: number[] = [];
            const O = plane.origin, N = plane.normal;
            for (let k = 0; k < count; k++) {
                const j = k * 3;
                const d = (pts[j] - O.x) * N.x + (pts[j + 1] - O.y) * N.y + (pts[j + 2] - O.z) * N.z;
                if (Math.abs(d) < tol) {
                    inliers.push(k);
                    residuals.push(d);
                }
            }
            const refined = fitPlaneLS(pts, inliers, N0);
            if (!refined) break;
            plane = refined;

            const sub = subsample(residuals, NOISE_SAMPLE);
            const med = median(sub);
            const sigma = 1.4826 * median(sub.map(r => Math.abs(r - med)));
            tol = Math.max(REFINE_SIGMAS * sigma, REFINE_MIN_TOL);
        }

        return plane;
    }

    // ── Point-in-polygon test (winding number) ──

    private pointInPolygon(pu: number, pv: number, polyUV: { u: number; v: number }[]): boolean {
        let winding = 0;
        const n = polyUV.length;
        for (let i = 0; i < n; i++) {
            const a = polyUV[i];
            const b = polyUV[(i + 1) % n];
            if (a.v <= pv) {
                if (b.v > pv) {
                    const cross = (b.u - a.u) * (pv - a.v) - (pu - a.u) * (b.v - a.v);
                    if (cross > 0) winding++;
                }
            } else {
                if (b.v <= pv) {
                    const cross = (b.u - a.u) * (pv - a.v) - (pu - a.u) * (b.v - a.v);
                    if (cross < 0) winding--;
                }
            }
        }
        return winding !== 0;
    }

    // ── Écarts au plan de référence, rangés dans la grille ──

    // Les splats sont triés selon leur écart au plan moyen (épaisseur
    // analysée, reflets), puis mesurés par rapport au plan de référence.
    private computeDeviations() {
        this.gridData = null;
        this.stats = null;
        this.rule = null;
        const fit = this.fittedPlane;
        if (!fit || !this.planeOrigin || !this.planeNormal || !this.planeU || !this.planeV || !this.candidates) return;

        const pts = this.candidates;
        const mode = this.activeReference();
        // Le plan peut être recalé plus bas sur la médiane des écarts.
        this.planeOrigin = fit.origin.clone();
        const O = this.planeOrigin;
        const N = this.planeNormal;
        const U = this.planeU;
        const V = this.planeV;
        const Of = fit.origin, Nf = fit.normal;
        const band = this.bandHalfWidth;

        // Polygone projeté sur le plan de référence
        const polyUV = this.projectPolygon(O, U, V);
        this.polyUV = polyUV;

        // Compute UV bounding box of the polygon
        let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
        for (const q of polyUV) {
            if (q.u < uMin) uMin = q.u; if (q.u > uMax) uMax = q.u;
            if (q.v < vMin) vMin = q.v; if (q.v > vMax) vMax = q.v;
        }
        const uRange = uMax - uMin;
        const vRange = vMax - vMin;
        if (uRange < 1e-6 || vRange < 1e-6) return;

        let kept: KeptPoint[] = [];
        let excluded = 0;
        for (let k = 0; k < pts.length; k += 3) {
            const dx = pts[k] - O.x, dy = pts[k + 1] - O.y, dz = pts[k + 2] - O.z;
            const pu = dx * U.x + dy * U.y + dz * U.z;
            const pv = dx * V.x + dy * V.y + dz * V.z;
            if (pu < uMin || pu > uMax || pv < vMin || pv > vMax) continue;
            if (!this.pointInPolygon(pu, pv, polyUV)) continue;
            const fitDist = (pts[k] - Of.x) * Nf.x + (pts[k + 1] - Of.y) * Nf.y + (pts[k + 2] - Of.z) * Nf.z;
            if (Math.abs(fitDist) > band) {
                excluded++;
                continue;
            }
            kept.push({ dist: dx * N.x + dy * N.y + dz * N.z, pu, pv, fit: fitDist });
        }

        this.excludedSplatCount = excluded;
        this.hiddenSplatCount = 0;
        if (this.hiddenFilterEnabled && kept.length > 0) {
            let polyArea = 0;
            for (let i = 0; i < polyUV.length; i++) {
                const a = polyUV[i], b = polyUV[(i + 1) % polyUV.length];
                polyArea += a.u * b.v - b.u * a.v;
            }
            const toCamera = new Vec3().sub2(this.view.position, Of);
            const visible = this.removeHiddenLayer(kept, toCamera.dot(Nf) >= 0 ? 1 : -1, Math.abs(polyArea) / 2, uMin, vMin, uRange, vRange);
            this.hiddenSplatCount = kept.length - visible.length;
            kept = visible;
        }
        this.rawSplatCount = kept.length;
        if (kept.length === 0) return;

        this.keptPoints = new Float64Array(kept.length * 3);
        this.keptFit = new Float64Array(kept.length);
        kept.forEach((s, k) => {
            this.keptPoints[k * 3] = s.pu;
            this.keptPoints[k * 3 + 1] = s.pv;
            this.keptPoints[k * 3 + 2] = s.dist;
            this.keptFit[k] = s.fit;
        });

        // Adaptive resolution with aspect ratio: target ~3 splats per cell
        const TARGET_SPLATS_PER_CELL = 3;
        const totalCells = kept.length / TARGET_SPLATS_PER_CELL;
        const aspect = uRange / vRange;
        // resX * resY ≈ totalCells, resX/resY ≈ aspect
        const resY = Math.max(20, Math.min(200, Math.round(Math.sqrt(totalCells / aspect))));
        const resX = Math.max(20, Math.min(200, Math.round(resY * aspect)));
        this.gridResX = resX;
        this.gridResY = resY;
        const du = uRange / resX, dv = vRange / resY;
        this.gridGeom = { uMin, vMin, du, dv };

        // Bucket into grid. Écarts au plan moyen à part, pour le bruit : sur
        // un sol en pente mesuré au plan horizontal, la pente à l'intérieur
        // d'une case ne doit pas compter comme du bruit.
        const gridValues: number[][] = new Array(resX * resY);
        const gridFit: number[][] = new Array(resX * resY);
        for (let k = 0; k < resX * resY; k++) {
            gridValues[k] = [];
            gridFit[k] = [];
        }

        for (const s of kept) {
            const gi = Math.min(Math.floor((s.pu - uMin) / uRange * resX), resX - 1);
            const gj = Math.min(Math.floor((s.pv - vMin) / vRange * resY), resY - 1);
            gridValues[gj * resX + gi].push(s.dist);
            gridFit[gj * resX + gi].push(s.fit);
        }

        // Build raw grid with MEDIAN signed deviation per cell, and the noise:
        // écarts des splats à la moyenne de leur case, corrigés du biais des
        // petits effectifs (√(n / (n − 1))), puis MAD de l'ensemble. La MAD
        // case par case sous-estimait le bruit avec 2 ou 3 splats par case.
        const rawGrid: (number | null)[][] = [];
        const residuals: number[] = [];
        for (let j = 0; j < resY; j++) {
            const row: (number | null)[] = [];
            for (let i = 0; i < resX; i++) {
                const vals = gridValues[j * resX + i];
                if (vals.length === 0) {
                    row.push(null);
                    continue;
                }
                row.push(median(vals));
                if (vals.length >= 2) {
                    const fits = gridFit[j * resX + i];
                    let mean = 0;
                    for (const v of fits) mean += v;
                    mean /= fits.length;
                    const correction = Math.sqrt(fits.length / (fits.length - 1));
                    for (const v of fits) residuals.push((v - mean) * correction);
                }
            }
            rawGrid.push(row);
        }
        const noise = 1.4826 * median(subsample(residuals, NOISE_SAMPLE).map(r => Math.abs(r)));

        const spikeCells = this.removeSpikes(rawGrid, resX, resY);

        // Lissage des tuiles : l'ondulation disparaît, la forme du pan reste.
        let grid = rawGrid;
        if (this.waveWidth > 0) {
            const sigma = this.waveWidth * WAVE_SIGMA_RATIO;
            if (sigma / Math.max(du, dv) >= WAVE_MIN_SIGMA_CELLS) {
                grid = smoothGrid(rawGrid, resX, resY, sigma / du, sigma / dv);
            }
        }

        // Le plan passe par la médiane des cases (chaque partie de la zone
        // compte selon sa surface, pas selon sa densité de points) :
        // - horizontal ou vertical ;
        // - tuiles lissées : sur des tuiles canal, le plan moyen s'accroche au
        //   creux des tuiles, la carte lissée sortait toute du côté bosse.
        // La règle, insensible à ce décalage, n'en dépend pas.
        if (mode !== 'mean' || grid !== rawGrid) {
            const values: number[] = [];
            for (const row of grid) {
                for (const v of row) if (v !== null) values.push(v);
            }
            const offset = median(values);
            for (const row of grid) {
                for (let i = 0; i < resX; i++) if (row[i] !== null) row[i] -= offset;
            }
            for (let k = 2; k < this.keptPoints.length; k += 3) this.keptPoints[k] -= offset;
            O.add(N.clone().mulScalar(offset));
        }

        // Build inside mask
        const insideMask: boolean[][] = [];
        for (let j = 0; j < resY; j++) {
            const row: boolean[] = [];
            for (let i = 0; i < resX; i++) {
                const cellU = uMin + (i + 0.5) / resX * uRange;
                const cellV = vMin + (j + 0.5) / resY * vRange;
                row.push(this.pointInPolygon(cellU, cellV, polyUV));
            }
            insideMask.push(row);
        }

        // Statistiques sur les cases mesurées de la zone
        const cellValues: number[] = [];
        let insideCells = 0;
        for (let j = 0; j < resY; j++) {
            for (let i = 0; i < resX; i++) {
                if (!insideMask[j][i]) continue;
                insideCells++;
                if (grid[j][i] !== null) cellValues.push(grid[j][i]);
            }
        }
        if (cellValues.length === 0) return;

        let hollow = Infinity, bump = -Infinity, sumSq = 0;
        for (const v of cellValues) {
            if (v < hollow) hollow = v;
            if (v > bump) bump = v;
            sumSq += v * v;
        }

        // Surface de la zone projetée sur le plan moyen : la même quel que soit
        // le plan de référence.
        const areaVec = new Vec3();
        const pts3 = this.currentPoints;
        for (let i = 0; i < pts3.length; i++) {
            areaVec.add(new Vec3().cross(pts3[i], pts3[(i + 1) % pts3.length]));
        }
        const area = areaVec.dot(Nf);

        this.stats = {
            hollow: Math.min(0, hollow),
            bump: Math.max(0, bump),
            rms: Math.sqrt(sumSq / cellValues.length),
            area: Math.abs(area) / 2,
            emptyPct: insideCells > 0 ? (insideCells - cellValues.length) / insideCells * 100 : 0,
            noise,
            spikeCells
        };

        // Échelle automatique : la plus petite valeur prédéfinie qui couvre
        // 98 % des écarts, tant que l'utilisateur n'en a pas choisi.
        if (!this.colorScaleManual) {
            const abs = cellValues.map(v => Math.abs(v)).sort((a, b) => a - b);
            const p98 = abs[Math.min(abs.length - 1, Math.floor(0.98 * abs.length))];
            this.colorScale = SCALE_PRESETS.find(s => s >= p98) ?? Math.min(SCALE_MAX, Math.ceil(p98 * 100) / 100);
        }

        this.rawGrid = grid;
        this.insideMask = insideMask;

        this.postProcessGrid();
        this.computeRule();
    }

    // Ne garde que la couche visible depuis l'observateur (voir HIDDEN_*),
    // d'après l'écart au plan moyen des splats (`fit`).
    // side : +1 si l'observateur est du côté de sa normale, −1 sinon.
    private removeHiddenLayer(points: KeptPoint[], side: number, area: number,
        uMin: number, vMin: number, uRange: number, vRange: number): KeptPoint[] {
        const density = points.length / Math.max(area, 1e-6);
        const cell = Math.max(HIDDEN_CELL_MIN, Math.sqrt(HIDDEN_CELL_POINTS / density));
        const resX = Math.max(1, Math.ceil(uRange / cell));
        const resY = Math.max(1, Math.ceil(vRange / cell));
        const cellOf = (p: KeptPoint) => Math.min(resY - 1, Math.max(0, Math.floor((p.pv - vMin) / cell))) * resX +
            Math.min(resX - 1, Math.max(0, Math.floor((p.pu - uMin) / cell)));

        // Écart compté vers l'observateur : plus grand = plus près de lui
        const buckets: number[][] = new Array(resX * resY);
        for (let k = 0; k < resX * resY; k++) buckets[k] = [];
        for (const p of points) buckets[cellOf(p)].push(side * p.fit);

        // 1. Niveau de la première couche dense en partant de l'observateur
        const levels = new Float64Array(resX * resY).fill(NaN);
        const residuals: number[] = [];
        for (let k = 0; k < buckets.length; k++) {
            const b = buckets[k];
            if (b.length < HIDDEN_MIN_POINTS) continue;
            b.sort((x, y) => y - x);
            const layer = firstDenseLayer(b);
            if (!layer) continue;
            const level = median(layer);
            levels[k] = level;
            for (const v of layer) residuals.push(v - level);
        }
        if (residuals.length === 0) return points;

        const sigma = 1.4826 * median(subsample(residuals, NOISE_SAMPLE).map(r => Math.abs(r)));
        const depth = Math.max(HIDDEN_MIN_DEPTH, HIDDEN_SIGMAS * sigma);

        // 2. Case en retrait de ses voisines (tache de reflet sans surface
        // au-dessus), ou trop peu fournie pour avoir un niveau (la surface y
        // est clairsemée, le reflet parfois majoritaire) : elle prend le
        // niveau de ses voisines.
        const fixed = levels.slice();
        const neighbors: number[] = [];
        const r = HIDDEN_NEIGHBOR_RADIUS;
        for (let j = 0; j < resY; j++) {
            for (let i = 0; i < resX; i++) {
                const level = levels[j * resX + i];
                neighbors.length = 0;
                for (let dj = -r; dj <= r; dj++) {
                    for (let di = -r; di <= r; di++) {
                        const ni = i + di, nj = j + dj;
                        if ((di === 0 && dj === 0) || ni < 0 || ni >= resX || nj < 0 || nj >= resY) continue;
                        const nl = levels[nj * resX + ni];
                        if (!Number.isNaN(nl)) neighbors.push(nl);
                    }
                }
                if (Number.isNaN(level)) {
                    if (neighbors.length >= 3) fixed[j * resX + i] = median(neighbors);
                    continue;
                }
                if (neighbors.length < 6) continue;
                const around = median(neighbors);
                if (level < around - depth) fixed[j * resX + i] = around;
            }
        }

        // 3. Écarter ce qui est en retrait de la couche visible
        return points.filter((p) => {
            const level = fixed[cellOf(p)];
            return Number.isNaN(level) || side * p.fit >= level - depth;
        });
    }

    // Écarte les cases isolées : un splat flottant seul dans sa case donne une
    // valeur loin de ses voisines, sans voisine pour la confirmer. Retourne le
    // nombre de cases écartées.
    private removeSpikes(grid: (number | null)[][], resX: number, resY: number, minThreshold = SPIKE_MIN): number {
        const deltas = new Float64Array(resX * resY).fill(NaN);
        const absDeltas: number[] = [];
        const neighbors: number[] = [];

        for (let j = 0; j < resY; j++) {
            for (let i = 0; i < resX; i++) {
                const v = grid[j][i];
                if (v === null) continue;
                neighbors.length = 0;
                for (let dj = -1; dj <= 1; dj++) {
                    for (let di = -1; di <= 1; di++) {
                        if (di === 0 && dj === 0) continue;
                        const nv = grid[j + dj]?.[i + di];
                        if (nv !== null && nv !== undefined) neighbors.push(nv);
                    }
                }
                if (neighbors.length < 3) continue;
                const d = v - median(neighbors);
                deltas[j * resX + i] = d;
                absDeltas.push(Math.abs(d));
            }
        }
        if (absDeltas.length < 10) return 0;

        const threshold = Math.max(SPIKE_SIGMAS * 1.4826 * median(absDeltas), minThreshold);
        const spikes: number[] = [];
        for (let j = 0; j < resY; j++) {
            for (let i = 0; i < resX; i++) {
                const d = deltas[j * resX + i];
                if (!(Math.abs(d) > threshold)) continue;
                const v = grid[j][i];
                let support = 0;
                for (let dj = -1; dj <= 1; dj++) {
                    for (let di = -1; di <= 1; di++) {
                        if (di === 0 && dj === 0) continue;
                        const nv = grid[j + dj]?.[i + di];
                        if (nv !== null && nv !== undefined && Math.abs(nv - v) <= Math.abs(d) / 2) support++;
                    }
                }
                if (support < 2) spikes.push(j * resX + i);
            }
        }

        for (const k of spikes) {
            grid[Math.floor(k / resX)][k % resX] = null;
        }
        return spikes.length;
    }

    // ── Post-processing: interpolation des cases vides ──

    private postProcessGrid() {
        this.gridData = null;
        if (!this.rawGrid || !this.insideMask) return;

        const resX = this.gridResX;
        const resY = this.gridResY;

        const grid: (number | null)[][] = this.rawGrid.map(row => [...row]);
        const measured: boolean[][] = this.rawGrid.map(row => row.map(v => v !== null));
        const mask = this.insideMask;

        // Interpolation: fill null cells INSIDE the polygon by averaging neighbors
        if (this.interpolationEnabled) {
            for (let pass = 0; pass < 20; pass++) {
                let filled = false;
                for (let j = 0; j < resY; j++) {
                    for (let i = 0; i < resX; i++) {
                        if (grid[j][i] !== null || !mask[j][i]) continue;
                        let sum = 0;
                        let count = 0;
                        for (let dj = -1; dj <= 1; dj++) {
                            for (let di = -1; di <= 1; di++) {
                                if (di === 0 && dj === 0) continue;
                                const ni = i + di, nj = j + dj;
                                if (ni >= 0 && ni < resX && nj >= 0 && nj < resY && grid[nj][ni] !== null) {
                                    sum += grid[nj][ni];
                                    count++;
                                }
                            }
                        }
                        if (count >= 2) {
                            grid[j][i] = sum / count;
                            filled = true;
                        }
                    }
                }
                if (!filled) break;
            }
        }

        // Nullify cells outside the polygon
        for (let j = 0; j < resY; j++) {
            for (let i = 0; i < resX; i++) {
                if (!mask[j][i]) grid[j][i] = null;
            }
        }

        // Hachures : une case vide entourée de cases mesurées est estimée de
        // façon fiable, la hachurer ne ferait que moucheter la carte. On ne
        // hachure que les trous de plus d'une case.
        const hole = (j: number, i: number) => mask[j]?.[i] === true && !measured[j][i];
        const hatched = measured.map((row, j) => row.map((m, i) => !m && grid[j][i] !== null &&
            (hole(j - 1, i) || hole(j + 1, i) || hole(j, i - 1) || hole(j, i + 1))));

        this.gridData = { grid, measured, hatched, resX, resY };
        this.mapVersion++;
    }

    // ── Règle virtuelle ──
    //
    // La règle est posée côté bosse (+) et promenée sur toute la zone dans 8
    // directions, sur une grille propre (voir RULE_CELLS_PER_LENGTH). Elle
    // repose sur les points hauts du profil, qui forment l'enveloppe convexe
    // supérieure de la portée ; la flèche est le plus grand jour mesuré entre
    // deux points d'appui, comme sous une règle réelle (DIN 18202 : Stichmaß
    // entre appuis). Le jour au-delà des appuis, là où la règle bascule dans
    // le vide, ne compte pas : il doublait la hauteur d'une bosse étroite.
    // Une position n'est retenue que si la règle porte sur des points à ses
    // deux bouts et sur au moins 70 % de sa longueur.
    // Une règle réelle se pose sur la surface : sa flèche ne dépend pas du
    // plan de référence. Elle est calculée sur les écarts au plan moyen. Sur
    // un sol plan en pente de 8 %, les écarts au plan horizontal donnaient
    // une flèche de 6,9 mm au lieu de 2,2 : chaque case de la grille faisait
    // une marche de pente × taille de case.

    private computeRule() {
        this.rule = null;
        const pts = this.keptPoints, fit = this.keptFit, poly = this.polyUV, stats = this.stats;
        if (!pts || !poly || !stats) return;

        let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
        for (const q of poly) {
            if (q.u < uMin) uMin = q.u; if (q.u > uMax) uMax = q.u;
            if (q.v < vMin) vMin = q.v; if (q.v > vMax) vMax = q.v;
        }
        const uRange = uMax - uMin, vRange = vMax - vMin;

        // Toute la zone : la règle couvre, sur chaque ligne, la zone d'un bord à l'autre.
        const wholeZone = this.ruleLength === 0;
        const L = wholeZone ? Math.hypot(uRange, vRange) : this.ruleLength;
        const density = pts.length / 3 / Math.max(stats.area, 1e-6);
        const cell = Math.max(
            L / RULE_CELLS_PER_LENGTH,
            Math.sqrt(RULE_POINTS_PER_CELL / density),
            Math.sqrt(uRange * vRange / RULE_MAX_CELLS)
        );
        const W = Math.round(L / cell) + 1;
        if (W - 1 < RULE_MIN_SAMPLES) {
            this.rule = { status: 'cells-too-coarse', cellSize: cell };
            return;
        }

        // Grille de la règle : médiane des splats de chaque case
        const resX = Math.max(1, Math.ceil(uRange / cell));
        const resY = Math.max(1, Math.ceil(vRange / cell));
        const buckets: number[][] = new Array(resX * resY);
        for (let k = 0; k < resX * resY; k++) buckets[k] = [];
        for (let k = 0; k < pts.length; k += 3) {
            const gi = Math.min(resX - 1, Math.floor((pts[k] - uMin) / cell));
            const gj = Math.min(resY - 1, Math.floor((pts[k + 1] - vMin) / cell));
            buckets[gj * resX + gi].push(fit[k / 3]);
        }
        let grid: (number | null)[][] = [];
        let filled = 0, filledPoints = 0;
        for (let j = 0; j < resY; j++) {
            const row: (number | null)[] = [];
            for (let i = 0; i < resX; i++) {
                const b = buckets[j * resX + i];
                if (b.length >= RULE_MIN_CELL_POINTS) {
                    row.push(median(b));
                    filled++;
                    filledPoints += b.length;
                } else {
                    row.push(null);
                }
            }
            grid.push(row);
        }
        this.removeSpikes(grid, resX, resY, RULE_SPIKE_MIN);

        // Lissage des tuiles, comme pour la carte. La moyenne porte alors sur
        // environ 4πσ² cases : le bruit d'une case baisse d'autant.
        let smoothedCells = 1;
        if (this.waveWidth > 0) {
            const sigma = this.waveWidth * WAVE_SIGMA_RATIO / cell;
            if (sigma >= WAVE_MIN_SIGMA_CELLS) {
                grid = smoothGrid(grid, resX, resY, sigma, sigma);
                smoothedCells = Math.max(1, 4 * Math.PI * sigma * sigma);
            }
        }

        // Bruit d'une case : celui des splats, divisé par √n (médiane de n splats)
        const cellNoise = filled > 0 ? stats.noise * 1.2533 / Math.sqrt(filledPoints / filled * smoothedCells) : 0;

        const edge = Math.max(1, Math.floor(W * 0.2));
        const minValid = Math.ceil(W * RULE_MIN_COVERAGE);
        const win: WindowResult = { gap: 0, a: 0, b: 0, slope: 0, iGap: 0 };
        const fleches: number[] = [];
        const worst: { gap: number; at: Pick<RuleOk, 'start' | 'end' | 'gapSurface' | 'gapRule'> | null } = { gap: -1, at: null };
        let fits = false;

        for (let k = 0; k < RULE_DIRECTIONS; k++) {
            const angle = k * Math.PI / RULE_DIRECTIONS;
            const dx = Math.cos(angle), dy = Math.sin(angle);

            // s le long de la règle, t en travers
            let s0 = Infinity, s1 = -Infinity, t0 = Infinity, t1 = -Infinity;
            for (const q of poly) {
                const s = q.u * dx + q.v * dy;
                const t = -q.u * dy + q.v * dx;
                if (s < s0) s0 = s; if (s > s1) s1 = s;
                if (t < t0) t0 = t; if (t > t1) t1 = t;
            }
            if (!wholeZone && s1 - s0 < L) continue;
            const start = s0;

            const ns = Math.floor((s1 - s0) / cell) + 1;
            if (wholeZone && ns - 1 < RULE_MIN_SAMPLES) continue;
            fits = true;

            const profile = new Float64Array(ns);
            const validPrefix = new Int32Array(ns + 1);
            const hull = new Int32Array(ns);

            for (let t = t0 + cell / 2; t < t1; t += cell) {
                let first = -1, last = -1;
                for (let i = 0; i < ns; i++) {
                    const s = s0 + i * cell;
                    const gi = Math.floor((s * dx - t * dy - uMin) / cell);
                    const gj = Math.floor((s * dy + t * dx - vMin) / cell);
                    const val = gi >= 0 && gi < resX && gj >= 0 && gj < resY ? grid[gj][gi] : null;
                    profile[i] = val === null ? NaN : val;
                    validPrefix[i + 1] = validPrefix[i] + (val === null ? 0 : 1);
                    if (val !== null) {
                        if (first < 0) first = i;
                        last = i;
                    }
                }

                const measure = (i0: number, i1: number) => {
                    measureWindow(profile, i0, i1, hull, win);
                    fleches.push(win.gap);
                    if (win.gap <= worst.gap) return;
                    worst.gap = win.gap;
                    const { a, slope } = win;
                    const ruleAt = (i: number) => profile[a] + slope * (i - a);
                    const point = (i: number, h: number): PlanePoint => {
                        const s = start + i * cell;
                        return { u: s * dx - t * dy, v: s * dy + t * dx, h };
                    };
                    worst.at = {
                        start: point(i0, ruleAt(i0)),
                        end: point(i1 - 1, ruleAt(i1 - 1)),
                        gapSurface: point(win.iGap, profile[win.iGap]),
                        gapRule: point(win.iGap, ruleAt(win.iGap))
                    };
                };

                if (wholeZone) {
                    // Une règle par ligne, d'un bord à l'autre de la zone. Les
                    // lignes trop courtes (coins de la zone) ne comptent pas.
                    if (first < 0) continue;
                    const span = last - first + 1;
                    if (span - 1 < Math.max(RULE_MIN_SAMPLES, (ns - 1) / 2)) continue;
                    if (validPrefix[last + 1] - validPrefix[first] < span * RULE_MIN_COVERAGE) continue;
                    measure(first, last + 1);
                    continue;
                }

                if (validPrefix[ns] < minValid) continue;
                for (let i0 = 0; i0 + W <= ns; i0++) {
                    const i1 = i0 + W;
                    if (validPrefix[i1] - validPrefix[i0] < minValid) continue;
                    if (validPrefix[i0 + edge] === validPrefix[i0]) continue;
                    if (validPrefix[i1] === validPrefix[i1 - edge]) continue;
                    measure(i0, i1);
                }
            }
        }

        if (!fits) {
            this.rule = { status: wholeZone ? 'cells-too-coarse' : 'zone-too-small', cellSize: cell };
        } else if (!worst.at) {
            this.rule = { status: 'no-data', cellSize: cell };
        } else {
            this.rule = {
                status: 'ok',
                worst: worst.gap,
                fleches: Float32Array.from(fleches).sort(),
                cellSize: cell,
                noiseFloor: RULE_NOISE_FACTOR * cellNoise,
                ...worst.at
            };
        }
    }

    // Part des positions de la règle dont la flèche dépasse la tolérance.
    private exceedPct(fleches: Float32Array): number {
        let lo = 0, hi = fleches.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (fleches[mid] <= this.tolerance) lo = mid + 1;
            else hi = mid;
        }
        return fleches.length > 0 ? (fleches.length - lo) / fleches.length * 100 : 0;
    }

    // ── Couleur d'un écart (palette divergente, voir PALETTE) ──

    private deviationToColor(signedDeviation: number): { r: number; g: number; b: number } {
        const t = Math.max(-1, Math.min(1, signedDeviation / this.colorScale));
        const k = Math.round((t + 1) / 2 * 255) * 3;
        return { r: PALETTE_LUT[k], g: PALETTE_LUT[k + 1], b: PALETTE_LUT[k + 2] };
    }

    // ── Panneau ──
    //
    // En-tête (réduire, nouvelle zone) et bandeau du verdict toujours visibles,
    // puis légende, carte et quatre onglets. Réduit, le panneau ne garde que
    // l'en-tête et le bandeau. Chaque réglage reconstruit le panneau, sauf le
    // compteur de tolérance, qui ne met à jour que le verdict : on peut ainsi
    // le maintenir enfoncé.

    private showPanel() {
        if (!this.active) return;
        if (!this.gridData || !this.stats) {
            this.removePanel();
            return;
        }

        const data = this.gridData;
        const ctx = this.ctx;

        // Même panneau commun que les autres outils ; reconstruit sur place
        // (la feuille garde sa hauteur, le corps sa position de défilement).
        this.panel = ctx.shell.open(OWNER, tr('title'));
        this.idlePanel = false;
        ongletsZone(ctx, OWNER);
        const scrollTop = this.panel.scrollTop;
        this.panel.textContent = '';
        this.heatmapCanvas = null;
        this.probeMarker = null;
        this.ruleResults = null;
        ctx.shell.setActions(OWNER, [
            { label: tr('new-zone'), onClick: () => this.startNewZone() },
            { label: ctx.say('shell.clear'), onClick: () => this.clearFromButton() }
        ]);
        ctx.shell.suggest('half');

        this.banner = document.createElement('div');
        this.banner.className = 'flatness-banner';
        this.panel.appendChild(this.banner);
        this.renderBanner();

        const body = document.createElement('div');
        body.className = 'tool-body';
        body.appendChild(this.createLegend());

        // Heatmap canvas — match polygon aspect ratio. Hauteur plafonnée : une
        // zone en hauteur ne doit pas pousser les onglets hors de l'écran.
        const MAX_WIDTH = 288, MAX_HEIGHT = 220;
        const aspect = data.resX / data.resY;
        const width = Math.min(MAX_WIDTH, MAX_HEIGHT * aspect);
        this.heatmapCanvas = document.createElement('canvas');
        this.heatmapCanvas.className = 'flatness-map';
        this.heatmapCanvas.width = Math.round(width);
        this.heatmapCanvas.height = Math.round(width / aspect);
        this.drawHeatmap();
        body.appendChild(this.createMap());

        // Carte plaquée sur la zone dans la vue 3D
        const onView = createSwitch(tr('on-view'), this.showOnView, (enabled) => {
            this.showOnView = enabled;
            storeText(VIEW_MAP_STORAGE_KEY, enabled ? '1' : '0');
            this.global.app.renderNextFrame = true;
        });
        onView.classList.add('flatness-onview');
        body.appendChild(onView);

        body.appendChild(this.createTabs());
        this.panel.appendChild(body);

        this.panel.scrollTop = scrollTop;
        this.updateProbeMarker();
    }

    // Carte du panneau et repère de la valeur survolée. Le survol de la
    // carte montre aussi le point dans la vue.
    private createMap(): HTMLDivElement {
        const wrap = document.createElement('div');
        wrap.className = 'flatness-map-wrap';
        const canvas = this.heatmapCanvas;
        wrap.appendChild(canvas);

        this.probeMarker = document.createElement('div');
        this.probeMarker.className = 'flatness-probe';
        this.probeMarker.hidden = true;
        this.probeMarker.appendChild(document.createElement('span'));
        wrap.appendChild(this.probeMarker);

        canvas.addEventListener('pointermove', (event) => {
            const geo = this.gridGeom, data = this.gridData;
            if (!geo || !data) return;
            const rect = canvas.getBoundingClientRect();
            const u = geo.uMin + (event.clientX - rect.left) / rect.width * data.resX * geo.du;
            const v = geo.vMin + (event.clientY - rect.top) / rect.height * data.resY * geo.dv;
            this.setProbe(this.valueAt(u, v) ? { u, v, from: 'map' } : null);
        });
        canvas.addEventListener('pointerleave', () => this.setProbe(null));
        return wrap;
    }

    // ── Zone partagée ──

    private adoptSharedZone() {
        if (this.state === 'placing') return;
        const z = zoneAReprendre(this.lien);
        if (!z) return;
        if (!this.lien || this.lien.id !== z.id) {
            this.sync();
            this.releveId = null;
        }
        this.lien = { id: z.id, version: z.version };
        this.resetAnalysis();
        this.lastSyncKey = '';
        this.currentPoints = z.points.map(versVec3);
        this.state = 'closed';
        this.pointerHandler.reset();
    }

    private publish() {
        if (this.state !== 'closed' || this.currentPoints.length < 3) return;
        this.lien = publierZone(this.lien, this.currentPoints.map(versTriple));
    }

    // Sans analyse affichée : les onglets de la zone et une phrase.
    private showIdlePanel() {
        if (!this.active || this.panel) return;
        const ctx = this.ctx;
        const body = ctx.shell.open(OWNER, tr('title'));
        ongletsZone(ctx, OWNER);
        body.textContent = '';
        ctx.shell.setSummary(OWNER, '');
        const pending = this.state === 'closed' && this.currentPoints.length >= 3;
        addNote(body, ctx.say(pending ? 'flatness.pending' : 'flatness.idle'));
        ctx.shell.setActions(OWNER, [
            { label: ctx.say('shell.clear'), onClick: () => this.clearFromButton(), disabled: this.state === 'idle' }
        ]);
        this.idlePanel = true;
    }

    private removePanel() {
        if (this.idlePanel && !this.panel) {
            this.idlePanel = false;
            this.ctx.shell.close(OWNER);
        }
        if (this.panel) {
            this.ctx.shell.close(OWNER);
            this.panel = null;
            this.heatmapCanvas = null;
            this.probeMarker = null;
            // La carte disparaît sans « pointerleave » : le survol ne doit pas
            // rester attaché au panneau.
            if (this.probe?.from === 'map') this.probe = null;
            this.banner = null;
            this.ruleResults = null;
        }
        this.showIdlePanel();
    }

    // Verdict de la règle et chiffres clés, visibles même panneau réduit.
    private renderBanner() {
        const banner = this.banner;
        const stats = this.stats;
        if (!banner || !stats) return;

        const rule = this.rule;
        banner.textContent = '';

        const main = document.createElement('div');
        main.className = 'flatness-banner-main';
        const dot = document.createElement('span');
        dot.className = 'flatness-dot';
        const text = document.createElement('span');
        if (rule?.status === 'ok') {
            const ok = rule.worst <= this.tolerance;
            const where = this.ruleLength === 0 ? tr('banner.on-zone') : tr('banner.under', { length: this.ruleLabel(this.ruleLength) });
            banner.dataset.state = ok ? 'ok' : 'ko';
            text.textContent = tr('banner.rule', { verdict: tr(ok ? 'verdict.ok' : 'verdict.ko'), gap: formatLength(rule.worst), where });
            this.ctx.shell.setSummary(OWNER, `${tr(ok ? 'verdict.ok' : 'verdict.ko')} · ${formatLength(rule.worst)}`);
        } else {
            banner.dataset.state = 'na';
            this.ctx.shell.setSummary(OWNER, '');
            text.textContent = tr('banner.no-rule', { reason: this.ruleStatusText() });
        }
        main.append(dot, text);

        const sub = document.createElement('div');
        sub.className = 'flatness-banner-sub';
        const parts = [
            tr('banner.tolerance', { value: formatTolerance(this.tolerance) }),
            tr('banner.hollow', { value: formatLength(stats.hollow, true) }),
            tr('banner.bump', { value: formatLength(stats.bump, true) })
        ];
        if (rule?.status === 'ok' && this.tolerance < rule.noiseFloor) parts.push(tr('banner.noisy'));
        if (this.lod?.status === 'loading') parts.push(tr('banner.lod-loading'));
        else if (this.lod?.status === 'too-large' || this.lod?.status === 'failed') parts.push(tr('banner.lod-displayed'));
        // Une ligne qui ne se coupe qu'entre deux éléments
        parts.forEach((part, i) => {
            if (i > 0) sub.append(' · ');
            const span = document.createElement('span');
            span.textContent = part;
            sub.appendChild(span);
        });

        banner.append(main, sub);
    }

    private ruleStatusText(): string {
        switch (this.rule?.status) {
            case 'zone-too-small': return tr('rule-status.zone-too-small');
            case 'cells-too-coarse': return tr('rule-status.cells-too-coarse');
            default: return tr('rule-status.no-data');
        }
    }

    private createLegend(): HTMLDivElement {
        const wrapper = document.createElement('div');
        wrapper.className = 'flatness-legend';

        const bar = document.createElement('div');
        bar.className = 'flatness-gradient';
        bar.style.background = PALETTE_CSS;
        wrapper.appendChild(bar);

        const labels = document.createElement('div');
        labels.className = 'flatness-legend-labels';
        const scale = formatLength(this.colorScale);
        for (const text of [tr('legend.hollow', { scale }), '0', tr('legend.bump', { scale })]) {
            const span = document.createElement('span');
            span.textContent = text;
            labels.appendChild(span);
        }
        wrapper.appendChild(labels);

        const note = document.createElement('div');
        note.className = 'flatness-legend-note';
        note.textContent = `${this.deviationsTitle()} · ${this.bumpText()}`;
        wrapper.appendChild(note);

        return wrapper;
    }

    // ── Onglets ──

    private createTabs(): HTMLDivElement {
        const tabs: { id: FlatnessTab; label: string }[] = [
            { id: 'deviations', label: tr('tab.deviations') },
            { id: 'rule', label: tr('tab.rule') },
            { id: 'settings', label: tr('tab.settings') },
            { id: 'export', label: tr('tab.export') }
        ];
        const render = (id: FlatnessTab): HTMLElement => {
            this.ruleResults = null;
            if (id === 'rule') return this.createRuleTab();
            if (id === 'settings') return this.createSettingsTab();
            if (id === 'export') return this.createExportTab();
            return this.createDeviationsTab();
        };
        return createTabs(tabs, this.activeTab, render, (id) => {
            this.activeTab = id;
            storeText(TAB_STORAGE_KEY, id);
        });
    }

    private createDeviationsTab(): HTMLDivElement {
        const stats = this.stats;
        const geo = this.gridGeom;
        const tab = document.createElement('div');

        tab.appendChild(createRow(tr('hollow-max'), formatLength(stats.hollow, true), 'hollow'));
        tab.appendChild(createRow(tr('bump-max'), formatLength(stats.bump, true), 'bump'));
        tab.appendChild(createRow(tr('amplitude'), formatLength(stats.bump - stats.hollow)));
        tab.appendChild(createRow(tr('rms'), formatLength(stats.rms)));
        tab.appendChild(createRow(tr('area'), `${formatNumber(stats.area, 2)} m²`));
        tab.appendChild(createRow(tr('cell-size'), `${formatLength(geo.du)} × ${formatLength(geo.dv)}`));
        for (const row of [this.slopeRow(), this.levelRow()]) {
            if (row) tab.appendChild(createRow(row[0], row[1]));
        }
        if (stats.emptyPct >= 0.5) {
            tab.appendChild(createRow(tr(this.interpolationEnabled ? 'empty-hatched' : 'empty'), `${Math.round(stats.emptyPct)} %`));
        }

        const info = document.createElement('div');
        info.className = 'tool-info';
        const total = this.rawSplatCount + this.excludedSplatCount;
        const lines = [`${this.deviationsTitle()}.`];
        lines.push(tr('info.points', { n: formatCount(this.rawSplatCount) }));
        if (this.excludedSplatCount > 0) {
            const pct = Math.round(this.excludedSplatCount / total * 100);
            lines.push(tr('info.excluded', { n: formatCount(this.excludedSplatCount), pct }));
        }
        if (this.hiddenSplatCount > 0) {
            lines.push(tr('info.hidden', { n: formatCount(this.hiddenSplatCount) }));
        }
        if (stats.spikeCells > 0) {
            lines.push(tr('info.spikes', { n: formatCount(stats.spikeCells) }));
        }
        lines.push(tr('info.noise', { value: formatLength(stats.noise) }));
        const lod = this.lodText();
        if (lod) lines.push(tr('info.lod', { value: lod }));
        if (this.interpolationEnabled && stats.emptyPct >= 0.5) lines.push(tr('info.hatching'));
        for (const line of lines) {
            const div = document.createElement('div');
            div.textContent = line;
            info.appendChild(div);
        }
        tab.appendChild(info);

        if (this.colorScale < stats.noise) {
            tab.appendChild(createNote(tr('warn.scale-noise'), true));
        }
        const lodWarning = this.lodWarning();
        if (lodWarning) tab.appendChild(createNote(lodWarning, this.lod.status !== 'loading' && this.lod.status !== 'finer'));
        return tab;
    }

    private createRuleTab(): HTMLDivElement {
        const tab = document.createElement('div');

        const lengths = RULE_LENGTHS.map(length => ({
            value: length,
            label: length === 0 ? tr('rule.zone') : this.ruleLabel(length),
            title: length === 0 ? tr('rule.zone-title') : undefined
        }));
        tab.appendChild(createField(tr('rule.length'), createSegmented(lengths, this.ruleLength, (length) => {
            this.ruleLength = length;
            storeNumber(RULE_LENGTH_STORAGE_KEY, length);
            this.computeRule();
            this.showPanel();
            this.global.app.renderNextFrame = true;
        })));

        // Tolérance : met à jour le verdict sans reconstruire le panneau.
        tab.appendChild(createField(tr('rule.tolerance'), createStepper({
            value: Math.round(this.tolerance * 10000) / 10,
            min: 0.5,
            max: 100,
            step: 0.5,
            unit: 'mm',
            label: tr('rule.tolerance-aria'),
            onChange: (mm) => {
                this.tolerance = mm / 1000;
                storeNumber(TOLERANCE_STORAGE_KEY, this.tolerance);
                this.renderBanner();
                this.renderRuleResults();
            }
        })));

        this.ruleResults = document.createElement('div');
        this.ruleResults.style.marginTop = '12px';
        tab.appendChild(this.ruleResults);
        this.renderRuleResults();
        return tab;
    }

    private renderRuleResults() {
        const el = this.ruleResults;
        const rule = this.rule;
        if (!el) return;
        el.textContent = '';

        const lengthText = this.ruleLabel(this.ruleLength);
        const wholeZone = this.ruleLength === 0;
        if (!rule || rule.status === 'no-data') {
            el.appendChild(createNote(tr('rule.no-data')));
            return;
        }
        if (rule.status === 'zone-too-small') {
            el.appendChild(createNote(tr('rule.too-small', { length: lengthText })));
            return;
        }
        if (rule.status === 'cells-too-coarse') {
            el.appendChild(createNote(tr('rule.too-coarse', { length: lengthText, cell: formatLength(rule.cellSize), n: RULE_MIN_SAMPLES })));
            return;
        }
        if (rule.status !== 'ok') return;

        el.appendChild(createRow(wholeZone ? tr('rule.worst-zone') : tr('rule.worst-under', { length: lengthText }), formatLength(rule.worst)));
        el.appendChild(createRow(tr('rule.exceed'), `${Math.round(this.exceedPct(rule.fleches))} %`));
        el.appendChild(createRow(tr('rule.noise-floor'), `≈ ${formatLength(rule.noiseFloor)}`));
        const how = tr(wholeZone ? 'rule.how-zone' : 'rule.how-moved');
        el.appendChild(createNote(tr('rule.trace', { how, cell: formatLength(rule.cellSize) })));
        if (this.tolerance < rule.noiseFloor) {
            el.appendChild(createNote(tr('rule.warn-noise', { value: formatLength(rule.noiseFloor) }), true));
        }
    }

    private createSettingsTab(): HTMLDivElement {
        const tab = document.createElement('div');

        // Plan de référence : seuls les choix qui ont un sens pour la zone.
        const refs = this.availableReferences();
        const refField = createField(tr('reference.label'), refs.length > 1 ?
            createSegmented(refs.map(mode => ({ value: mode, label: tr(`reference.${mode}`), title: tr(`reference.${mode}-title`) })), this.activeReference(), (mode) => {
                this.reference = mode;
                this.applyReference();
                this.computeDeviations();
                this.showPanel();
                this.global.app.renderNextFrame = true;
            }) :
            createNote(tr('reference.only-mean')));
        const slope = this.slopeRow();
        if (slope) refField.appendChild(createNote(tr('note', { label: slope[0], value: slope[1] })));
        tab.appendChild(refField);

        // Échelle des couleurs : automatique, valeurs prédéfinies, puis curseur
        // logarithmique de 2 mm à 30 cm pour un réglage fin.
        const presetActive = SCALE_PRESETS.find(p => Math.abs(p - this.colorScale) < 1e-6);
        const scaleOptions = [
            { value: -1, label: tr('scale.auto'), title: tr('scale.auto-title') },
            ...SCALE_PRESETS.map(p => ({ value: p, label: p < 0.01 ? `${Math.round(p * 1000)} mm` : `${Math.round(p * 100)} cm` }))
        ];
        let current: number | null = null;
        if (!this.colorScaleManual) current = -1;
        else if (presetActive !== undefined) current = presetActive;
        const scaleField = createField(tr('scale.label'), createSegmented(scaleOptions, current, (value) => {
            this.colorScaleManual = value >= 0;
            if (value >= 0) {
                this.colorScale = value;
                this.showPanel();
            } else {
                this.computeDeviations();
                this.showPanel();
            }
        }));
        const toSlider = (scale: number) => Math.log(scale / SCALE_MIN) / Math.log(SCALE_MAX / SCALE_MIN) * 100;
        const fromSlider = (value: number) => {
            const raw = SCALE_MIN * (SCALE_MAX / SCALE_MIN) ** (value / 100);
            // Arrondi lisible : 0,5 mm sous 1 cm, 1 mm sous 5 cm, 5 mm au-delà
            let q = 0.005;
            if (raw < 0.01) q = 0.0005;
            else if (raw < 0.05) q = 0.001;
            return Math.max(SCALE_MIN, Math.round(raw / q) * q);
        };
        scaleField.appendChild(createRange({
            min: 0,
            max: 100,
            step: 0.5,
            value: toSlider(this.colorScale),
            format: v => `± ${formatLength(fromSlider(v))}`,
            onCommit: (v) => {
                this.colorScale = fromSlider(v);
                this.colorScaleManual = true;
                this.showPanel();
            }
        }));
        tab.appendChild(scaleField);

        const bandField = createField(tr('band.label'), createRange({
            min: MIN_BAND_CM,
            max: MAX_BAND_CM,
            step: 1,
            value: Math.round(this.bandHalfWidth * 100),
            format: v => `± ${v} cm`,
            onCommit: (v) => {
                const band = v / 100;
                if (band === this.bandHalfWidth) return;
                this.bandHalfWidth = band;
                this.computeDeviations();
                this.showPanel();
                this.global.app.renderNextFrame = true;
            }
        }));
        bandField.title = tr('band.title');
        tab.appendChild(bandField);

        // Lissage des tuiles (ou d'une tôle ondulée)
        const waves = WAVE_WIDTHS.map(width => ({ value: width, label: width === 0 ? tr('wave.none') : `${Math.round(width * 100)} cm` }));
        const waveField = createField(tr('wave.label'), createSegmented(waves, this.waveWidth, (width) => {
            this.waveWidth = width;
            this.computeDeviations();
            this.showPanel();
            this.global.app.renderNextFrame = true;
        }));
        waveField.title = tr('wave.title');
        if (this.waveWidth > 0 && this.ruleLength !== 0) {
            waveField.appendChild(createNote(tr('wave.note-zone')));
        } else if (this.waveWidth === 0) {
            waveField.appendChild(createNote(tr('wave.note-size')));
        }
        tab.appendChild(waveField);

        const hidden = createSwitch(tr('hidden.label'), this.hiddenFilterEnabled, (enabled) => {
            this.hiddenFilterEnabled = enabled;
            this.computeDeviations();
            this.showPanel();
            this.global.app.renderNextFrame = true;
        });
        hidden.title = tr('hidden.title');
        tab.appendChild(hidden);

        tab.appendChild(createSwitch(tr('fill.label'), this.interpolationEnabled, (enabled) => {
            this.interpolationEnabled = enabled;
            this.postProcessGrid();
            this.showPanel();
        }));

        return tab;
    }

    private createExportTab(): HTMLDivElement {
        const tab = document.createElement('div');
        const addItem = (caption: string, description: string, onClick: (button: HTMLButtonElement) => void) => {
            const item = document.createElement('div');
            item.className = 'tool-export-item';
            const button = document.createElement('button');
            button.className = 'tool-btn block';
            button.textContent = caption;
            button.addEventListener('click', () => onClick(button));
            item.append(button, createNote(description));
            tab.appendChild(item);
        };
        addItem(tr('export.png'), tr('export.png-note'), () => this.exportPng());
        addItem(tr('export.csv'), tr('export.csv-note'), () => this.exportCsv());
        addItem(tr('export.copy'), tr('export.copy-note'), button => this.copySummary(button));
        return tab;
    }

    private drawHeatmap() {
        if (this.heatmapCanvas) this.paintHeatmap(this.heatmapCanvas);
    }

    // Carte des écarts dans `canvas` (panneau ou export), avec la position la
    // plus défavorable de la règle.
    private paintHeatmap(canvas: HTMLCanvasElement) {
        if (!this.gridData) return;

        const data = this.gridData;
        const { resX, resY } = data;
        const dispW = canvas.width;
        const dispH = canvas.height;
        const ctx = canvas.getContext('2d');
        const imageData = ctx.createImageData(dispW, dispH);
        const pixels = imageData.data;
        const scaleX = dispW / resX;
        const scaleY = dispH / resY;

        for (let dj = 0; dj < dispH; dj++) {
            const gj = Math.min(Math.floor(dj / scaleY), resY - 1);
            for (let di = 0; di < dispW; di++) {
                const gi = Math.min(Math.floor(di / scaleX), resX - 1);
                const k = (dj * dispW + di) * 4;
                const val = data.grid[gj][gi];
                if (val === null) {
                    pixels[k] = 63;
                    pixels[k + 1] = 63;
                    pixels[k + 2] = 70;
                    pixels[k + 3] = 255;
                } else {
                    const c = this.deviationToColor(val);
                    // Cases interpolées : hachures, pour ne pas les confondre
                    // avec une mesure. Sombres sur les teintes claires (le
                    // centre de la palette), claires sur les foncées.
                    const hatch = data.hatched[gj][gi] && (di + dj) % 6 < 2;
                    if (hatch && 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b > 150) {
                        pixels[k] = c.r * 0.6;
                        pixels[k + 1] = c.g * 0.6;
                        pixels[k + 2] = c.b * 0.6;
                    } else {
                        pixels[k] = hatch ? (c.r + 255) >> 1 : c.r;
                        pixels[k + 1] = hatch ? (c.g + 255) >> 1 : c.g;
                        pixels[k + 2] = hatch ? (c.b + 255) >> 1 : c.b;
                    }
                    pixels[k + 3] = 255;
                }
            }
        }

        ctx.putImageData(imageData, 0, 0);

        // Position la plus défavorable de la règle
        const rule = this.rule;
        const geo = this.gridGeom;
        if (rule?.status !== 'ok' || !geo) return;
        const toCanvas = (p: PlanePoint) => ({
            x: (p.u - geo.uMin) / geo.du * scaleX,
            y: (p.v - geo.vMin) / geo.dv * scaleY
        });
        const a = toCanvas(rule.start), b = toCanvas(rule.end), g = toCanvas(rule.gapSurface);
        ctx.lineCap = 'round';
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.8)';
        ctx.lineWidth = 5;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(g.x, g.y, 4, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.8)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
    }

    private ruleLabel(length: number): string {
        if (length === 0) return tr('rule.whole-zone');
        return length < 1 ? `${Math.round(length * 100)} cm` : `${length} m`;
    }

    // Plan de référence en toutes lettres : « plan moyen », « plan horizontal ».
    private referenceName(): string {
        return tr(`reference.name-${this.activeReference()}`);
    }

    // Titre des écarts : « Écarts au plan moyen (tuiles lissées) ».
    private deviationsTitle(): string {
        const title = tr(`deviations.title-${this.activeReference()}`);
        return this.waveWidth > 0 ? tr('deviations.smoothed', { title }) : title;
    }

    private bumpText(): string {
        return tr(this.bumpTowards === 'up' ? 'bump.up' : 'bump.viewer');
    }

    // Pente du plan moyen (sol, toiture) ou son faux aplomb (mur) :
    // « 0,8 % · 8 mm/m » pour une faible pente, « 35,0° · 70 % » au-delà.
    private slopeRow(): [string, string] | null {
        const slope = this.fittedSlope();
        if (!slope) return null;
        const num = formatNumber;
        const pct = slope.ratio * 100;
        const mmPerM = slope.ratio * 1000;
        const value = slope.ratio < 0.2 ?
            `${num(pct, pct < 1 ? 2 : 1)} % · ${num(mmPerM, mmPerM < 10 ? 1 : 0)} mm/m` :
            `${num(slope.angle * 180 / Math.PI, 1)}° · ${num(pct, 0)} %`;
        if (slope.kind === 'slope') return [tr('slope.slope'), value];
        // Sens du faux aplomb, sauf pour un mur d'aplomb au demi-millimètre par mètre près
        let lean = '';
        if (mmPerM >= 0.5) lean = tr(slope.lean > 0 ? 'slope.lean-back' : 'slope.lean-viewer');
        return [tr('slope.plumb'), value + lean];
    }

    // Niveau de détail analysé d'un modèle LOD (0 = le plus fin).
    private lodText(): string | null {
        const lod = this.lod;
        if (!lod) return null;
        const { min, max, levels } = lod.usage;
        const used = min === max ? tr('lod.level', { level: min }) : tr('lod.levels', { min, max });
        const range = tr('lod.range', { levels: used, last: levels - 1 });
        if (lod.status === 'finest') return tr('lod.finest', { range });
        if (lod.status === 'finer') return tr('lod.finer', { range });
        return tr('lod.displayed', { range });
    }

    private lodWarning(): string | null {
        switch (this.lod?.status) {
            case 'loading': return tr('lod.warn-loading');
            case 'finer': return tr('lod.warn-finer');
            case 'too-large': return tr('lod.warn-too-large');
            case 'failed': return tr('lod.warn-failed');
            default: return null;
        }
    }

    // Hauteur du plan horizontal de référence dans le repère affiché.
    private levelRow(): [string, string] | null {
        if (this.activeReference() !== 'horizontal' || !this.planeOrigin) return null;
        const coords = this.global.coords;
        const level = coords.toDisplay(this.planeOrigin);
        return [tr('level'), formatCoordsInline([level[2], 0, 0], coords.frameName, [coords.axisNames[2]])];
    }

    // ── Exports ──

    // Résumé de l'analyse, partagé par l'image et le presse-papier.
    private summarySections(): { title: string; rows: [string, string][] }[] {
        const stats = this.stats, geo = this.gridGeom, rule = this.rule, poly = this.polyUV;
        const coords = this.global.coords;

        let cu = 0, cv = 0;
        for (const q of poly) {
            cu += q.u / poly.length;
            cv += q.v / poly.length;
        }
        const center = coords.toDisplay(this.toWorld({ u: cu, v: cv, h: 0 }));

        const zone: [string, string][] = [
            [tr('summary.scene'), sceneName()],
            [tr('summary.date'), new Date().toLocaleString(getLocale(), { dateStyle: 'short', timeStyle: 'short' })],
            [tr('summary.center'), formatCoordsInline(center, coords.frameName, coords.axisNames)],
            [tr('area'), `${formatNumber(stats.area, 2)} m²`],
            [tr('reference.label'), this.referenceName()],
            [tr('summary.direction'), tr(this.bumpTowards === 'up' ? 'summary.direction-up' : 'summary.direction-viewer')]
        ];
        for (const row of [this.slopeRow(), this.levelRow()]) {
            if (row) zone.push(row);
        }

        const deviations: [string, string][] = [
            [tr('hollow-max'), formatLength(stats.hollow, true)],
            [tr('bump-max'), formatLength(stats.bump, true)],
            [tr('amplitude'), formatLength(stats.bump - stats.hollow)],
            [tr('rms'), formatLength(stats.rms)],
            [tr('empty'), `${Math.round(stats.emptyPct)} %`]
        ];

        const ruleRows: [string, string][] = [
            [tr('summary.rule'), this.ruleLabel(this.ruleLength)],
            [tr('summary.tolerance'), formatTolerance(this.tolerance)]
        ];
        if (rule?.status === 'ok') {
            ruleRows.push(
                [tr('summary.verdict'), tr(rule.worst <= this.tolerance ? 'verdict.ok' : 'verdict.ko')],
                [tr('summary.worst'), formatLength(rule.worst)],
                [tr('rule.exceed'), `${Math.round(this.exceedPct(rule.fleches))} %`],
                [tr('rule.noise-floor'), `≈ ${formatLength(rule.noiseFloor)}`]
            );
        } else {
            ruleRows.push([tr('summary.verdict'), tr('summary.not-computed')]);
        }

        const settings: [string, string][] = [
            [tr('summary.band'), `± ${formatLength(this.bandHalfWidth)}`],
            [tr('summary.wave'), this.waveWidth > 0 ? formatLength(this.waveWidth) : tr('summary.no')],
            [tr('cell-size'), `${formatLength(geo.du)} × ${formatLength(geo.dv)}`],
            [tr('summary.points'), formatCount(this.rawSplatCount)],
            [tr('summary.excluded'), formatCount(this.excludedSplatCount)],
            [tr('summary.hidden'), this.hiddenFilterEnabled ? formatCount(this.hiddenSplatCount) : tr('summary.hidden-off')],
            [tr('summary.spikes'), formatCount(stats.spikeCells)],
            [tr('summary.noise'), `± ${formatLength(stats.noise)}`]
        ];
        const lod = this.lodText();
        if (lod) settings.push([tr('summary.lod'), lod]);

        return [
            { title: tr('summary.zone'), rows: zone },
            { title: this.deviationsTitle(), rows: deviations },
            { title: tr('summary.rule'), rows: ruleRows },
            { title: tr('summary.settings'), rows: settings }
        ];
    }

    private exportBaseName(): string {
        return exportBaseName(tr('export.file'));
    }

    // Image de rapport : carte à gauche avec légende et échelle, résultats à droite.
    private exportPng() {
        const data = this.gridData, geo = this.gridGeom;
        if (!data || !geo || !this.stats) return;

        const sections = this.summarySections();
        const margin = 40, gap = 48, colW = 560, mapBox = 720, rowH = 24;
        const aspect = data.resX / data.resY;
        const mapW = aspect >= 1 ? mapBox : Math.round(mapBox * aspect);
        const mapH = aspect >= 1 ? Math.round(mapBox / aspect) : mapBox;
        const top = margin + 76;
        const colX = margin + mapBox + gap;
        const font = (size: number, weight = 400) => `${weight} ${size}px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif`;

        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');

        // Colonne de résultats ; une valeur trop longue passe à la ligne.
        const drawColumn = (draw: boolean) => {
            let y = top;
            for (const section of sections) {
                if (draw) {
                    ctx.font = font(13, 700);
                    ctx.fillStyle = '#71717a';
                    ctx.textAlign = 'left';
                    ctx.fillText(section.title.toUpperCase(), colX, y + 14);
                    ctx.fillStyle = '#e4e4e7';
                    ctx.fillRect(colX, y + 22, colW, 1);
                }
                y += 34;
                for (const [label, value] of section.rows) {
                    ctx.font = font(15);
                    const labelW = ctx.measureText(label).width;
                    ctx.font = font(15, 600);
                    const wrap = labelW + ctx.measureText(value).width + 16 > colW;
                    if (draw) {
                        ctx.font = font(15);
                        ctx.fillStyle = '#52525b';
                        ctx.textAlign = 'left';
                        ctx.fillText(label, colX, y + 16);
                        ctx.font = font(15, 600);
                        ctx.fillStyle = '#18181b';
                        if (label === tr('summary.verdict')) ctx.fillStyle = value === tr('verdict.ok') ? '#4d7c0f' : '#b91c1c';
                        ctx.textAlign = 'right';
                        ctx.fillText(value, colX + colW, y + 16 + (wrap ? 20 : 0));
                    }
                    y += rowH + (wrap ? 20 : 0);
                }
                y += 16;
            }
            return y;
        };

        const legendH = 150;
        canvas.width = margin * 2 + mapBox + gap + colW;
        canvas.height = Math.max(top + mapH + legendH, drawColumn(false)) + margin;

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        // En-tête
        ctx.textAlign = 'left';
        ctx.fillStyle = '#18181b';
        ctx.font = font(26, 700);
        ctx.fillText(tr('png.title', { scene: sceneName() }), margin, margin + 26);
        ctx.fillStyle = '#71717a';
        ctx.font = font(15);
        ctx.fillText(`${new Date().toLocaleString(getLocale(), { dateStyle: 'long', timeStyle: 'short' })} · ${this.global.coords.frameName}`, margin, margin + 52);

        // Carte
        const map = document.createElement('canvas');
        map.width = mapW;
        map.height = mapH;
        this.paintHeatmap(map);
        ctx.drawImage(map, margin, top);
        ctx.strokeStyle = '#d4d4d8';
        ctx.lineWidth = 1;
        ctx.strokeRect(margin + 0.5, top + 0.5, mapW - 1, mapH - 1);

        // Légende
        let y = top + mapH + 24;
        const barW = 320;
        const gradient = ctx.createLinearGradient(margin, 0, margin + barW, 0);
        PALETTE.forEach((color, i) => gradient.addColorStop(i / (PALETTE.length - 1), color));
        ctx.fillStyle = gradient;
        ctx.fillRect(margin, y, barW, 14);
        y += 32;
        ctx.font = font(13);
        ctx.fillStyle = '#52525b';
        const scale = formatLength(this.colorScale);
        ctx.textAlign = 'left';
        ctx.fillText(tr('legend.hollow', { scale }), margin, y);
        ctx.textAlign = 'center';
        ctx.fillText('0', margin + barW / 2, y);
        ctx.textAlign = 'right';
        ctx.fillText(tr('legend.bump', { scale }), margin + barW, y);

        ctx.textAlign = 'left';
        ctx.fillStyle = '#71717a';
        const notes = [
            `${this.deviationsTitle()}. ${this.bumpText()}.`,
            tr('png.view')
        ];
        if (this.waveWidth > 0) notes.push(tr('png.wave', { value: formatLength(this.waveWidth) }));
        if (this.interpolationEnabled && this.stats.emptyPct >= 0.5) notes.push(tr('png.hatching'));
        for (const note of notes) {
            y += 20;
            ctx.fillText(note, margin, y);
        }

        // Échelle graphique, sous la carte à droite
        const metersPerPx = geo.du * data.resX / mapW;
        const nice = [0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 20, 50, 100];
        const length = nice.filter(l => l / metersPerPx <= mapW * 0.3).pop() ?? nice[0];
        const px = length / metersPerPx;
        const sx = margin + mapW - px, sy = top + mapH + 28;
        ctx.strokeStyle = '#18181b';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(sx, sy - 5);
        ctx.lineTo(sx, sy);
        ctx.lineTo(sx + px, sy);
        ctx.lineTo(sx + px, sy - 5);
        ctx.stroke();
        ctx.font = font(13);
        ctx.fillStyle = '#18181b';
        ctx.textAlign = 'center';
        ctx.fillText(length < 1 ? `${Math.round(length * 100)} cm` : `${formatNumber(length, 0)} m`, sx + px / 2, sy + 18);

        drawColumn(true);

        canvas.toBlob((blob) => {
            if (blob) downloadBlob(blob, `${this.exportBaseName()}.png`);
        }, 'image/png');
    }

    // Une ligne par case de la carte : position sur la surface dans le repère
    // affiché (celui du panneau Point) et écart au plan. Décimale et
    // séparateur de la langue de l'interface, pour Excel.
    private exportCsv() {
        const data = this.gridData, geo = this.gridGeom;
        if (!data || !geo) return;

        const coords = this.global.coords;
        const decimal = decimalSeparator();

        const rows: string[][] = [[
            'i', 'j', 'u (m)', 'v (m)',
            ...coords.axisNames.map(axis => tr('csv.axis', { axis, frame: coords.frameName })),
            tr('csv.deviation'), tr('csv.data')
        ]];
        for (let j = 0; j < data.resY; j++) {
            for (let i = 0; i < data.resX; i++) {
                const value = data.grid[j][i];
                if (value === null) continue;
                const u = geo.uMin + (i + 0.5) * geo.du;
                const v = geo.vMin + (j + 0.5) * geo.dv;
                const p = coords.toDisplay(this.toWorld({ u, v, h: value }));
                rows.push([
                    String(i), String(j), exportNumber(u, 3, decimal), exportNumber(v, 3, decimal),
                    ...coordsForClipboard(p),
                    exportNumber(value * 1000, 1, decimal),
                    tr(data.measured[j][i] ? 'csv.measured' : 'csv.estimated')
                ]);
            }
        }

        downloadCsv(rows, `${this.exportBaseName()}.csv`);
    }

    private copySummary(button: HTMLButtonElement) {
        const rows: string[][] = [];
        for (const section of this.summarySections()) {
            rows.push([section.title, '']);
            for (const [label, value] of section.rows) rows.push([label, value]);
        }
        const caption = button.textContent;
        copyTable(rows).then((ok) => {
            button.textContent = tr(ok ? 'export.copied' : 'export.copy-failed');
            setTimeout(() => {
                button.textContent = caption;
            }, 1500);
        });
    }

    // ── Carte sur la vue 3D et valeur survolée ──

    // Point de la surface sous la position (u, v) du plan de référence : on
    // descend selon la normale de référence jusqu'au plan moyen, qui épouse
    // la surface (un plan horizontal peut s'en écarter de quelques cm sur un
    // sol en pente).
    private surfacePoint(u: number, v: number): Vec3 {
        const p = this.toWorld({ u, v, h: 0 });
        const fit = this.fittedPlane, N = this.planeNormal;
        const cos = N.dot(fit.normal);
        if (Math.abs(cos) > 1e-6) {
            const t = new Vec3().sub2(fit.origin, p).dot(fit.normal) / cos;
            p.add(N.clone().mulScalar(t));
        }
        return p;
    }

    // Point de la règle dans le monde : (u, v) sur le plan de référence, h
    // au-dessus du plan moyen.
    private rulePoint(p: PlanePoint): Vec3 {
        return this.surfacePoint(p.u, p.v).add(this.fittedPlane.normal.clone().mulScalar(p.h));
    }

    // Position (u, v) sur le plan de référence d'un point du plan moyen.
    private planePosition(p: Vec3): { u: number; v: number } {
        const d = new Vec3().sub2(p, this.planeOrigin);
        return { u: d.dot(this.planeU), v: d.dot(this.planeV) };
    }

    // Valeur de la carte en (u, v), null hors de la zone ou sans donnée.
    private valueAt(u: number, v: number): { value: number; measured: boolean } | null {
        const data = this.gridData, geo = this.gridGeom;
        if (!data || !geo) return null;
        const i = Math.floor((u - geo.uMin) / geo.du);
        const j = Math.floor((v - geo.vMin) / geo.dv);
        if (i < 0 || i >= data.resX || j < 0 || j >= data.resY) return null;
        const value = data.grid[j][i];
        return value === null ? null : { value, measured: data.measured[j][i] };
    }

    // Survol de la vue : intersection du rayon de la souris et du plan moyen.
    private probeAtScreen(clientX: number, clientY: number): { u: number; v: number; from: 'view' } | null {
        if (!this.gridData || !this.fittedPlane || this.recomputeTimer || this.pointerHandler.isDragging) return null;
        const camera = this.global.camera;
        const rect = (this.global.app.graphicsDevice.canvas as HTMLCanvasElement).getBoundingClientRect();
        const ray = screenToRay(camera, clientX - rect.left, clientY - rect.top);
        if (!ray) return null;
        const fit = this.fittedPlane;
        const denom = ray.dir.dot(fit.normal);
        if (Math.abs(denom) < 1e-6) return null;
        const t = new Vec3().sub2(fit.origin, ray.origin).dot(fit.normal) / denom;
        const hit = ray.origin.clone().add(ray.dir.clone().mulScalar(t));
        if (new Vec3().sub2(hit, camera.getPosition()).dot(camera.forward) <= 0) return null;
        return this.probeAtWorld(hit);
    }

    private probeAtWorld(p: Vec3): { u: number; v: number; from: 'view' } | null {
        if (!this.gridData || !this.planeOrigin) return null;
        const { u, v } = this.planePosition(p);
        return this.valueAt(u, v) ? { u, v, from: 'view' } : null;
    }

    private setProbe(probe: { u: number; v: number; from: 'view' | 'map' } | null) {
        if (!probe && !this.probe) return;
        this.probe = probe;
        this.updateProbeMarker();
        this.global.app.renderNextFrame = true;
    }

    // « −3,2 mm (mesurée) » ou « (estimée) » pour une zone sans points.
    private probeText(): string | null {
        const probe = this.probe;
        const at = probe && this.valueAt(probe.u, probe.v);
        if (!at) return null;
        return tr(at.measured ? 'probe.measured' : 'probe.estimated', { value: formatLength(at.value, true) });
    }

    // Repère et valeur sur la carte du panneau.
    private updateProbeMarker() {
        const marker = this.probeMarker, canvas = this.heatmapCanvas, geo = this.gridGeom, data = this.gridData;
        if (!marker || !canvas || !geo || !data) return;
        const text = this.probeText();
        marker.hidden = !text;
        if (!text) return;
        const x = (this.probe.u - geo.uMin) / (geo.du * data.resX) * canvas.clientWidth;
        const y = (this.probe.v - geo.vMin) / (geo.dv * data.resY) * canvas.clientHeight;
        marker.style.left = `${canvas.offsetLeft + x}px`;
        marker.style.top = `${canvas.offsetTop + y}px`;
        marker.dataset.side = x > canvas.clientWidth / 2 ? 'left' : 'right';
        (marker.firstElementChild as HTMLElement).textContent = text;
    }

    // Images de la carte pour la vue, une case par pixel, opaques : les cases
    // mesurées d'un côté, les zones sans points (hachurées dans le panneau)
    // de l'autre, atténuées d'un bloc au moment de les composer. Des cases
    // semi-transparentes montraient le découpage en triangles, dont les
    // bords se recouvrent.
    private getViewTextures(): { measured: HTMLCanvasElement; estimated: HTMLCanvasElement | null } {
        const key = `${this.mapVersion}:${this.colorScale}`;
        if (this.viewTextures && this.viewTextureKey === key) return this.viewTextures;
        const data = this.gridData;
        const paint = (keep: (i: number, j: number) => boolean): [HTMLCanvasElement, boolean] => {
            const texture = document.createElement('canvas');
            texture.width = data.resX;
            texture.height = data.resY;
            const ctx = texture.getContext('2d');
            const image = ctx.createImageData(data.resX, data.resY);
            const px = image.data;
            let any = false;
            for (let j = 0; j < data.resY; j++) {
                for (let i = 0; i < data.resX; i++) {
                    const value = data.grid[j][i];
                    if (value === null || !keep(i, j)) continue;
                    const c = this.deviationToColor(value);
                    const k = (j * data.resX + i) * 4;
                    px[k] = c.r;
                    px[k + 1] = c.g;
                    px[k + 2] = c.b;
                    px[k + 3] = 255;
                    any = true;
                }
            }
            ctx.putImageData(image, 0, 0);
            return [texture, any];
        };
        const [measured] = paint((i, j) => !data.hatched[j][i]);
        const [estimated, anyEstimated] = paint((i, j) => data.hatched[j][i]);
        this.viewTextures = { measured, estimated: anyEstimated ? estimated : null };
        this.viewTextureKey = key;
        return this.viewTextures;
    }

    private viewMapVisible(): boolean {
        return this.showOnView && this.state === 'closed' && !!this.gridData && !!this.fittedPlane &&
            !this.pointerHandler.isDragging && !this.recomputeTimer;
    }

    // Carte plaquée sur la zone : la grille est découpée en morceaux dont les
    // coins sont projetés à l'écran. Redessinée seulement si la caméra, la
    // taille de la fenêtre ou la carte ont changé.
    private drawViewMap() {
        const canvas = this.mapCanvas;
        if (!canvas) return;

        const visible = this.viewMapVisible();
        const dpr = window.devicePixelRatio || 1;
        const width = window.innerWidth, height = window.innerHeight;
        const camera = this.global.camera;
        const key = visible ?
            [this.mapVersion, this.colorScale, width, height, dpr,
                ...camera.getWorldTransform().data, ...camera.camera.projectionMatrix.data].join(',') :
            'hidden';
        if (key === this.viewMapKey) return;
        this.viewMapKey = key;

        if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
            canvas.width = width * dpr;
            canvas.height = height * dpr;
            canvas.style.width = `${width}px`;
            canvas.style.height = `${height}px`;
        }
        const ctx = canvas.getContext('2d');
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        if (!visible) return;

        const data = this.gridData, geo = this.gridGeom;
        const textures = this.getViewTextures();
        const P = Math.min(VIEW_MAP_PATCHES, data.resX);
        const Q = Math.min(VIEW_MAP_PATCHES, data.resY);

        // Coins des morceaux à l'écran (null : derrière la caméra)
        const corners: ({ x: number; y: number } | null)[] = [];
        for (let j = 0; j <= Q; j++) {
            for (let i = 0; i <= P; i++) {
                const u = geo.uMin + i / P * data.resX * geo.du;
                const v = geo.vMin + j / Q * data.resY * geo.dv;
                const s = worldToScreen(camera, this.surfacePoint(u, v));
                corners.push(s.behind ? null : s);
            }
        }

        const drawPatches = (target: CanvasRenderingContext2D, texture: HTMLCanvasElement) => {
            target.imageSmoothingEnabled = false;
            for (let j = 0; j < Q; j++) {
                for (let i = 0; i < P; i++) {
                    const c00 = corners[j * (P + 1) + i], c10 = corners[j * (P + 1) + i + 1];
                    const c01 = corners[(j + 1) * (P + 1) + i], c11 = corners[(j + 1) * (P + 1) + i + 1];
                    if (!c00 || !c10 || !c01 || !c11) continue;
                    const t00 = { x: i / P * data.resX, y: j / Q * data.resY };
                    const t10 = { x: (i + 1) / P * data.resX, y: t00.y };
                    const t01 = { x: t00.x, y: (j + 1) / Q * data.resY };
                    const t11 = { x: t10.x, y: t01.y };
                    drawImageTriangle(target, texture, data.resX, data.resY, [t00, t10, t11], [c00, c10, c11], dpr);
                    drawImageTriangle(target, texture, data.resX, data.resY, [t00, t11, t01], [c00, c11, c01], dpr);
                }
            }
        };

        drawPatches(ctx, textures.measured);
        if (textures.estimated) {
            const layer = this.estimatedLayer ?? document.createElement('canvas');
            this.estimatedLayer = layer;
            layer.width = canvas.width;
            layer.height = canvas.height;
            const layerCtx = layer.getContext('2d');
            drawPatches(layerCtx, textures.estimated);
            ctx.globalAlpha = VIEW_ESTIMATED_ALPHA;
            ctx.drawImage(layer, 0, 0);
            ctx.globalAlpha = 1;
        }
    }

    // Valeur survolée dans la vue : un repère sur la surface et son étiquette.
    private drawProbe(ctx: CanvasRenderingContext2D) {
        const text = this.probeText();
        if (!text || this.recomputeTimer || this.pointerHandler.isDragging) return;
        const s = worldToScreen(this.global.camera, this.surfacePoint(this.probe.u, this.probe.v));
        if (s.behind) return;

        ctx.beginPath();
        ctx.arc(s.x, s.y, 4, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.8)';
        ctx.lineWidth = 1.5;
        ctx.stroke();

        ctx.font = '13px Arial';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const w = ctx.measureText(text).width;
        const x = s.x + 12, y = s.y - 16;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.75)';
        ctx.beginPath();
        ctx.roundRect(x - 6, y - 10, w + 12, 20, 4);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.fillText(text, x, y);
    }

    // ── Render loop (overlay canvas) ──

    private render() {
        if (!this.drawCanvas) return;

        this.drawViewMap();

        const dpr = window.devicePixelRatio || 1;
        const width = window.innerWidth;
        const height = window.innerHeight;

        if (this.drawCanvas.width !== width * dpr || this.drawCanvas.height !== height * dpr) {
            this.drawCanvas.width = width * dpr;
            this.drawCanvas.height = height * dpr;
            this.drawCanvas.style.width = `${width}px`;
            this.drawCanvas.style.height = `${height}px`;
        }

        const ctx = this.drawCanvas.getContext('2d');
        ctx.clearRect(0, 0, this.drawCanvas.width, this.drawCanvas.height);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        if (this.currentPoints.length > 0) {
            this.drawPolygon(ctx, this.currentPoints, this.state === 'closed');
        }

        if (this.state === 'closed') {
            this.drawRule(ctx);
            this.drawProbe(ctx);
        }
    }

    // Règle la plus défavorable, dans la vue : la règle, le jour sous la règle
    // et la valeur de la flèche.
    private drawRule(ctx: CanvasRenderingContext2D) {
        const rule = this.rule;
        if (rule?.status !== 'ok' || !this.planeOrigin || this.pointerHandler.isDragging) return;
        // Zone modifiée, calcul en attente : la règle affichée serait périmée.
        if (this.recomputeTimer) return;

        const camera = this.global.camera;
        const a = worldToScreen(camera, this.rulePoint(rule.start));
        const b = worldToScreen(camera, this.rulePoint(rule.end));
        const gs = worldToScreen(camera, this.rulePoint(rule.gapSurface));
        const gr = worldToScreen(camera, this.rulePoint(rule.gapRule));
        if (a.behind || b.behind || gs.behind || gr.behind) return;

        ctx.lineCap = 'round';
        for (const [color, width] of [['rgba(0, 0, 0, 0.8)', 6], ['#ffffff', 3]] as const) {
            ctx.strokeStyle = color;
            ctx.lineWidth = width;
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
        }

        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(gr.x, gr.y);
        ctx.lineTo(gs.x, gs.y);
        ctx.stroke();

        const text = tr('rule-gap', { value: formatLength(rule.worst) });
        ctx.font = '13px Arial';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const metrics = ctx.measureText(text);
        const x = gr.x + 10, y = gr.y - 14;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.75)';
        ctx.beginPath();
        ctx.roundRect(x - 6, y - 10, metrics.width + 12, 20, 4);
        ctx.fill();
        ctx.fillStyle = '#fbbf24';
        ctx.fillText(text, x, y);
    }

    private drawPolygon(ctx: CanvasRenderingContext2D, points: Vec3[], closed: boolean) {
        const camera = this.global.camera;
        const screenPoints = points.map(p => worldToScreen(camera, p));
        const allVisible = screenPoints.every(s => !s.behind);
        if (!allVisible) return;

        // Draw filled polygon (sauf sous la carte plaquée sur la vue)
        if (closed && screenPoints.length >= 3 && !this.viewMapVisible()) {
            ctx.beginPath();
            ctx.moveTo(screenPoints[0].x, screenPoints[0].y);
            for (let i = 1; i < screenPoints.length; i++) {
                ctx.lineTo(screenPoints[i].x, screenPoints[i].y);
            }
            ctx.closePath();
            ctx.fillStyle = accentRgba(0.2);
            ctx.fill();
        }

        // Draw edges
        ctx.strokeStyle = ACCENT_COLOR;
        ctx.lineWidth = 2;
        for (let i = 0; i < screenPoints.length - 1; i++) {
            ctx.beginPath();
            ctx.moveTo(screenPoints[i].x, screenPoints[i].y);
            ctx.lineTo(screenPoints[i + 1].x, screenPoints[i + 1].y);
            ctx.stroke();
        }

        // Close line
        if (closed && screenPoints.length >= 3) {
            ctx.beginPath();
            ctx.moveTo(screenPoints[screenPoints.length - 1].x, screenPoints[screenPoints.length - 1].y);
            ctx.lineTo(screenPoints[0].x, screenPoints[0].y);
            ctx.stroke();
        }

        // Preview line to cursor
        if (!closed && this.state === 'placing' && screenPoints.length > 0) {
            const last = screenPoints[screenPoints.length - 1];
            ctx.beginPath();
            ctx.moveTo(last.x, last.y);
            ctx.lineTo(this.pointerHandler.mouseX, this.pointerHandler.mouseY);
            ctx.setLineDash([6, 4]);
            ctx.stroke();
            ctx.setLineDash([]);
        }

        // Draw pins
        for (let i = 0; i < screenPoints.length; i++) {
            const sp = screenPoints[i];
            const isSelected = closed && i === this.pointerHandler.selectedIndex;

            // Highlight first point when placing and >= 3 points
            const isSnapTarget = !closed && this.state === 'placing' && i === 0 && points.length >= 3;

            const pinRadius = isSelected || isSnapTarget ? 8 : 6;
            ctx.beginPath();
            ctx.arc(sp.x, sp.y, pinRadius, 0, Math.PI * 2);
            ctx.fillStyle = isSelected || isSnapTarget ? '#FFFFFF' : ACCENT_COLOR;
            ctx.fill();
            ctx.strokeStyle = isSelected || isSnapTarget ? ACCENT_COLOR : '#FFFFFF';
            ctx.lineWidth = 2;
            ctx.stroke();
        }

        // Draw gizmo on selected point
        if (closed && this.pointerHandler.selectedIndex >= 0) {
            const selIdx = this.pointerHandler.selectedIndex;
            if (selIdx < points.length) {
                this.pointerHandler.renderGizmo(ctx, camera, points[selIdx]);
            }
        }

        // Draw distance labels on edges
        for (let i = 0; i < screenPoints.length - 1; i++) {
            drawEdgeLabel(ctx, points[i], points[i + 1], screenPoints[i], screenPoints[i + 1]);
        }
        if (closed && screenPoints.length >= 3) {
            const last = screenPoints.length - 1;
            drawEdgeLabel(ctx, points[last], points[0], screenPoints[last], screenPoints[0]);
        }
    }
}

export { FlatnessTool };
