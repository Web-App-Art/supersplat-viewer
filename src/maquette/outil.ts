// ARTLIGHT (maquette sur le relevé, TKT-468, lot A) : l'outil « Maquette ».
//
// Septième outil de la barre, présent seulement quand la visite a reçu une
// maquette (page hôte, `maquettesApi=`, ou `?maquette=` en local). La maquette
// n'est chargée qu'à l'ouverture de l'outil ; son affichage reste après la
// fermeture du panneau, jusqu'à ce qu'on l'éteigne.
//
// Pose : celle que donne l'hôte (validée dans le CRM), sinon celle que calcule
// le géoréférencement, sinon aucune. Une pose non validée ne se montre que là
// où l'on peut caler (le CRM, `droits.caler`) ou en local. Le calage par trois
// points désigne un point de la maquette puis le même point du relevé, trois
// fois ; la pose obtenue part à la page hôte, qui seule la valide.
//
// Repères : la maquette est dans le repère du projet IFC ; la pose l'amène dans
// le repère source de la visite (`CoordinateSystem.toSource`), puis le moteur.
// Ce qui part à la page ou à la visionneuse BIM (élément touché, vue) est dans
// le repère IFC : chaque visualisateur sait y revenir.
//
// Détail : docs/maquette-sur-releve.md.

import { Vec3 } from 'playcanvas';

import { ajouterEtatAdresse } from '../content-mode';
import { loadNgfGrid, undulation } from '../geoid';
import type { Grid } from '../geoid';
import { getLocale } from '../localization';
import { createRange, createSegmented, createSwitch } from '../tool-panel';
import { ToolPointerHandler } from '../tool-pointer-handler';
import { worldToScreen } from '../tool-utils';
import { getToolContext } from '../tools/context';
import type { ToolContext } from '../tools/context';
import { envoyerHote, hoteConnu, surMessageHote } from '../tools/hote';
import { addNote, addRow, addSectionTitle, el } from '../tools/shell-dom';
import { formatNumber } from '../tools/units';
import type { Global } from '../types';
import { definirAccrocheMaquette, definirCoupeMaquette } from './accroche';
import type { AccrocheMaquette, SegmentMaquette } from './accroche';
import { libelleCategorie, nomClasse, ORDRE_CATEGORIES } from './classes';
import { CATEGORIES_CACHEES, COULEURS_ORIGINE, COULEUR_SANS_ECART, CoucheMaquette } from './couche';
import type { Affichage, Couleurs, Rgb } from './couche';
import { couperMaquette } from './coupe';
import { couleurEcart, etatAffiche, facesHorsTolerance, facesParElement, LEGENDE_ECARTS, lireEcarts, synthetiser, TOLERANCE_DEFAUT, TOLERANCES } from './ecarts';
import type { FaceEcart, FichierEcarts } from './ecarts';
import { assembler, centreElement, rangElement } from './modele';
import type { ModeleMaquette, P3 } from './modele';
import { areteProche, construireIndex, lancerRayon, sommetProche } from './pointage';
import type { IndexMaquette } from './pointage';
import { appliquer, inverser, poseParGeoref, poseParTroisPoints } from './pose';
import type { ControlePose, CouplePoints, Pose } from './pose';
import { lireDemandeAdresse, lireListeMaquettes } from './sources';
import type { DemandeAdresse, MaquetteRecue } from './sources';
import { lireSuperposition, TRIANGLES_TELEPHONE_MAX } from './superposition';
import type { SuperpositionLue } from './superposition';

const OWNER = 'maquetteMode';

// Accrochage d'un point de calage au sommet le plus proche de la maquette.
const ACCROCHE_SOMMET = 0.15;

// Capture envoyée à la page (remarque) : plus grand côté.
const CAPTURE_MAX = 1600;

type Provenance = 'donnee' | 'georef' | 'trois-points' | 'provisoire';

type PoseCourante = {
    pose: Pose;
    provenance: Provenance;
    validee: boolean;
    controle: ControlePose | null;
    ecartControle: number | null;       // trois points : écart du troisième (m)
};

type Chargee = {
    recue: MaquetteRecue;
    lue: SuperpositionLue;
    pose: PoseCourante | null;
    raisonSansPose: string | null;
    modele: ModeleMaquette | null;
    index: IndexMaquette | null;
    couche: CoucheMaquette | null;
    // Lot B : la carte des écarts, si la maquette en porte une.
    ecarts: FichierEcarts | 'chargement' | 'erreur' | null;
};

// Liste des faces hors tolérance : au plus autant de lignes.
const ALERTES_MAX = 30;

type Calage = {
    couples: CouplePoints[];
    // Point de la maquette désigné, en attente de son pendant sur le relevé.
    enCours: { ifc: P3, monde: P3 } | null;
    // Points déjà posés, pour les dessiner (monde).
    reperes: { monde: P3, label: string, maquette: boolean }[];
};

const LOCAL = typeof location !== 'undefined' && /^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);

// Nombre arrondi pour une adresse (point décimal, jamais localisé).
const fmt = (v: number, d = 3) => (Math.round(v * 10 ** d) / 10 ** d).toString();
const triple = (p: P3) => p.map(v => fmt(v)).join(',');
// Nombre affiché à la personne, dans sa langue (« 13,8 »).
const nombre = (v: number, d: number) => formatNumber(v, d, getLocale());
const NBSP = '\u00a0';

// Une vue de la visionneuse est « rapprochée » quand l'œil est à moins de
// 40 % de la diagonale de la maquette de ce qu'il regarde (8 m au moins) :
// on regardait un endroit. Au-delà, c'est une vue d'ensemble, que la visite
// ne reprend pas d'office. Tout dans le repère du projet IFC.
const vueRapprochee = (position: P3, cible: P3, boite: { min: P3, max: P3 }) => {
    const { min, max } = boite;
    const diagonale = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
    const recul = Math.hypot(position[0] - cible[0], position[1] - cible[1], position[2] - cible[2]);
    return Number.isFinite(recul) && recul <= Math.max(0.4 * diagonale, 8);
};

class OutilMaquette {
    private global: Global;

    private pointer: ToolPointerHandler;

    private demande: DemandeAdresse;

    private maquettes: MaquetteRecue[] = [];

    private choisie: string | null = null;

    private chargee: Chargee | null = null;

    private chargement: Promise<void> | null = null;

    private erreur: string | null = null;

    private actif = false;

    private panel: HTMLElement | null = null;

    private calage: Calage | null = null;

    private rideauActif = false;

    private rideauPosition = 0.5;

    private rideauEl: HTMLDivElement | null = null;

    private dessin: HTMLCanvasElement | null = null;

    private surUpdate = () => this.chaqueImage();

    private grille: Promise<Grid | null> | null = null;

    // Demande de l'adresse (vue, élément) appliquée une fois, au premier chargement.
    private demandeAppliquee = false;

    // Vue d'ensemble reçue de la visionneuse : on ne s'y rend pas d'office
    // (elle cadre toute la maquette, terrain compris, et éloigne de la
    // visite) ; le panneau propose d'y aller.
    private vueEnAttente: { position: P3, cible: P3 } | null = null;

    // Point touché de l'élément choisi (monde), pour une remarque.
    private impact: { point: P3, normale: P3 } | null = null;

    // Adresse signée expirée : relance attendue de la page.
    private attenteUrl: ((url: string) => void) | null = null;

    // Lot B : tolérance choisie (m) ; « Par écart » demandé par la page avant
    // que les écarts soient lus.
    private tolerance: number = TOLERANCE_DEFAUT;

    private couleurDemandee: Couleurs | null = null;

    constructor(global: Global) {
        this.global = global;
        this.demande = lireDemandeAdresse(location.search, LOCAL);
        definirAccrocheMaquette((o, d) => this.accrocher(o, d));
        definirCoupeMaquette((p, n) => this.couper(p, n));
        ajouterEtatAdresse(url => this.etatAdresse(url));
        this.pointer = new ToolPointerHandler(global, {
            owner: OWNER,
            onCanvasClick: pos => this.pointDuReleve(pos),
            onCanvasTap: (x, y) => this.toucher(x, y),
            getDraggablePoints: () => [],
            wantsPoint: () => !!this.calage?.enCours,
            isTracing: () => !!this.calage,
            removeLastPoint: () => this.annulerDernierPoint(),
            abandonTracing: () => this.arreterCalage(),
            snapshot: () => null,
            restore: () => undefined,
            clickLabel: () => this.ctx.say('maquette.calage.point-pose')
        });

        surMessageHote('artlight:config', data => this.configHote(data));
        surMessageHote('artlight:maquette-aller', data => this.allerDemande(data));
        surMessageHote('artlight:maquette-capturer', () => this.capturer());
        surMessageHote('artlight:maquette-couleurs', data => this.couleursHote(data));
        surMessageHote('artlight:maquette-url', (data) => {
            if (typeof data.url !== 'string' || data.maquetteId !== this.choisie) return;
            const m = this.maquettes.find(x => x.id === data.maquetteId);
            if (m) m.url = data.url;
            this.attenteUrl?.(data.url);
            this.attenteUrl = null;
        });

        this.sourcesLocales();
    }

    private get ctx(): ToolContext {
        return getToolContext();
    }

    private get peutCaler() {
        return LOCAL || !!this.chargee?.recue.droits.caler;
    }

    // ── Sources ──

    private sourcesLocales() {
        const d = this.demande;
        if (d.maquette && LOCAL && /\.glb(?:[?#]|$)/i.test(d.maquette)) {
            const url = new URL(d.maquette, location.href).href;
            this.recevoir([{
                id: 'local',
                titre: decodeURIComponent(url.split('/').pop()?.split('?')[0] ?? 'maquette.glb'),
                url,
                pose: d.pose,
                poseValidee: false,
                lienMaquette: null,
                ecarts: null,
                droits: { caler: true, relire: false }
            }]);
            return;
        }
        if (d.api) {
            fetch(d.api, { credentials: 'include' })
            .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
            .then((brut) => {
                const lu = lireListeMaquettes(brut);
                if ('maquettes' in lu) this.recevoir(lu.maquettes);
                else console.warn('Maquettes de l\'adresse : illisibles', lu.raison);
            })
            .catch(e => console.warn('Maquettes de l\'adresse : indisponibles', e));
        }
    }

    private configHote(data: Record<string, unknown>) {
        if (data.maquettes === undefined) return;
        const lu = lireListeMaquettes(data.maquettes);
        if (!('maquettes' in lu)) {
            console.warn('Maquettes de la page : illisibles', lu.raison);
            return;
        }
        this.recevoir(lu.maquettes);
        if (typeof data.ouvrirMaquette === 'string' && this.maquettes.some(m => m.id === data.ouvrirMaquette)) {
            this.choisir(data.ouvrirMaquette);
            this.ctx.openTool('maquetteMode');
        }
    }

    private recevoir(liste: MaquetteRecue[]) {
        this.maquettes = liste;
        document.getElementById('maquette')?.classList.toggle('hidden', liste.length === 0);
        // Une maquette rechargée garde sa pose (calage en cours dans le CRM),
        // sauf si la page en donne une autre.
        if (this.chargee) {
            const neuve = liste.find(m => m.id === this.chargee!.recue.id);
            if (!neuve) {
                this.decharger();
            } else {
                const avant = this.chargee.recue;
                this.chargee.recue = neuve;
                if (neuve.ecarts !== avant.ecarts && (neuve.ecarts === null || typeof this.chargee.ecarts !== 'object' || this.chargee.ecarts === null)) {
                    this.chargerEcarts();
                }
                if (neuve.pose && (neuve.pose.join() !== avant.pose?.join() || neuve.poseValidee !== avant.poseValidee)) {
                    this.poser({ pose: neuve.pose, provenance: 'donnee', validee: neuve.poseValidee, controle: null, ecartControle: null });
                }
            }
        }
        if (!this.choisie || !liste.some(m => m.id === this.choisie)) {
            const demandee = this.demande.maquette && liste.find(m => m.id === this.demande.maquette || m.id === 'local');
            this.choisie = (demandee || liste[0])?.id ?? null;
        }
        // Venant de la visionneuse BIM : l'outil s'ouvre de lui-même.
        if (!this.demandeAppliquee && this.demande.maquette && this.choisie) {
            setTimeout(() => this.ctx.openTool('maquetteMode'), 0);
        }
        this.rafraichir();
    }

    // Passage en nuage de points (ou retour) : la page se recharge. La
    // maquette affichée y revient, outil ouvert ; la caméra suit `view`, pas
    // la vue de la visionneuse ni l'élément d'arrivée. En local, la pose
    // (calée par trois points, peut-être) suit aussi.
    private etatAdresse(url: URL) {
        const p = url.searchParams;
        p.delete('vueIfc');
        p.delete('element');
        const c = this.chargee;
        if (!c?.couche?.enabled) {
            if (!LOCAL) p.delete('maquette');
            return;
        }
        if (c.recue.id !== 'local') p.set('maquette', c.recue.id);
        if (LOCAL && c.pose && c.pose.provenance !== 'provisoire') {
            p.set('maquettePose', c.pose.pose.map(v => String(Math.round(v * 1e9) / 1e9)).join(','));
        }
    }

    private choisir(id: string) {
        if (this.choisie === id) return;
        this.choisie = id;
        this.decharger();
        if (this.actif) this.charger();
        this.rafraichir();
    }

    // ── Chargement ──

    private charger(): Promise<void> {
        const recue = this.maquettes.find(m => m.id === this.choisie);
        if (!recue) return Promise.resolve();
        if (this.chargee?.recue.id === recue.id) return Promise.resolve();
        if (this.chargement) return this.chargement;
        this.erreur = null;
        this.chargement = this.lire(recue)
        .then(async (lue) => {
            if (this.choisie !== recue.id) return;
            this.chargee = { recue, lue, pose: null, raisonSansPose: null, modele: null, index: null, couche: null, ecarts: null };
            this.chargerEcarts();
            const p = await this.poseInitiale(recue, lue);
            if (this.choisie !== recue.id || !this.chargee) return;
            if ('raison' in p) {
                this.chargee.raisonSansPose = p.raison;
                // Pose calculée à valider : partie à la page (CRM).
            } else {
                this.poser(p, true);
                if (p.provenance === 'georef' && recue.droits.caler) this.envoyerPose(p);
            }
            this.appliquerDemande();
        })
        .catch((e: Error) => {
            console.warn('Maquette illisible', e);
            this.erreur = e.message;
        })
        .finally(() => {
            this.chargement = null;
            this.rafraichir();
        });
        this.rafraichir();
        return this.chargement;
    }

    private async lire(recue: MaquetteRecue): Promise<SuperpositionLue> {
        let r = await fetch(recue.url);
        // Adresse signée expirée : la page en redonne une (dans un cadre).
        if ((r.status === 403 || r.status === 400) && hoteConnu()) {
            const url = await new Promise<string | null>((resolve) => {
                this.attenteUrl = resolve;
                envoyerHote({ type: 'artlight:maquette-url', maquetteId: recue.id });
                setTimeout(() => resolve(null), 10000);
            });
            if (url) r = await fetch(url);
        }
        if (!r.ok) throw new Error(this.ctx.say('maquette.erreur.telechargement', { code: r.status }));
        return lireSuperposition(new Uint8Array(await r.arrayBuffer()));
    }

    private grilleNgf(): Promise<Grid | null> {
        this.grille ??= loadNgfGrid().catch((e: unknown): Grid | null => {
            console.warn('Grille du géoïde indisponible', e);
            return null;
        });
        return this.grille;
    }

    private async poseInitiale(recue: MaquetteRecue, lue: SuperpositionLue): Promise<PoseCourante | { raison: string }> {
        if (recue.pose) {
            if (!recue.poseValidee && !this.peutCaler) return { raison: this.ctx.say('maquette.pose.a-verifier') };
            return { pose: recue.pose, provenance: 'donnee', validee: recue.poseValidee, controle: null, ecartControle: null };
        }
        if (!this.peutCaler) return { raison: this.ctx.say('maquette.pose.aucune') };
        const georef = lue.meta.georef;
        const visite = this.global.coords.georef;
        if (!georef) return { raison: this.ctx.say('maquette.pose.sans-georef-maquette') };
        if (!visite) return { raison: this.ctx.say('maquette.pose.sans-georef-visite') };
        const grille = visite.heightRef === 'ellipsoid' ? await this.grilleNgf() : null;
        const { min, max } = lue.meta.boite;
        const r = poseParGeoref(georef, visite, {
            ondulation: grille ? (lat, lon) => undulation(grille, lat, lon) : undefined,
            centre: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2],
            rayon: Math.hypot(max[0] - min[0], max[1] - min[1]) / 2
        });
        if ('erreur' in r) return { raison: this.ctx.say('maquette.pose.refus', { raison: r.erreur }) };
        return { pose: r.pose, provenance: 'georef', validee: false, controle: r.controle, ecartControle: null };
    }

    // Monte (ou remonte) la maquette sous une pose : positions du moteur,
    // index de pointage, couche de rendu.
    private poser(p: PoseCourante, allumer = false) {
        const c = this.chargee;
        if (!c) return;
        const { coords, app, camera } = this.global;
        const etat = c.couche?.etat;
        const allumee = c.couche?.enabled ?? allumer;
        c.couche?.destroy();
        c.pose = p;
        c.raisonSansPose = null;
        c.modele = assembler(c.lue, ifc => coords.fromSource(appliquer(p.pose, ifc)));
        c.index = construireIndex(c.modele.positions, c.modele.triangles);
        c.couche = new CoucheMaquette(app, camera, c.modele);
        const lourde = this.lourde();
        c.couche.regler({
            ...(etat ? { ...etat, affichage: lourde ? 'aretes' : etat.affichage } : { affichage: 'aretes' }),
            couleursEcart: this.couleursEcart(c),
            ...(this.couleurDemandee && (this.couleurDemandee !== 'ecart' || this.ecartsLus(c)) ? { couleurs: this.couleurDemandee } : {})
        });
        c.couche.enabled = allumee;
        c.couche.quandChange = this.dessinChange;
        this.dessinChange();
        this.majRideau();
        this.rafraichir();
    }

    // La Coupe retrace la section de la maquette.
    private dessinChange = () => {
        this.global.events.fire('maquette:dessin');
    };

    private decharger() {
        this.arreterCalage();
        this.vueEnAttente = null;
        this.chargee?.couche?.destroy();
        this.chargee = null;
        this.erreur = null;
        this.dessinChange();
        this.global.app.renderNextFrame = true;
    }

    // Sur téléphone, au-delà du seuil, arêtes seules.
    private lourde() {
        return this.ctx.isTouch() && (this.chargee?.lue.meta.triangles ?? 0) > TRIANGLES_TELEPHONE_MAX;
    }

    // ── Repères ──

    private versIfc(monde: P3): P3 | null {
        const pose = this.chargee?.pose?.pose;
        const inv = pose && inverser(pose);
        if (!inv) return null;
        return appliquer(inv, this.global.coords.toSource(new Vec3(monde[0], monde[1], monde[2])));
    }

    private versMonde(ifc: P3): P3 | null {
        const pose = this.chargee?.pose?.pose;
        return pose ? this.global.coords.fromSource(appliquer(pose, ifc)) : null;
    }

    // Rayon de la caméra sous un point de l'écran (repère du moteur).
    // Accroche des autres outils (aim.ts) : sommets, puis arêtes vives de
    // l'élément percé par le rayon, sur la maquette affichée et non cachée.
    private accrocher(origine: P3, direction: P3): AccrocheMaquette | null {
        const c = this.chargee;
        const couche = c?.couche;
        if (!c?.index || !c.modele || !couche?.enabled || this.calage) return null;
        const impact = lancerRayon(c.index, origine, direction, t => couche.visible(t));
        if (!impact) return null;
        // Côté du relevé seul (rideau) : la maquette n'y est pas.
        if (this.rideauActif) {
            const ecran = worldToScreen(this.global.camera, new Vec3(...impact.point));
            const gauche = (this.global.app.graphicsDevice.canvas as HTMLCanvasElement).getBoundingClientRect().left;
            if (ecran.behind || this.rideauCache(ecran.x + gauche)) return null;
        }
        const rayon = Math.max(0.03, impact.distance * 0.03);
        const sommet = sommetProche(c.index, impact.point, rayon);
        if (sommet) return { point: sommet.point, sorte: 'sommet' };
        const m = c.modele;
        const arete = areteProche(m.positions, m.aretes, m.areteElement, m.triangleElement[impact.triangle], impact.point, rayon);
        return arete ? { point: arete.point, sorte: 'arete' } : null;
    }

    // Section de la maquette affichée par le plan de la Coupe (catégories et
    // niveaux masqués exclus). Le rideau ne compte pas : il ne vaut qu'à l'écran.
    private couper(point: P3, normale: P3): SegmentMaquette[] {
        const c = this.chargee;
        const couche = c?.couche;
        if (!c?.modele || !couche?.enabled) return [];
        const m = c.modele;
        return couperMaquette(m.positions, m.triangles, m.sommetElement, point, normale, (_e, t) => couche.visible(t));
    }

    private rayon(clientX: number, clientY: number): { origine: P3, direction: P3 } {
        const { app, camera } = this.global;
        const canvas = app.graphicsDevice.canvas as HTMLCanvasElement;
        const rect = canvas.getBoundingClientRect();
        // `screenToWorld` attend des pixels CSS (`clientRect` du moteur), pas
        // ceux du canevas : la qualité adaptative et un écran Retina changent
        // la résolution du canevas, pas sa taille à l'écran.
        const sx = clientX - rect.left;
        const sy = clientY - rect.top;
        const cam = camera.camera!;
        const pres = cam.screenToWorld(sx, sy, cam.nearClip, new Vec3());
        const loin = cam.screenToWorld(sx, sy, cam.farClip, new Vec3());
        const d = loin.sub(pres).normalize();
        return { origine: [pres.x, pres.y, pres.z], direction: [d.x, d.y, d.z] };
    }

    // ── Gestes ──

    private toucher(clientX: number, clientY: number): boolean {
        const c = this.chargee;
        // Côté du relevé seul (le rideau cache la maquette) : rien de la maquette.
        const cache = this.rideauCache(clientX);
        let impact = null;
        if (c?.couche?.enabled && c.index && !cache) {
            const couche = c.couche;
            const { origine, direction } = this.rayon(clientX, clientY);
            impact = lancerRayon(c.index, origine, direction, t => couche.visible(t));
        }

        if (this.calage) {
            if (this.calage.enCours) return false;   // le relevé répond
            if (!impact || !c?.index) {
                this.ctx.hint.flash(this.ctx.say('maquette.calage.manque'));
                return true;
            }
            const sommet = sommetProche(c.index, impact.point, ACCROCHE_SOMMET);
            const monde = sommet?.point ?? impact.point;
            const ifc = this.versIfc(monde);
            if (!ifc) return true;
            const n = this.calage.couples.length + 1;
            this.calage.enCours = { ifc, monde };
            this.calage.reperes.push({ monde, label: `M${n}`, maquette: true });
            this.consigne();
            this.global.app.renderNextFrame = true;
            return true;
        }

        if (!c?.modele || !c.couche) return true;
        const element = impact ? c.modele.triangleElement[impact.triangle] : null;
        this.selectionner(element, impact ? { point: impact.point, normale: impact.normale } : null);
        return true;
    }

    private pointDuReleve(pos: Vec3) {
        const calage = this.calage;
        if (!calage?.enCours) return;
        const visite = this.global.coords.toSource(pos);
        calage.couples.push({ maquette: calage.enCours.ifc, visite });
        const n = calage.couples.length;
        calage.reperes.push({ monde: [pos.x, pos.y, pos.z], label: `R${n}`, maquette: false });
        calage.enCours = null;
        if (n === 3) this.finirCalage();
        else this.consigne();
        this.global.app.renderNextFrame = true;
    }

    private annulerDernierPoint() {
        const calage = this.calage;
        if (!calage) return;
        if (calage.enCours) {
            calage.enCours = null;
            calage.reperes.pop();
        } else if (calage.couples.length) {
            const dernier = calage.couples.pop()!;
            calage.reperes.splice(-2, 2);
            const monde = this.versMonde(dernier.maquette);
            calage.enCours = monde ? { ifc: dernier.maquette, monde } : null;
            if (monde) calage.reperes.push({ monde, label: `M${calage.couples.length + 1}`, maquette: true });
        } else {
            this.arreterCalage();
            return;
        }
        this.consigne();
        this.global.app.renderNextFrame = true;
    }

    // ── Calage par trois points ──

    private commencerCalage() {
        const c = this.chargee;
        if (!c || !this.peutCaler) return;
        // Sans pose, la maquette est posée devant la caméra, à plat : assez
        // pour désigner ses coins.
        if (!c.pose) this.poser({ pose: this.poseProvisoire(c.lue), provenance: 'provisoire', validee: false, controle: null, ecartControle: null }, true);
        if (c.couche && !c.couche.enabled) c.couche.enabled = true;
        this.selectionner(null, null);
        this.calage = { couples: [], enCours: null, reperes: [] };
        this.consigne();
        this.rafraichir();
    }

    private poseProvisoire(lue: SuperpositionLue): Pose {
        const { camera, coords } = this.global;
        const { min, max } = lue.meta.boite;
        const taille = Math.max(5, Math.hypot(max[0] - min[0], max[1] - min[1]));
        const cible = camera.getPosition().clone().add(camera.forward.clone().mulScalar(taille));
        const s = coords.toSource(cible);
        const centre: P3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, min[2]];
        return [1, 0, 0, s[0] - centre[0], 0, 1, 0, s[1] - centre[1], 0, 0, 1, s[2] - centre[2]];
    }

    private finirCalage() {
        const calage = this.calage;
        if (!calage) return;
        const r = poseParTroisPoints(calage.couples);
        this.calage = null;
        this.ctx.hint.clear(OWNER);
        if ('erreur' in r) {
            this.ctx.hint.flash(this.ctx.say('maquette.calage.refus', { raison: r.erreur }));
            this.consigne();
            this.rafraichir();
            return;
        }
        const p: PoseCourante = { pose: r.pose, provenance: 'trois-points', validee: false, controle: null, ecartControle: r.controle };
        this.poser(p);
        this.envoyerPose(p, r.rotationDeg);
        this.ctx.hint.flash(this.ctx.say('maquette.calage.fait', { ecart: nombre(r.controle * 100, 1) }));
        this.consigne();
    }

    private arreterCalage() {
        if (!this.calage) return;
        this.calage = null;
        // Pose provisoire abandonnée : la maquette n'a pas de place sur le relevé.
        const c = this.chargee;
        if (c?.pose?.provenance === 'provisoire') {
            c.couche?.destroy();
            c.couche = null;
            c.modele = null;
            c.index = null;
            c.pose = null;
            this.dessinChange();
            c.raisonSansPose = this.ctx.say('maquette.pose.aucune');
        }
        this.consigne();
        this.rafraichir();
        this.global.app.renderNextFrame = true;
    }

    private envoyerPose(p: PoseCourante, rotationDeg?: number) {
        const c = this.chargee;
        if (!c) return;
        envoyerHote({
            type: 'artlight:maquette-pose',
            maquetteId: c.recue.id,
            empreinteRepere: c.lue.meta.empreinteRepere,
            pose: p.pose,
            provenance: p.provenance === 'georef' ? 'GEOREF' : 'TROIS_POINTS',
            controle: p.controle ?? { rotationDeg: rotationDeg ?? null, ecartControle: p.ecartControle }
        });
    }

    // ── Écarts (lot B) ──

    private ecartsLus(c: Chargee | null = this.chargee): FichierEcarts | null {
        return c?.ecarts && typeof c.ecarts === 'object' ? c.ecarts : null;
    }

    private urlEcarts(recue: MaquetteRecue): string | null {
        if (recue.ecarts) return recue.ecarts;
        if (recue.id === 'local' && LOCAL && this.demande.ecarts) return new URL(this.demande.ecarts, location.href).href;
        return null;
    }

    private chargerEcarts() {
        const c = this.chargee;
        if (!c) return;
        const url = this.urlEcarts(c.recue);
        if (!url) {
            c.ecarts = null;
            this.appliquerEcarts();
            return;
        }
        c.ecarts = 'chargement';
        fetch(url)
        .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((brut) => {
            if (this.chargee !== c) return;
            c.ecarts = lireEcarts(brut) ?? 'erreur';
        })
        .catch((e) => {
            console.warn('Écarts de la maquette : indisponibles', e);
            if (this.chargee === c) c.ecarts = 'erreur';
        })
        .finally(() => {
            if (this.chargee !== c) return;
            this.appliquerEcarts();
            this.rafraichir();
        });
    }

    // Une couleur par élément : celle de sa face la plus éloignée du relevé.
    private couleursEcart(c: Chargee): (Rgb | null)[] | null {
        const f = this.ecartsLus(c);
        if (!f) return null;
        const parElement = facesParElement(f, this.tolerance);
        return c.lue.meta.elements.map((e) => {
            const pire = parElement.get(e.id)?.[0];
            if (!pire) return null;
            const [r, g, b] = couleurEcart(pire, this.tolerance);
            return [r * 255, g * 255, b * 255] as Rgb;
        });
    }

    private appliquerEcarts() {
        const c = this.chargee;
        if (!c?.couche) return;
        const reglage: { couleursEcart: (Rgb | null)[] | null, couleurs?: Couleurs } = { couleursEcart: this.couleursEcart(c) };
        if (this.couleurDemandee === 'ecart' && reglage.couleursEcart) reglage.couleurs = 'ecart';
        else if (c.couche.etat.couleurs === 'ecart' && !reglage.couleursEcart) reglage.couleurs = 'categorie';
        c.couche.regler(reglage);
    }

    // Les écarts se lisent sur les faces : en arêtes seules, on ne verrait
    // qu'un trait de couleur. « Par écart » passe en fantôme, sauf sur une
    // maquette lourde qui reste en arêtes.
    private reglageCouleurs(c: Chargee, v: Couleurs): { couleurs: Couleurs, affichage?: Affichage } {
        if (v !== 'ecart' || !c.couche || c.couche.etat.affichage !== 'aretes' || this.lourde()) return { couleurs: v };
        return { couleurs: v, affichage: 'fantome' };
    }

    // La page (CRM, mode « Écarts ») demande la couleur de la maquette.
    private couleursHote(data: Record<string, unknown>) {
        const v = data.couleurs;
        if (v !== 'ecart' && v !== 'categorie' && v !== 'uniforme' && v !== 'origine') return;
        this.couleurDemandee = v;
        const c = this.chargee;
        if (c?.couche && (v !== 'ecart' || this.ecartsLus(c))) c.couche.regler(this.reglageCouleurs(c, v));
        this.rafraichir();
    }

    private choisirTolerance(t: number) {
        this.tolerance = t;
        this.appliquerEcarts();
        this.rafraichir();
    }

    private longueur(m: number): string {
        const a = Math.abs(m);
        if (a < 0.01) return `${nombre(a * 1000, 0)}${NBSP}mm`;
        // Au millimètre, sans « ,0 » pour un nombre rond de centimètres.
        const cm = Math.round(a * 1000) / 10;
        return `${nombre(cm, Number.isInteger(cm) ? 0 : 1)}${NBSP}cm`;
    }

    private libelleFace(f: FaceEcart, faces: number): string {
        if (f.face === 'dessus') return this.ctx.say('maquette.ecarts.face.dessus');
        if (faces < 2) return this.ctx.say('maquette.ecarts.face.seule');
        return this.ctx.say(f.face === '+' ? 'maquette.ecarts.face.une' : 'maquette.ecarts.face.autre');
    }

    private phraseEcart(f: FaceEcart): string {
        const say = this.ctx.say;
        const e = etatAffiche(f, this.tolerance);
        if (e === 'deduite') return say(f.origine === 'suppose' ? 'maquette.ecarts.phrase.suppose' : 'maquette.ecarts.phrase.deduit');
        if (e === 'non-conclu' || f.ecart === null) return say('maquette.ecarts.phrase.non-conclu');
        if (Math.abs(f.ecart) < 0.0005) return say('maquette.ecarts.phrase.suit');
        const sol = f.face === 'dessus';
        const cle = f.ecart < 0 ? (sol ? 'dessus' : 'avant') : (sol ? 'dessous' : 'retrait');
        return say(`maquette.ecarts.phrase.${cle}`, { d: this.longueur(f.ecart) });
    }

    // ── Élément ──

    private selectionner(element: number | null, impact: { point: P3, normale: P3 } | null) {
        const c = this.chargee;
        if (!c?.couche) return;
        c.couche.regler({ selection: element });
        this.impact = impact;
        this.rafraichir();
    }

    private lienMaquette(): string | null {
        const c = this.chargee;
        if (!c?.recue.lienMaquette || !c.modele) return null;
        const { camera } = this.global;
        const p = camera.getPosition();
        const position = this.versIfc([p.x, p.y, p.z]);
        const sel = c.couche?.etat.selection ?? null;
        const centre = sel !== null ? centreElement(c.modele, sel) : null;
        const f = camera.forward;
        const cibleMonde: P3 = centre ?? [p.x + f.x * 5, p.y + f.y * 5, p.z + f.z * 5];
        const cible = this.versIfc(cibleMonde);
        if (!position || !cible) return null;
        const id = sel !== null ? c.lue.meta.elements[sel]?.id : null;
        return `${c.recue.lienMaquette}#releve=${triple(position)};${triple(cible)}${id ? `;${encodeURIComponent(id)}` : ''}`;
    }

    private remarque() {
        const c = this.chargee;
        const sel = c?.couche?.etat.selection ?? null;
        if (!c || sel === null) return;
        const id = c.lue.meta.elements[sel]?.id;
        if (!id) return;
        const impact = this.impact;
        const point = impact ? this.versIfc(impact.point) : null;
        // Normale : seulement l'orientation (la pose n'a pas d'échelle notable).
        const pose = c.pose?.pose;
        const inv = pose && inverser(pose);
        let normale: P3 | null = null;
        if (impact && inv) {
            const { coords } = this.global;
            const o = coords.toSource(new Vec3(0, 0, 0));
            const n = coords.toSource(new Vec3(impact.normale[0], impact.normale[1], impact.normale[2]));
            const d: P3 = [n[0] - o[0], n[1] - o[1], n[2] - o[2]];
            const r = [inv[0] * d[0] + inv[1] * d[1] + inv[2] * d[2], inv[4] * d[0] + inv[5] * d[1] + inv[6] * d[2], inv[8] * d[0] + inv[9] * d[1] + inv[10] * d[2]];
            const l = Math.hypot(r[0], r[1], r[2]) || 1;
            normale = [r[0] / l, r[1] / l, r[2] / l];
        }
        this.prendreCapture().then((image) => {
            envoyerHote({ type: 'artlight:maquette-element', maquetteId: c.recue.id, globalId: id, point, normale, image });
            this.ctx.hint.flash(this.ctx.say('maquette.remarque.partie'));
        });
    }

    // ── Page hôte ──

    private allerDemande(data: Record<string, unknown>) {
        const aller = () => {
            const c = this.chargee;
            if (!c?.modele) return;
            if (typeof data.globalId === 'string') {
                const rang = rangElement(c.modele, data.globalId);
                if (rang >= 0) {
                    this.selectionner(rang, null);
                    this.allerElement(rang);
                }
                return;
            }
            const point = Array.isArray(data.point) && data.point.length === 3 && data.point.every(Number.isFinite) ?
                data.point as P3 : null;
            const monde = point && this.versMonde(point);
            if (monde) this.allerVers(monde, 3);
        };
        if (typeof data.maquetteId === 'string' && data.maquetteId !== this.choisie) this.choisir(data.maquetteId);
        if (!this.actif) this.ctx.openTool('maquetteMode');
        if (this.chargement) this.chargement.then(aller);
        else aller();
    }

    private allerElement(rang: number) {
        const c = this.chargee;
        if (!c?.modele) return;
        const centre = centreElement(c.modele, rang);
        if (!centre) return;
        let r = 0;
        const p = c.modele.positions;
        for (let i = 0; i < c.modele.sommetElement.length; i++) {
            if (c.modele.sommetElement[i] !== rang) continue;
            r = Math.max(r, Math.hypot(p[i * 3] - centre[0], p[i * 3 + 1] - centre[1], p[i * 3 + 2] - centre[2]));
        }
        this.allerVers(centre, Math.max(r * 2.5, 2.5));
    }

    private allerVers(cible: P3, distance: number) {
        const { camera, events } = this.global;
        const p = camera.getPosition();
        const dir = new Vec3(cible[0] - p.x, cible[1] - p.y, cible[2] - p.z);
        if (dir.length() < 1e-3) dir.copy(camera.forward);
        dir.normalize();
        const position = new Vec3(cible[0] - dir.x * distance, cible[1] - dir.y * distance, cible[2] - dir.z * distance);
        events.fire('equipement:goto', position, new Vec3(cible[0], cible[1], cible[2]));
    }

    // Demande de l'adresse (venant de la visionneuse BIM) : vue et élément.
    // Une vue rapprochée (on regardait un endroit précis) est reprise ; sinon
    // l'élément choisi est cadré ; sinon la caméra reste à la vue de départ
    // de la visite, et « Aller à la vue de la maquette » attend dans le panneau.
    private appliquerDemande() {
        if (this.demandeAppliquee) return;
        this.demandeAppliquee = true;
        const c = this.chargee;
        const d = this.demande;
        if (!c?.modele) return;
        const rang = d.element ? rangElement(c.modele, d.element) : -1;
        if (rang >= 0) this.selectionner(rang, null);
        if (d.vueIfc && vueRapprochee(d.vueIfc.position, d.vueIfc.cible, c.lue.meta.boite)) {
            this.allerVueIfc(d.vueIfc.position, d.vueIfc.cible);
            return;
        }
        if (rang >= 0) {
            this.allerElement(rang);
            return;
        }
        if (d.vueIfc) this.vueEnAttente = { position: d.vueIfc.position, cible: d.vueIfc.cible };
    }

    private allerVueIfc(positionIfc: P3, cibleIfc: P3) {
        const position = this.versMonde(positionIfc);
        const cible = this.versMonde(cibleIfc);
        if (!position || !cible) return;
        this.global.events.fire('equipement:goto', new Vec3(position[0], position[1], position[2]), new Vec3(cible[0], cible[1], cible[2]));
    }

    private prendreCapture(): Promise<string | null> {
        const { app } = this.global;
        return new Promise((resolve) => {
            const fini = () => {
                try {
                    const source = app.graphicsDevice.canvas as HTMLCanvasElement;
                    const k = Math.min(1, CAPTURE_MAX / Math.max(source.width, source.height));
                    const c = document.createElement('canvas');
                    c.width = Math.round(source.width * k);
                    c.height = Math.round(source.height * k);
                    c.getContext('2d')!.drawImage(source, 0, 0, c.width, c.height);
                    resolve(c.toDataURL('image/jpeg', 0.85));
                } catch (e) {
                    console.warn('Capture impossible', e);
                    resolve(null);
                }
            };
            app.once('frameend', fini);
            app.renderNextFrame = true;
        });
    }

    private capturer() {
        this.prendreCapture().then((image) => {
            envoyerHote({ type: 'artlight:maquette-capture', maquetteId: this.choisie, image });
        });
    }

    // ── Rideau ──

    // Vrai si le rideau cache la maquette sous ce point de l'écran.
    private rideauCache(clientX: number): boolean {
        if (!this.rideauActif) return false;
        const canvas = this.global.app.graphicsDevice.canvas as HTMLCanvasElement;
        const rect = canvas.getBoundingClientRect();
        return (clientX - rect.left) / rect.width < this.rideauPosition;
    }

    private majRideau() {
        const couche = this.chargee?.couche;
        const visible = this.rideauActif && !!couche?.enabled;
        if (!visible) {
            couche?.rideau(null);
            this.rideauEl?.remove();
            this.rideauEl = null;
            return;
        }
        if (!this.rideauEl) this.creerRideau();
        this.planRideau();
    }

    private creerRideau() {
        const ligne = document.createElement('div');
        ligne.id = 'maquetteRideau';
        const poignee = document.createElement('button');
        poignee.type = 'button';
        poignee.className = 'maquette-rideau-poignee';
        poignee.setAttribute('aria-label', this.ctx.say('maquette.rideau.poignee'));
        ligne.appendChild(poignee);
        const deplacer = (clientX: number) => {
            const canvas = this.global.app.graphicsDevice.canvas as HTMLCanvasElement;
            const rect = canvas.getBoundingClientRect();
            this.rideauPosition = Math.min(0.98, Math.max(0.02, (clientX - rect.left) / rect.width));
            this.planRideau();
        };
        poignee.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            poignee.setPointerCapture(e.pointerId);
            const bouger = (ev: PointerEvent) => deplacer(ev.clientX);
            const fin = () => {
                poignee.removeEventListener('pointermove', bouger);
                poignee.removeEventListener('pointerup', fin);
                poignee.removeEventListener('pointercancel', fin);
            };
            poignee.addEventListener('pointermove', bouger);
            poignee.addEventListener('pointerup', fin);
            poignee.addEventListener('pointercancel', fin);
        });
        poignee.addEventListener('keydown', (e) => {
            const pas = e.key === 'ArrowLeft' ? -0.02 : e.key === 'ArrowRight' ? 0.02 : 0;
            if (!pas) return;
            e.preventDefault();
            this.rideauPosition = Math.min(0.98, Math.max(0.02, this.rideauPosition + pas));
            this.planRideau();
        });
        // Sous la barre d'outils et les panneaux : posé avant eux dans #ui (ordre du DOM).
        const ui = document.getElementById('ui');
        ui?.insertBefore(ligne, document.getElementById('controlsWrap'));
        this.rideauEl = ligne;
    }

    // Plan vertical qui passe par la caméra et la ligne du rideau : la
    // maquette n'est dessinée qu'à droite.
    private planRideau() {
        const couche = this.chargee?.couche;
        if (!couche || !this.rideauEl) return;
        const { app, camera } = this.global;
        const canvas = app.graphicsDevice.canvas as HTMLCanvasElement;
        const rect = canvas.getBoundingClientRect();
        const x = rect.left + this.rideauPosition * rect.width;
        this.rideauEl.style.left = `${x}px`;
        const { direction } = this.rayon(x, rect.top + rect.height / 2);
        const up = camera.up;
        // Normale vers la droite de l'écran : direction × haut.
        const n = new Vec3().cross(new Vec3(direction[0], direction[1], direction[2]), up).normalize();
        const c = camera.getPosition();
        // Le shader écarte le côté positif : la normale est tournée à gauche.
        couche.rideau([-n.x, -n.y, -n.z, n.dot(c)]);
    }

    // ── Image ──

    private chaqueImage() {
        if (this.rideauEl) this.planRideau();
        this.dessinerReperes();
    }

    private dessinerReperes() {
        const canvas = this.dessin;
        if (!canvas) return;
        const w = window.innerWidth, h = window.innerHeight;
        const dpr = window.devicePixelRatio || 1;
        if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
            canvas.style.width = `${w}px`;
            canvas.style.height = `${h}px`;
        }
        const g = canvas.getContext('2d')!;
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, w, h);
        const reperes = this.calage?.reperes ?? [];
        g.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        for (const r of reperes) {
            const s = worldToScreen(this.global.camera, new Vec3(r.monde[0], r.monde[1], r.monde[2]));
            if (s.behind) continue;
            g.beginPath();
            g.arc(s.x, s.y, 6, 0, Math.PI * 2);
            g.fillStyle = r.maquette ? '#F59E0B' : '#84CC16';
            g.fill();
            g.lineWidth = 2;
            g.strokeStyle = '#09090b';
            g.stroke();
            g.fillStyle = '#fafafa';
            g.strokeStyle = 'rgba(9,9,11,0.85)';
            g.lineWidth = 3;
            g.strokeText(r.label, s.x + 9, s.y - 9);
            g.fillText(r.label, s.x + 9, s.y - 9);
        }
    }

    // ── Activation ──

    activate() {
        this.actif = true;
        const ui = document.getElementById('ui');
        this.dessin = document.createElement('canvas');
        this.dessin.style.cssText = 'position:fixed;top:0;left:0;pointer-events:none;';
        ui?.insertBefore(this.dessin, ui.firstChild);
        this.global.app.on('update', this.surUpdate);
        this.pointer.activate();
        this.rafraichir();
        this.consigne();
        this.charger();
    }

    deactivate() {
        if (!this.actif) return;
        this.actif = false;
        this.arreterCalage();
        this.pointer.deactivate();
        this.ctx.hint.clear(OWNER);
        if (this.panel) this.ctx.shell.close(OWNER);
        this.panel = null;
        this.dessin?.remove();
        this.dessin = null;
        // L'affichage de la maquette reste, avec son rideau : seul le panneau se ferme.
        if (!this.rideauEl) this.global.app.off('update', this.surUpdate);
    }

    private consigne() {
        if (!this.actif) return;
        const ctx = this.ctx;
        const calage = this.calage;
        if (calage) {
            const n = calage.couples.length + 1;
            ctx.hint.set(OWNER, {
                text: ctx.say(calage.enCours ? 'maquette.calage.releve' : 'maquette.calage.maquette', { n }),
                step: n,
                of: 3,
                keys: [{ key: 'Échap', label: ctx.say('maquette.calage.abandonner') }]
            });
            return;
        }
        if (this.chargee?.couche?.enabled) ctx.hint.set(OWNER, { text: ctx.say('maquette.hint') });
        else ctx.hint.clear(OWNER);
    }

    // ── Panneau ──

    private rafraichir() {
        if (!this.actif) return;
        const ctx = this.ctx;
        const body = ctx.shell.open(OWNER, ctx.say('maquette.title'));
        body.textContent = '';
        this.panel = body;
        const c = this.chargee;
        const recue = this.maquettes.find(m => m.id === this.choisie);
        ctx.shell.setSummary(OWNER, recue?.titre ?? '');

        if (this.maquettes.length > 1) {
            addSectionTitle(body, ctx.say('maquette.choix'));
            body.appendChild(createSegmented(this.maquettes.map(m => ({ value: m.id, label: m.titre })), this.choisie, id => this.choisir(id)));
        }

        if (this.erreur) {
            addNote(body, ctx.say('maquette.erreur', { raison: this.erreur }), true);
            ctx.shell.setActions(OWNER, [{ label: ctx.say('maquette.reessayer'), onClick: () => this.charger(), primary: true }]);
            return;
        }
        if (!c) {
            addNote(body, ctx.say(this.maquettes.length ? 'maquette.chargement' : 'maquette.aucune'));
            ctx.shell.setActions(OWNER, []);
            return;
        }

        this.sectionPose(body, c);

        // La fiche passe avant les réglages : c'est ce qu'on vient de toucher.
        const sel = c.couche?.etat.selection ?? null;
        if (sel !== null && c.modele) this.sectionFiche(body, c, sel);

        if (c.couche) {
            const couche = c.couche;
            body.appendChild(createSwitch(ctx.say('maquette.afficher'), couche.enabled, (v) => {
                couche.enabled = v;
                this.majRideau();
                this.consigne();
                this.rafraichir();
            }));
            if (couche.enabled) this.sectionAffichage(body, c, couche);
        }

        const actions = [];
        const vue = this.vueEnAttente;
        if (vue && c.pose && !this.calage) {
            actions.push({
                label: ctx.say('maquette.aller-vue'),
                onClick: () => {
                    this.vueEnAttente = null;
                    this.allerVueIfc(vue.position, vue.cible);
                    this.rafraichir();
                }
            });
        }
        if (this.calage) {
            actions.push({ label: ctx.say('maquette.calage.annuler'), onClick: () => this.arreterCalage() });
        } else if (this.peutCaler) {
            actions.push({
                label: ctx.say(c.pose ? 'maquette.calage.recaler' : 'maquette.calage.commencer'),
                onClick: () => this.commencerCalage(),
                primary: !c.pose
            });
        }
        ctx.shell.setActions(OWNER, actions);
    }

    private sectionPose(body: HTMLElement, c: Chargee) {
        const ctx = this.ctx;
        const p = c.pose;
        if (!p) {
            addNote(body, c.raisonSansPose ?? ctx.say('maquette.pose.aucune'), true);
            return;
        }
        if (p.provenance === 'provisoire') {
            addNote(body, ctx.say('maquette.pose.provisoire'), true);
            return;
        }
        if (p.validee) {
            addNote(body, ctx.say('maquette.pose.validee'));
            return;
        }
        if (p.provenance === 'georef' && p.controle) {
            const k = p.controle;
            addNote(body, ctx.say('maquette.pose.georef'), true);
            addRow(body, ctx.say('maquette.pose.rotation'), `${nombre(k.rotationDeg, 3)}°`);
            addRow(body, ctx.say('maquette.pose.echelle'), nombre(k.echelle, 6));
            if (k.ondulation !== null) addRow(body, ctx.say('maquette.pose.ondulation'), `${nombre(k.ondulation, 2)}${NBSP}m`);
            addRow(body, ctx.say('maquette.pose.residu'), `${nombre(k.residu * 1000, 1)}${NBSP}mm`);
            return;
        }
        if (p.provenance === 'trois-points') {
            addNote(body, ctx.say('maquette.pose.trois-points'), true);
            if (p.ecartControle !== null) addRow(body, ctx.say('maquette.pose.ecart-controle'), `${nombre(p.ecartControle * 100, 1)}${NBSP}cm`);
            return;
        }
        addNote(body, ctx.say('maquette.pose.a-verifier'), true);
    }

    private sectionAffichage(body: HTMLElement, c: Chargee, couche: CoucheMaquette) {
        const ctx = this.ctx;
        const etat = couche.etat;
        const lourde = this.lourde();
        addSectionTitle(body, ctx.say('maquette.affichage'));
        const affichages: { value: Affichage, label: string }[] = lourde ?
            [{ value: 'aretes', label: ctx.say('maquette.aretes') }] :
            [
                { value: 'aretes', label: ctx.say('maquette.aretes') },
                { value: 'fantome', label: ctx.say('maquette.fantome') },
                { value: 'pleine', label: ctx.say('maquette.pleine') }
            ];
        body.appendChild(createSegmented(affichages, etat.affichage, (v) => {
            couche.regler({ affichage: v });
            this.rafraichir();
        }));
        if (lourde) addNote(body, ctx.say('maquette.lourde'));
        if (etat.affichage === 'fantome') {
            body.appendChild(createRange({
                min: 0.1,
                max: 0.9,
                step: 0.05,
                value: etat.opacite,
                format: v => `${Math.round(v * 100)} %`,
                onCommit: v => couche.regler({ opacite: v })
            }));
        }
        body.appendChild(createSwitch(ctx.say('maquette.rideau'), this.rideauActif, (v) => {
            this.rideauActif = v;
            if (v) this.global.app.on('update', this.surUpdate);
            this.majRideau();
        }));

        const avecOrigine = c.lue.meta.elements.some(e => e.origine);
        const couleurs: { value: Couleurs, label: string }[] = [
            { value: 'categorie', label: ctx.say('maquette.couleur.categorie') },
            { value: 'uniforme', label: ctx.say('maquette.couleur.uniforme') }
        ];
        if (avecOrigine) couleurs.push({ value: 'origine', label: ctx.say('maquette.couleur.origine') });
        if (this.ecartsLus(c)) couleurs.push({ value: 'ecart', label: ctx.say('maquette.couleur.ecart') });
        addSectionTitle(body, ctx.say('maquette.couleur'));
        const choixCouleur = createSegmented(couleurs, etat.couleurs, (v) => {
            this.couleurDemandee = null;
            couche.regler(this.reglageCouleurs(c, v));
            this.rafraichir();
        });
        // Quatre choix ne tiennent pas sur une ligne : deux par ligne.
        if (couleurs.length > 3) choixCouleur.classList.add('maquette-choix-grille');
        body.appendChild(choixCouleur);
        if (c.ecarts === 'chargement') addNote(body, ctx.say('maquette.ecarts.chargement'));
        else if (c.ecarts === 'erreur') addNote(body, ctx.say('maquette.ecarts.erreur'), true);
        const ecarts = this.ecartsLus(c);
        if (etat.couleurs === 'ecart' && ecarts) this.sectionEcarts(body, c, ecarts);
        if (etat.couleurs === 'origine') {
            const legende = el('div', 'maquette-legende');
            for (const o of ['mesure', 'deduit', 'suppose'] as const) {
                const item = el('span', 'maquette-legende-item');
                const pastille = el('span', 'maquette-pastille');
                const [r, g, b] = COULEURS_ORIGINE[o];
                pastille.style.background = `rgb(${r},${g},${b})`;
                item.append(pastille, document.createTextNode(ctx.say(`maquette.origine.${o}`)));
                legende.appendChild(item);
            }
            body.appendChild(legende);
        }

        const niveaux = c.lue.meta.niveaux;
        if (niveaux.length > 1) {
            addSectionTitle(body, ctx.say('maquette.niveaux'));
            niveaux.forEach((n, i) => {
                body.appendChild(createSwitch(n.nom || ctx.say('maquette.niveau-sans-nom', { n: i + 1 }), !etat.niveauxMasques.has(i), (v) => {
                    const masques = new Set(couche.etat.niveauxMasques);
                    if (v) masques.delete(i);
                    else masques.add(i);
                    couche.regler({ niveauxMasques: masques });
                }));
            });
        }
        const presentes = new Set(c.modele?.cles ?? []);
        const categories = ORDRE_CATEGORIES.filter(k => presentes.has(k) && !CATEGORIES_CACHEES.has(k));
        if (categories.length > 1) {
            addSectionTitle(body, ctx.say('maquette.categories'));
            for (const k of categories) {
                body.appendChild(createSwitch(libelleCategorie(k), !etat.categoriesMasquees.has(k), (v) => {
                    const masquees = new Set(couche.etat.categoriesMasquees);
                    if (v) masquees.delete(k);
                    else masquees.add(k);
                    couche.regler({ categoriesMasquees: masquees });
                }));
            }
        }
    }

    private sectionEcarts(body: HTMLElement, c: Chargee, f: FichierEcarts) {
        const ctx = this.ctx;
        const tol = this.tolerance;
        addSectionTitle(body, ctx.say('maquette.ecarts.titre'));
        const s = synthetiser(f.faces, tol);
        addNote(body, s.dansTolerance === null ?
            ctx.say('maquette.ecarts.peu') :
            ctx.say('maquette.ecarts.synthese', { part: `${nombre(s.dansTolerance * 100, 0)}${NBSP}%`, tolerance: this.longueur(tol) }));
        if (f.calcul.le) {
            const d = new Date(f.calcul.le);
            if (!Number.isNaN(d.getTime())) addNote(body, ctx.say('maquette.ecarts.calcul-le', { date: d.toLocaleDateString(getLocale()) }));
        }
        addSectionTitle(body, ctx.say('maquette.ecarts.tolerance'));
        body.appendChild(createSegmented(TOLERANCES.map(t => ({ value: String(t), label: this.longueur(t) })), String(tol), v => this.choisirTolerance(Number(v))));

        const legende = el('div', 'maquette-legende');
        const pastille = (rgb: readonly number[], texte: string) => {
            const item = el('span', 'maquette-legende-item');
            const p = el('span', 'maquette-pastille');
            p.style.background = `rgb(${rgb.map(v => Math.round(v)).join(',')})`;
            item.append(p, document.createTextNode(texte));
            legende.appendChild(item);
        };
        for (const l of LEGENDE_ECARTS) pastille(l.couleur.map(v => v * 255), ctx.say(`maquette.ecarts.legende.${l.cle}`));
        pastille(COULEUR_SANS_ECART, ctx.say('maquette.ecarts.legende.sans'));
        body.appendChild(legende);

        const hors = facesHorsTolerance(f, tol);
        addSectionTitle(body, ctx.say('maquette.ecarts.alertes', { n: hors.length }));
        if (!hors.length) {
            addNote(body, ctx.say('maquette.ecarts.aucune', { tolerance: this.longueur(tol) }));
            return;
        }
        const parElement = facesParElement(f, tol);
        const liste = el('div', 'maquette-ecarts');
        for (const face of hors.slice(0, ALERTES_MAX)) {
            const rang = c.modele ? rangElement(c.modele, face.element) : -1;
            const ligne = el('button', 'maquette-ecart');
            ligne.type = 'button';
            const [r, g, b] = couleurEcart(face, tol);
            const p = el('span', 'maquette-pastille');
            p.style.background = `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;
            const nom = face.nom ?? c.lue.meta.elements[rang]?.nom ?? face.element;
            const titre = el('span', 'maquette-ecart-titre', `${nom} · ${this.libelleFace(face, parElement.get(face.element)?.length ?? 1)}`);
            const phrase = el('span', 'maquette-ecart-phrase', this.phraseEcart(face));
            const texte = el('span', 'maquette-ecart-texte');
            texte.append(titre, phrase);
            ligne.append(p, texte);
            if (rang >= 0) {
                ligne.addEventListener('click', () => {
                    this.selectionner(rang, null);
                    this.allerElement(rang);
                });
            } else {
                ligne.disabled = true;
            }
            liste.appendChild(ligne);
        }
        body.appendChild(liste);
        if (hors.length > ALERTES_MAX) addNote(body, ctx.say('maquette.ecarts.et-plus', { n: hors.length - ALERTES_MAX }));
    }

    // Lignes d'écart de l'élément choisi, une par face contrôlée.
    private ficheEcarts(body: HTMLElement, c: Chargee, id: string) {
        const f = this.ecartsLus(c);
        const faces = f ? facesParElement(f, this.tolerance).get(id) : undefined;
        if (!faces?.length) return;
        const ctx = this.ctx;
        const rang = (x: FaceEcart) => (x.face === '+' ? 0 : x.face === '-' ? 1 : 2);
        const ordre = [...faces].sort((a, b) => rang(a) - rang(b));
        for (const face of ordre) {
            const [r, g, b] = couleurEcart(face, this.tolerance);
            const t = el('div', 'maquette-ecart-fiche');
            const p = el('span', 'maquette-pastille');
            p.style.background = `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;
            const texte = el('span', 'maquette-ecart-texte');
            texte.append(el('span', 'maquette-ecart-titre', this.libelleFace(face, ordre.length)), el('span', 'maquette-ecart-phrase', this.phraseEcart(face)));
            t.append(p, texte);
            body.appendChild(t);
            if (face.p95 !== null && etatAffiche(face, this.tolerance) !== 'deduite') addRow(body, ctx.say('maquette.ecarts.p95'), this.longueur(face.p95));
            if (face.parts) addRow(body, ctx.say('maquette.ecarts.moins2'), `${nombre(face.parts['2cm'] * 100, 0)}${NBSP}%`);
            if (face.vue !== null) addRow(body, ctx.say('maquette.ecarts.vue'), `${nombre(face.vue * 100, 0)}${NBSP}%`);
        }
    }

    private sectionFiche(body: HTMLElement, c: Chargee, sel: number) {
        const ctx = this.ctx;
        const e = c.lue.meta.elements[sel];
        if (!e) return;
        addSectionTitle(body, e.nom || nomClasse(e.classe));
        addRow(body, ctx.say('maquette.fiche.type'), nomClasse(e.classe));
        addRow(body, ctx.say('maquette.fiche.categorie'), libelleCategorie(e.categorie));
        if (e.niveau !== null && c.lue.meta.niveaux[e.niveau]) addRow(body, ctx.say('maquette.fiche.niveau'), c.lue.meta.niveaux[e.niveau].nom);
        if (e.origine) addRow(body, ctx.say('maquette.fiche.origine'), ctx.say(`maquette.origine.${e.origine}`));
        if (e.tag) addRow(body, ctx.say('maquette.fiche.repere'), e.tag);
        this.ficheEcarts(body, c, e.id);
        const boutons = el('div', 'maquette-fiche-actions');
        const lien = this.lienMaquette();
        if (lien) {
            const a = el('button', 'tool-btn', ctx.say('maquette.fiche.ouvrir'));
            a.addEventListener('click', () => window.open(this.lienMaquette() ?? lien, '_blank', 'noopener'));
            boutons.appendChild(a);
        }
        if (c.recue.droits.relire && hoteConnu()) {
            const r = el('button', 'tool-btn', ctx.say('maquette.fiche.remarque'));
            r.addEventListener('click', () => this.remarque());
            boutons.appendChild(r);
        }
        const fermer = el('button', 'tool-btn', ctx.say('maquette.fiche.fermer'));
        fermer.addEventListener('click', () => this.selectionner(null, null));
        boutons.appendChild(fermer);
        body.appendChild(boutons);
    }

    destroy() {
        definirAccrocheMaquette(null);
        definirCoupeMaquette(null);
        this.deactivate();
        this.pointer.destroy();
        this.decharger();
        this.rideauEl?.remove();
        this.global.app.off('update', this.surUpdate);
    }
}

export { OutilMaquette };
