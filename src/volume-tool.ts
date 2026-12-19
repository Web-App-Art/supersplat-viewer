import { BoundingBox, Vec3 } from 'playcanvas';

import { formatCoordsInline } from './coordinates';
import { SplatBoxHighlight } from './splat-highlight';
import { createSegmented } from './tool-panel';
import { ToolPointerHandler } from './tool-pointer-handler';
import { ACCENT_COLOR, accentRgba, displayedLodInBox, drawEdgeLabel, getSplatCenters, loadFinestCenters, verticalAxis, worldToScreen } from './tool-utils';
import type { FinestResult, SplatCenters } from './tool-utils';
import { cubatureBoite } from './tools/boite-math';
import type { ResultatBoite } from './tools/boite-math';
import { getToolContext } from './tools/context';
import type { Capture, ToolContext } from './tools/context';
import { setEditingReleve } from './tools/overlay';
import { centersToWorld } from './tools/probe';
import type { ReleveZone } from './tools/releves-model';
import { enregistrerOuverture } from './tools/releves-router';
import { allerAuReleve, toTriple, toVec3, valeurTexte, vueCourante } from './tools/releves-ui';
import { addList, addNote, addRow, addSectionTitle, addUnitField, el } from './tools/shell-dom';
import { area as fmtArea, ctl, len, num, onLengthUnitChange, vol } from './tools/unit-setting';
import { dessinerZone, fermerContour, ongletsZone, preparerCanevas, presDuPremier, versTriple, versVec3 } from './tools/zone-dessin';
import { centroide, cubature, planAltitude, planSolAutour, planTroisPoints, repere } from './tools/zone-math';
import type { ModeReference, ResultatCubature } from './tools/zone-math';
import { oublierZone, prendreDemandeContour, publierZone, zoneAReprendre } from './tools/zone-partagee';
import type { LienZone } from './tools/zone-partagee';
import type { Global } from './types';

// ARTLIGHT (outils v2, lot D) : cubature par contour et plan de référence.
//
// 1. On trace le contour au pied de ce qu'on veut cuber (la zone partagée
//    avec Surface et Planéité : une zone tracée ailleurs se cube sans la
//    retracer).
// 2. Le plan de référence : « Sol autour » (plan ajusté sur le relevé dans
//    une couronne de 30 cm autour du contour), « 3 points » (trois clics),
//    ou « Altitude » (saisie dans le repère affiché, plan horizontal).
// 3. Le volume au-dessus du plan (tas, remblai) et en dessous (creux), lus
//    sur le détail le plus fin du modèle (zone-math.ts, `cubature`).
//
// La boîte à poignées (TKT-170) est revenue après l'essai de Maxime du
// 19/12/2026 (« plus simple avec le cube ») : c'est la forme par défaut, le
// contour la seconde, pour un tas ou un trou de forme libre. Les deux formes
// gardent chacune leur tracé et leur relevé ; une cubature gardée en boîte se
// rouvre en boîte. Ouverte depuis l'onglet d'une zone (Surface, Planéité),
// la Cubature s'ouvre en contour, sur cette zone.
// Voir docs/outils-v2.md, §5.2 et §5.2 bis.

type VolumeState = 'idle' | 'placing' | 'closed';

type Forme = 'boite' | 'contour';

type BoiteState = 'idle' | 'placed';

type V3 = [number, number, number];

type Snapshot = {
    forme: Forme;
    state: VolumeState;
    points: V3[];
    mode: ModeReference;
    refPoints: V3[];
    altitude: number | null;
    id: string | null;
    boite: {
        state: BoiteState;
        center: V3;
        halfExtents: V3;
        yaw: number;
        id: string | null;
    };
};

// Fiabilité du détail lu : tout le détail (modèle simple ou niveau 0 du
// LOD), en chargement, ou partiel avec sa raison.
type Fiabilite =
    | { etat: 'fiable' }
    | { etat: 'chargement' }
    | { etat: 'partiel'; raison: 'finer' | 'too-large' | 'failed' | 'unsupported' };

type Calcul = {
    resultat: ResultatCubature | null;
    // Sol autour : nombre de points du plan et leur écart type ; null si la
    // couronne est presque vide.
    sol: { points: number; ecartType: number } | null;
    plan: { n: V3; d: number } | null;
};

const OWNER = 'volumeMeasureMode';

const toArr = (v: Vec3): V3 => [v.x, v.y, v.z];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// Marges de lecture autour du contour : la couronne du sol (30 cm) et un
// peu plus ; le long de la verticale, de quoi prendre un tas ou une fosse.
const MARGE = 0.5;
const HAUTEUR_LUE = 30;
const RECOMPUTE_DELAY = 150;

// Boîte : une poignée par face (±X, ±Y, ±Z locaux), puis le centre en dernier
// pour que les faces restent attrapables quand la boîte est petite à l'écran.
const FACE_HANDLES: { axis: 0 | 1 | 2; sign: 1 | -1 }[] = [
    { axis: 0, sign: 1 }, { axis: 0, sign: -1 },
    { axis: 1, sign: 1 }, { axis: 1, sign: -1 },
    { axis: 2, sign: 1 }, { axis: 2, sign: -1 }
];
const CENTER_HANDLE = FACE_HANDLES.length;
const DEFAULT_SIZE = 1;             // m, arête de la boîte posée au clic
const MIN_HALF_EXTENT = 0.005;      // m, une boîte ne descend pas sous 1 cm
const MARGE_BOITE = 0.05;           // m, autour de la boîte à la lecture
// Sous ce nombre de points dans la boîte, la mesure est grossière : en LOD,
// c'est le signe qu'un niveau de détail faible est lu à cet endroit.
const LOW_DENSITY_POINTS = 1000;

class VolumeTool {
    private global: Global;

    private pointerHandler: ToolPointerHandler;

    // Forme montée : la boîte par défaut, le contour au choix.
    private forme: Forme = 'boite';

    private state: VolumeState = 'idle';

    private currentPoints: Vec3[] = [];

    private mode: ModeReference = 'sol';

    // Les trois points du sol, mode « 3 points ».
    private refPoints: Vec3[] = [];

    // Mode « Altitude » : hauteur le long de la verticale de la scène
    // (repère du moteur). La saisie se fait dans le repère affiché.
    private altitude: number | null = null;

    private releveId: string | null = null;

    private lien: LienZone | null = null;

    private calcul: Calcul | null = null;

    private computing = false;

    private fiabilite: Fiabilite = { etat: 'fiable' };

    // Détail le plus fin chargé pour l'emprise (modèle LOD).
    private finest: { box: BoundingBox; data: SplatCenters } | null = null;

    private finestRequest = 0;

    private recomputeTimer: ReturnType<typeof setTimeout> | null = null;

    private computedKey = '';

    private overlay: HTMLDivElement | null = null;

    private drawCanvas: HTMLCanvasElement | null = null;

    private active = false;

    private offUnit: (() => void) | null = null;

    private updateHandler: ((dt: number) => void) | null = null;

    // ── Boîte ──

    private boiteState: BoiteState = 'idle';

    // Boîte orientée : centre, demi-dimensions sur ses axes locaux, lacet
    // autour de Y (le fond reste horizontal).
    private center = new Vec3();

    private halfExtents = new Vec3(DEFAULT_SIZE / 2, DEFAULT_SIZE / 2, DEFAULT_SIZE / 2);

    private yaw = 0;

    private axes = [new Vec3(1, 0, 0), new Vec3(0, 1, 0), new Vec3(0, 0, 1)];

    // Poignées déplacées par ToolPointerHandler, et leur dernière position
    // connue pour retrouver celle qui a bougé.
    private handles: Vec3[] = [];

    private lastHandles: Vec3[] = [];

    private boiteReleveId: string | null = null;

    private boiteResultat: ResultatBoite | null = null;

    private yawBefore: Capture<Snapshot> | null = null;

    private boiteVals: { dims?: HTMLElement; yaw?: HTMLElement; yawInput?: HTMLInputElement } = {};

    // Points de la boîte teintés, pour voir ce qui est compté.
    private highlight: SplatBoxHighlight;

    private highlightEnabled = true;

    constructor(global: Global) {
        enregistrerOuverture(OWNER, r => r.type === 'zone' && this.openReleve(r));
        this.global = global;
        this.highlight = new SplatBoxHighlight(global);
        for (let i = 0; i <= CENTER_HANDLE; i++) {
            this.handles.push(new Vec3());
            this.lastHandles.push(new Vec3());
        }
        const boite = () => this.forme === 'boite';
        this.pointerHandler = new ToolPointerHandler(global, {
            owner: OWNER,
            onCanvasClick: (pos, clientX, clientY) => (boite() ? this.handleBoxClick(pos) : this.handleClick(pos, clientX, clientY)),
            getDraggablePoints: () => (boite() ? (this.boiteState === 'placed' ? this.handles : []) : this.state === 'closed' && !this.pickingRef() ? this.currentPoints : []),
            getSnapPoints: () => (boite() ? [] : [...this.currentPoints, ...this.refPoints]),
            getAnchor: () => (!boite() && this.state === 'placing' && this.currentPoints.length ? this.currentPoints[this.currentPoints.length - 1] : null),
            dragOnSurface: () => !boite(),
            // Boîte posée : plus de point attendu, ni loupe ni accrochage au survol.
            wantsPoint: () => !(boite() && this.boiteState === 'placed'),
            // Une boîte se pose d'un clic : il n'y a pas de tracé en cours.
            isTracing: () => !boite() && (this.state === 'placing' || (this.pickingRef() && this.refPoints.length > 0)),
            removeLastPoint: () => !boite() && this.removeLastPoint(),
            abandonTracing: () => !boite() && this.abandonTracing(),
            closeTracing: () => !boite() && this.closeZone(),
            closeLabel: () => this.ctx.say('history.zone-closed'),
            snapshot: () => this.snapshot(),
            restore: s => this.restore(s as Snapshot),
            clickLabel: () => this.ctx.say(boite() ? 'history.box-placed' : this.pickingRef() ? 'history.ref-point' : this.clickWillClose() ? 'history.zone-closed' : 'history.point-added')
        });
    }

    private get ctx(): ToolContext {
        return getToolContext();
    }

    private get up(): V3 {
        return toArr(verticalAxis(this.global));
    }

    // Un clic pose un point du plan de référence.
    private pickingRef() {
        return this.forme === 'contour' && this.state === 'closed' && this.mode === 'points' && this.refPoints.length < 3;
    }

    // La forme montée a de quoi calculer un volume.
    private pret() {
        return this.forme === 'boite' ? this.boiteState === 'placed' : this.state === 'closed';
    }

    activate() {
        const { app } = this.global;

        this.overlay = document.createElement('div');
        this.overlay.id = 'volumeMeasureOverlay';
        const ui = document.querySelector('#ui');
        ui.insertBefore(this.overlay, ui.firstChild);

        this.drawCanvas = document.createElement('canvas');
        this.drawCanvas.style.cssText = 'position:fixed;top:0;left:0;pointer-events:none;';
        this.overlay.appendChild(this.drawCanvas);

        this.pointerHandler.activate();
        this.active = true;
        this.offUnit = onLengthUnitChange(() => this.refresh());

        // Ouverte depuis l'onglet d'une zone : le contour, sur cette zone.
        if (prendreDemandeContour()) this.forme = 'contour';
        this.adoptSharedZone();

        this.updateHandler = () => {
            if (this.forme === 'boite') this.syncFromHandles();
            else this.watchPoints();
            this.render();
        };
        app.on('update', this.updateHandler);

        // La boîte ou la zone de la fois précédente revient, recalculée (le
        // détail chargé a pu changer).
        this.computedKey = '';
        if (this.forme === 'boite' && this.boiteState === 'placed') this.writeHandles();
        if (this.pret()) this.scheduleRecompute(0);
        this.refresh();
    }

    deactivate() {
        const { app } = this.global;

        if (this.updateHandler) {
            app.off('update', this.updateHandler);
            this.updateHandler = null;
        }

        this.active = false;
        this.offUnit?.();
        this.offUnit = null;
        this.pointerHandler.deactivate();
        this.cancelRecompute();
        this.finestRequest++;
        this.ctx.shell.close(OWNER);
        this.ctx.hint.clear(OWNER);
        this.highlight.clear();
        this.sync();
        setEditingReleve(OWNER, null);

        if (this.overlay) {
            this.overlay.remove();
            this.overlay = null;
        }

        this.drawCanvas = null;
        // La boîte et la zone restent : elles reviennent à la réouverture.
    }

    // ── Forme ──

    private setForme(forme: Forme) {
        if (forme === this.forme) return;
        this.sync();
        this.cancelRecompute();
        this.finestRequest++;
        this.pointerHandler.reset();
        this.forme = forme;
        if (forme === 'contour') {
            this.highlight.clear();
            this.adoptSharedZone();
        } else if (this.boiteState === 'placed') {
            this.writeHandles();
        }
        this.ctx.shell.keepHeightOnce();
        this.computedKey = '';
        if (this.pret()) this.scheduleRecompute(0);
        this.refresh();
    }

    destroy() {
        this.deactivate();
        this.pointerHandler.destroy();
    }

    // ── Zone partagée ──

    private adoptSharedZone() {
        if (this.state === 'placing') return;
        const z = zoneAReprendre(this.lien);
        if (!z) return;
        if (!this.lien || this.lien.id !== z.id) {
            this.sync();
            this.releveId = null;
            this.refPoints = [];
            this.altitude = null;
            this.mode = 'sol';
        }
        this.lien = { id: z.id, version: z.version };
        this.currentPoints = z.points.map(versVec3);
        this.state = 'closed';
        this.calcul = null;
        this.pointerHandler.reset();
    }

    private publish() {
        if (this.state !== 'closed' || this.currentPoints.length < 3) return;
        this.lien = publierZone(this.lien, this.currentPoints.map(versTriple));
    }

    // ── Gestes ──

    private clickWillClose() {
        if (this.state !== 'placing') return false;
        return presDuPremier(this.global.camera, this.currentPoints, this.pointerHandler.mouseX, this.pointerHandler.mouseY, this.ctx.isTouch());
    }

    private handleClick(pos: Vec3, clientX: number, clientY: number) {
        if (this.state === 'idle') {
            this.startZone(pos);
        } else if (this.state === 'placing') {
            if (presDuPremier(this.global.camera, this.currentPoints, clientX, clientY, this.ctx.isTouch())) {
                this.closeZone();
                return;
            }
            this.currentPoints.push(pos.clone());
        } else if (this.pickingRef()) {
            this.refPoints.push(pos.clone());
            if (this.refPoints.length === 3) this.scheduleRecompute(0);
        } else {
            if (this.pointerHandler.selectedIndex >= 0) {
                this.pointerHandler.selectedIndex = -1;
                return;
            }
            // La cubature reste au carnet, la suivante commence.
            this.sync();
            this.releveId = null;
            this.lien = null;
            this.startZone(pos);
        }
        this.refresh();
    }

    private startZone(pos: Vec3) {
        this.currentPoints = [pos.clone()];
        this.state = 'placing';
        this.calcul = null;
        this.refPoints = [];
        this.cancelRecompute();
    }

    private closeZone() {
        if (this.state !== 'placing') return;
        const pts = fermerContour(this.currentPoints);
        if (pts.length < 3) return;
        this.currentPoints = pts;
        this.state = 'closed';
        this.lien = null;
        this.publish();
        this.scheduleRecompute(0);
        this.refresh();
    }

    private closeFromButton() {
        this.pointerHandler.track(this.ctx.say('history.zone-closed'), () => this.closeZone());
    }

    private removeLastPoint() {
        if (this.state === 'placing') {
            this.currentPoints.pop();
            if (!this.currentPoints.length) this.state = 'idle';
        } else if (this.mode === 'points' && this.refPoints.length) {
            this.refPoints.pop();
            this.scheduleRecompute(0);
        }
        this.refresh();
    }

    private abandonTracing() {
        if (this.state === 'closed' && this.mode === 'points') {
            this.refPoints = [];
            this.scheduleRecompute(0);
            this.refresh();
            return;
        }
        this.abandon();
    }

    private setMode(mode: ModeReference) {
        if (mode === this.mode) return;
        this.pointerHandler.track(this.ctx.say('history.reference-changed'), () => {
            this.mode = mode;
            if (mode === 'points') this.refPoints = [];
            if (mode === 'altitude' && this.altitude === null) this.altitude = this.lowestVertex();
            this.scheduleRecompute(0);
            this.refresh();
        });
    }

    private lowestVertex() {
        const up = this.up;
        return Math.min(...this.currentPoints.map(p => dot(toArr(p), up)));
    }

    // ── Altitude dans le repère affiché ──

    // Pente de la hauteur affichée le long de la verticale, et sa valeur au
    // centre de la zone ramené à la hauteur 0.
    private displayFrame() {
        const up = this.up;
        const c = centroide(this.currentPoints.map(toArr));
        const base: V3 = [c[0] - up[0] * dot(c, up), c[1] - up[1] * dot(c, up), c[2] - up[2] * dot(c, up)];
        const coords = this.global.coords;
        if (typeof coords?.toDisplay !== 'function') return { z0: 0, s: 1 };
        const z0 = coords.toDisplay(versVec3(base))[2];
        const z1 = coords.toDisplay(new Vec3(base[0] + up[0], base[1] + up[1], base[2] + up[2]))[2];
        return { z0, s: Math.abs(z1 - z0) > 1e-9 ? z1 - z0 : 1 };
    }

    private altitudeAffichee(h: number) {
        const { z0, s } = this.displayFrame();
        return z0 + s * h;
    }

    private altitudeMonde(a: number) {
        const { z0, s } = this.displayFrame();
        return (a - z0) / s;
    }

    // ── Carnet ──

    private sync() {
        this.syncContour();
        this.syncBoite();
    }

    private syncContour() {
        const store = this.ctx.releves;
        if (this.releveId && !store.isMine(this.releveId)) {
            this.releveId = null;
            this.state = 'idle';
            this.currentPoints = [];
            this.calcul = null;
            this.pointerHandler.reset();
            return;
        }
        if (this.state !== 'closed' || this.currentPoints.length < 3) return;
        this.publish();
        const points = this.currentPoints.map(toTriple);
        const old = store.get(this.releveId);
        const r0 = this.calcul?.resultat;
        const resultats: Record<string, number> = {};
        if (!this.computing && r0) {
            resultats.volume = r0.dessus;
            resultats.dessous = r0.dessous;
            resultats.hauteurMax = r0.hauteurMax;
            resultats.profondeurMax = r0.profondeurMax;
            resultats.surface = r0.surface;
        }
        const reference: ReleveZone['reference'] = { mode: this.mode };
        if (this.mode === 'points' && this.refPoints.length) reference.points = this.refPoints.map(toTriple);
        if (this.mode === 'altitude' && this.altitude !== null) reference.altitude = this.altitude;
        const r = store.upsert({
            id: this.releveId ?? undefined,
            type: 'zone',
            lecture: 'cubature',
            points,
            ouvertures: [],
            reference,
            resultats: Object.keys(resultats).length ? resultats : (old?.type === 'zone' ? old.resultats : {}),
            vue: old?.vue ?? vueCourante(this.global, centroide(points))
        });
        this.releveId = r.id;
    }

    // Rouvre une cubature du carnet, dans sa forme.
    openReleve(r: ReleveZone) {
        this.sync();
        if (r.boite) {
            this.openBoite(r);
            return;
        }
        if (this.forme !== 'contour') {
            this.cancelRecompute();
            this.highlight.clear();
            this.forme = 'contour';
        }
        this.releveId = r.id;
        this.currentPoints = r.points.map(toVec3);
        this.state = 'closed';
        this.refPoints = [];
        this.altitude = null;
        this.mode = 'sol';
        if (r.reference) {
            this.mode = r.reference.mode;
            this.refPoints = (r.reference.points ?? []).slice(0, 3).map(toVec3);
            this.altitude = r.reference.altitude ?? null;
        }
        if (this.mode === 'altitude' && this.altitude === null) this.altitude = this.lowestVertex();
        this.calcul = null;
        this.lien = null;
        this.publish();
        this.pointerHandler.reset();
        this.computedKey = '';
        this.scheduleRecompute(0);
        this.refresh();
    }

    private abandon() {
        if (this.releveId) this.ctx.releves.remove(this.releveId);
        oublierZone(this.lien);
        this.releveId = null;
        this.lien = null;
        this.state = 'idle';
        this.currentPoints = [];
        this.refPoints = [];
        this.calcul = null;
        this.cancelRecompute();
        this.pointerHandler.reset();
        this.refresh();
    }

    private clearFromButton() {
        const ctx = this.ctx;
        const boite = this.forme === 'boite';
        const done = this.pointerHandler.track(ctx.say(boite ? 'history.box-cleared' : 'history.zone-cleared'), () => (boite ? this.clearBoite() : this.abandon()));
        if (done) ctx.toast.show(ctx.say('volume.cleared'), { label: ctx.say('history.undo'), onClick: () => ctx.undo() });
    }

    private deleteKept(id: string) {
        const ctx = this.ctx;
        const done = this.pointerHandler.track(ctx.say(id === this.boiteReleveId ? 'history.box-cleared' : 'history.zone-cleared'), () => {
            if (id === this.releveId) {
                this.abandon();
            } else if (id === this.boiteReleveId) {
                this.clearBoite();
            } else {
                ctx.releves.remove(id);
                this.refresh();
            }
        });
        if (done) ctx.toast.show(ctx.say('volume.cleared'), { label: ctx.say('history.undo'), onClick: () => ctx.undo() });
    }

    private copyCurrent() {
        const v = this.forme === 'boite' ? this.boiteResultat?.volume : this.calcul?.resultat?.dessus;
        if (v === undefined || v === null) return;
        const text = vol(v);
        navigator.clipboard?.writeText(text).then(
            () => this.ctx.hint.flash(this.ctx.say('measure.copied', { value: text }), 2500),
            () => this.ctx.hint.flash(this.ctx.say('measure.copy-failed'), 2500)
        );
    }

    // ── Historique ──

    private snapshot(): Snapshot {
        this.sync();
        const c = this.center, h = this.halfExtents;
        return {
            forme: this.forme,
            state: this.state,
            points: this.currentPoints.map(toArr),
            mode: this.mode,
            refPoints: this.refPoints.map(toArr),
            altitude: this.altitude,
            id: this.releveId,
            boite: { state: this.boiteState, center: [c.x, c.y, c.z], halfExtents: [h.x, h.y, h.z], yaw: this.yaw, id: this.boiteReleveId }
        };
    }

    private restore(s: Snapshot) {
        this.cancelRecompute();
        this.forme = s.forme;
        this.boiteState = s.boite.state;
        this.center.set(...s.boite.center);
        this.halfExtents.set(...s.boite.halfExtents);
        this.yaw = s.boite.yaw;
        this.boiteReleveId = s.boite.id;
        this.boiteResultat = null;
        this.updateAxes();
        if (this.forme === 'boite' && this.boiteState === 'placed') this.writeHandles();
        else this.highlight.clear();
        this.state = s.state;
        this.currentPoints = s.points.map(versVec3);
        this.mode = s.mode;
        this.refPoints = s.refPoints.map(versVec3);
        this.altitude = s.altitude;
        this.releveId = s.id;
        this.pointerHandler.reset();
        this.calcul = null;
        this.computedKey = '';
        if (this.state === 'closed') this.publish();
        if (this.pret()) this.scheduleRecompute(0);
        this.refresh();
    }

    // ── Boîte ──

    // La boîte se pose sur le point cliqué, face à la caméra ; une boîte
    // déjà posée ne bouge que par ses poignées.
    private handleBoxClick(pos: Vec3) {
        if (this.boiteState === 'placed') {
            this.pointerHandler.selectedIndex = -1;
            return;
        }
        const forward = this.global.camera.forward;
        this.yaw = Math.hypot(forward.x, forward.z) > 1e-6 ? Math.atan2(-forward.x, -forward.z) : 0;
        this.halfExtents.set(DEFAULT_SIZE / 2, DEFAULT_SIZE / 2, DEFAULT_SIZE / 2);
        this.center.set(pos.x, pos.y + DEFAULT_SIZE / 2, pos.z);
        this.boiteState = 'placed';
        this.boiteReleveId = null;
        this.boiteResultat = null;
        this.updateAxes();
        this.writeHandles();
        this.scheduleRecompute(0);
        this.refresh();
    }

    private clearBoite() {
        if (this.boiteReleveId) this.ctx.releves.remove(this.boiteReleveId);
        this.boiteReleveId = null;
        this.boiteState = 'idle';
        this.boiteResultat = null;
        if (this.forme === 'boite') this.cancelRecompute();
        this.highlight.clear();
        this.pointerHandler.reset();
        this.refresh();
    }

    // Garde la boîte au carnet et en prépare une autre.
    private startNewBox() {
        this.pointerHandler.track(this.ctx.say('history.box-new'), () => {
            this.sync();
            this.boiteReleveId = null;
            this.boiteState = 'idle';
            this.boiteResultat = null;
            this.cancelRecompute();
            this.highlight.clear();
            this.pointerHandler.reset();
            this.refresh();
        });
    }

    // La boîte posée est un relevé du carnet ; il suit chaque réglage. Le
    // volume n'est écrit qu'une fois calculé pour la boîte telle qu'elle est.
    private syncBoite() {
        const store = this.ctx.releves;
        if (this.boiteReleveId && !store.isMine(this.boiteReleveId)) {
            this.boiteReleveId = null;
            this.boiteState = 'idle';
            this.boiteResultat = null;
            this.highlight.clear();
            return;
        }
        if (this.boiteState !== 'placed') return;
        const c = this.center, h = this.halfExtents;
        const sol = this.corners().filter((_, i) => !(i & 2));
        // Ordre du contour : (-x,-z), (+x,-z), (+x,+z), (-x,+z).
        const contour = [sol[0], sol[1], sol[3], sol[2]].map(toArr);
        const old = store.get(this.boiteReleveId);
        const res = this.boiteResultat;
        const enCours = this.computing && this.forme === 'boite';
        const r = store.upsert({
            id: this.boiteReleveId ?? undefined,
            type: 'zone',
            lecture: 'cubature',
            points: contour,
            ouvertures: [],
            boite: { centre: [c.x, c.y, c.z], demiTailles: [h.x, h.y, h.z], cap: this.yaw },
            resultats: !enCours && res ? { volume: res.volume, couverture: res.couverture, hauteurMax: res.hauteurMax } : (old?.type === 'zone' ? old.resultats : {}),
            vue: old?.vue ?? vueCourante(this.global, [c.x, c.y, c.z])
        });
        this.boiteReleveId = r.id;
    }

    // Rouvre une cubature en boîte du carnet pour la corriger.
    private openBoite(r: ReleveZone) {
        if (!r.boite) return;
        this.cancelRecompute();
        this.forme = 'boite';
        this.boiteReleveId = r.id;
        this.boiteState = 'placed';
        this.center.set(...r.boite.centre);
        this.halfExtents.set(...r.boite.demiTailles);
        this.yaw = r.boite.cap;
        this.boiteResultat = null;
        this.pointerHandler.reset();
        this.updateAxes();
        this.writeHandles();
        this.scheduleRecompute(0);
        this.refresh();
    }

    private updateAxes() {
        const c = Math.cos(this.yaw);
        const s = Math.sin(this.yaw);
        this.axes[0].set(c, 0, -s);
        this.axes[1].set(0, 1, 0);
        this.axes[2].set(s, 0, c);
    }

    private halfExtent(axis: number): number {
        return axis === 0 ? this.halfExtents.x : axis === 1 ? this.halfExtents.y : this.halfExtents.z;
    }

    private setHalfExtent(axis: number, value: number) {
        if (axis === 0) this.halfExtents.x = value;
        else if (axis === 1) this.halfExtents.y = value;
        else this.halfExtents.z = value;
    }

    // À chaque changement de la boîte : replace les poignées et fait suivre
    // la surbrillance.
    private writeHandles() {
        FACE_HANDLES.forEach(({ axis, sign }, i) => {
            this.handles[i].copy(this.axes[axis]).mulScalar(sign * this.halfExtent(axis)).add(this.center);
        });
        this.handles[CENTER_HANDLE].copy(this.center);
        for (let i = 0; i < this.handles.length; i++) this.lastHandles[i].copy(this.handles[i]);
        this.updateHighlight();
    }

    private updateHighlight() {
        if (this.active && this.forme === 'boite' && this.boiteState === 'placed' && this.highlightEnabled) {
            this.highlight.set(this.center, this.axes[0], this.axes[2], this.halfExtents);
        } else {
            this.highlight.clear();
        }
    }

    // ToolPointerHandler déplace librement la poignée attrapée ; on traduit
    // ce déplacement en translation (centre) ou en redimensionnement (face,
    // la face opposée restant fixe), puis on replace toutes les poignées.
    private syncFromHandles() {
        if (this.boiteState !== 'placed') return;
        const moved = this.handles.findIndex((h, i) => !h.equals(this.lastHandles[i]));
        if (moved < 0) return;
        const delta = new Vec3().sub2(this.handles[moved], this.lastHandles[moved]);
        if (moved === CENTER_HANDLE) {
            this.center.add(delta);
        } else {
            const { axis, sign } = FACE_HANDLES[moved];
            const dir = this.axes[axis];
            const half = this.halfExtent(axis);
            // Position des deux faces le long de l'axe, relative au centre.
            const opposite = -sign * half;
            let face = sign * half + delta.dot(dir);
            if (sign * (face - opposite) < 2 * MIN_HALF_EXTENT) face = opposite + sign * 2 * MIN_HALF_EXTENT;
            this.setHalfExtent(axis, Math.abs(face - opposite) / 2);
            this.center.add(new Vec3().copy(dir).mulScalar((face + opposite) / 2));
        }
        this.writeHandles();
        this.scheduleRecompute(RECOMPUTE_DELAY);
    }

    private corners(): Vec3[] {
        const [ax, ay, az] = this.axes;
        const { x: hx, y: hy, z: hz } = this.halfExtents;
        const out: Vec3[] = [];
        // Indice binaire : bit 0 → X, bit 1 → Y, bit 2 → Z.
        for (let i = 0; i < 8; i++) {
            const p = this.center.clone();
            p.add(new Vec3().copy(ax).mulScalar(i & 1 ? hx : -hx));
            p.add(new Vec3().copy(ay).mulScalar(i & 2 ? hy : -hy));
            p.add(new Vec3().copy(az).mulScalar(i & 4 ? hz : -hz));
            out.push(p);
        }
        return out;
    }

    private yawDegrees() {
        let deg = Math.round(this.yaw * 180 / Math.PI);
        if (deg > 180) deg -= 360;
        if (deg < -180) deg += 360;
        return deg;
    }

    private fillBoitePanel(body: HTMLElement) {
        const ctx = this.ctx;
        this.boiteVals = {};
        if (this.boiteState === 'idle') {
            ctx.shell.setSummary(OWNER, '');
            addNote(body, ctx.say('volume.box-empty'));
            addUnitField(body);
            ctx.shell.setActions(OWNER, []);
            return;
        }

        const res = this.boiteResultat;
        ctx.shell.setSummary(OWNER, this.computing && !res ? ctx.say('volume.computing') : res ? vol(res.volume) : '');
        const detail = el('div', 'shell-detail');
        body.appendChild(detail);
        this.boiteVals.dims = addRow(detail, ctx.say('volume.box-dims'), '');
        if (res) {
            addRow(detail, ctx.say('volume.max-height'), len(res.hauteurMax));
            addRow(detail, ctx.say('volume.coverage'), `${num(res.couverture * 100, 0)} %`, ctx.say('volume.coverage-title'));
            this.addReliability(detail);
            if (res.points < LOW_DENSITY_POINTS) addNote(detail, ctx.say('volume.low-density'), true);
        }

        // Orientation de la boîte autour de la verticale ; un geste du
        // curseur est un pas d'historique.
        const yawRow = el('label', 'shell-field');
        const yawInput = el('input');
        yawInput.type = 'range';
        yawInput.min = '-180';
        yawInput.max = '180';
        yawInput.step = '1';
        yawInput.dataset.field = 'rotation';
        yawInput.value = String(this.yawDegrees());
        const yawValue = el('span', 'shell-field-value');
        const begin = () => {
            this.yawBefore ??= ctx.capture(() => this.snapshot());
        };
        yawInput.addEventListener('pointerdown', begin);
        yawInput.addEventListener('keydown', begin);
        yawInput.addEventListener('input', () => {
            begin();
            this.yaw = Number(yawInput.value) * Math.PI / 180;
            this.updateAxes();
            this.writeHandles();
            this.scheduleRecompute(RECOMPUTE_DELAY);
            this.global.app.renderNextFrame = true;
        });
        yawInput.addEventListener('change', () => {
            const before = this.yawBefore;
            this.yawBefore = null;
            if (!before) return;
            const after = ctx.capture(() => this.snapshot());
            if (JSON.stringify(before) !== JSON.stringify(after)) {
                const restore = (s: Snapshot) => this.restore(s);
                ctx.history.push({
                    label: ctx.say('history.box-rotated'),
                    owner: OWNER,
                    undo: () => ctx.reinstate(restore, before),
                    redo: () => ctx.reinstate(restore, after)
                });
            }
            this.refresh();
        });
        yawRow.append(el('span', undefined, ctx.say('volume.rotation')), yawInput, yawValue);
        body.appendChild(yawRow);
        this.boiteVals.yaw = yawValue;
        this.boiteVals.yawInput = yawInput;

        const highlightRow = el('label', 'shell-check');
        const highlightInput = el('input');
        highlightInput.type = 'checkbox';
        highlightInput.checked = this.highlightEnabled;
        highlightInput.addEventListener('change', () => {
            this.highlightEnabled = highlightInput.checked;
            this.updateHighlight();
        });
        highlightRow.append(highlightInput, el('span', undefined, ctx.say('volume.highlight')));
        body.appendChild(highlightRow);

        addNote(body, ctx.say('volume.box-note'));
        addUnitField(body);
        this.updateBoiteValues();

        ctx.shell.setActions(OWNER, [
            { label: ctx.say('measure.copy'), onClick: () => this.copyCurrent(), disabled: !res },
            { label: ctx.say('volume.new-box'), onClick: () => this.startNewBox() },
            { label: ctx.say('shell.clear'), onClick: () => this.clearFromButton() }
        ]);
    }

    // Les chiffres qui suivent la boîte pendant un glisser.
    private updateBoiteValues() {
        if (!this.active || this.forme !== 'boite' || this.boiteState !== 'placed') return;
        const ctx = this.ctx;
        const { x: hx, y: hy, z: hz } = this.halfExtents;
        const v = this.boiteVals;
        if (this.computing) ctx.shell.setSummary(OWNER, ctx.say('volume.computing'));
        if (v.dims) v.dims.textContent = `${len(2 * hx)} × ${len(2 * hz)} × ${len(2 * hy)}`;
        const deg = this.yawDegrees();
        if (v.yaw) v.yaw.textContent = `${num(deg, 0)}°`;
        if (v.yawInput && document.activeElement !== v.yawInput) v.yawInput.value = String(deg);
    }

    private drawBox(ctx: CanvasRenderingContext2D) {
        const camera = this.global.camera;
        const corners = this.corners();
        const screen = corners.map(p => worldToScreen(camera, p));

        // Fond de la boîte (le sol du calcul) légèrement teinté.
        const base = [0, 1, 5, 4].map(i => screen[i]);
        if (base.every(p => !p.behind)) {
            ctx.beginPath();
            ctx.moveTo(base[0].x, base[0].y);
            for (let i = 1; i < base.length; i++) ctx.lineTo(base[i].x, base[i].y);
            ctx.closePath();
            ctx.fillStyle = accentRgba(0.15);
            ctx.fill();
        }

        // Arêtes : paires de coins qui ne diffèrent que d'un bit.
        ctx.strokeStyle = ACCENT_COLOR;
        ctx.lineWidth = 2;
        for (let a = 0; a < 8; a++) {
            for (const bit of [1, 2, 4]) {
                const b = a | bit;
                if (b === a || screen[a].behind || screen[b].behind) continue;
                ctx.beginPath();
                ctx.moveTo(screen[a].x, screen[a].y);
                ctx.lineTo(screen[b].x, screen[b].y);
                ctx.stroke();
            }
        }

        // Cotes : longueur (X), largeur (Z) sur le fond, hauteur (Y).
        for (const [a, b] of [[0, 1], [0, 4], [0, 2]]) {
            if (!screen[a].behind && !screen[b].behind) drawEdgeLabel(ctx, corners[a], corners[b], screen[a], screen[b]);
        }

        // Poignées : faces en carré, centre en rond ; plus grandes au doigt.
        const selected = this.pointerHandler.selectedIndex;
        const big = this.ctx.isTouch() ? 3 : 0;
        for (let i = 0; i < this.handles.length; i++) {
            const sp = worldToScreen(camera, this.handles[i]);
            if (sp.behind) continue;
            const isSelected = i === selected;
            const r = (isSelected ? 8 : 6) + big;
            ctx.beginPath();
            if (i === CENTER_HANDLE) ctx.arc(sp.x, sp.y, r, 0, Math.PI * 2);
            else ctx.rect(sp.x - r, sp.y - r, r * 2, r * 2);
            ctx.fillStyle = isSelected ? '#FFFFFF' : ACCENT_COLOR;
            ctx.fill();
            ctx.strokeStyle = isSelected ? ACCENT_COLOR : '#FFFFFF';
            ctx.lineWidth = 2;
            ctx.stroke();
        }
        if (selected >= 0 && selected < this.handles.length) this.pointerHandler.renderGizmo(ctx, camera, this.handles[selected]);

        // Volume au-dessus de la boîte.
        const top = worldToScreen(camera, new Vec3().copy(this.axes[1]).mulScalar(this.halfExtents.y).add(this.center));
        if (!top.behind) {
            const text = this.computing ? '…' : this.boiteResultat ? vol(this.boiteResultat.volume) : '?';
            ctx.font = 'bold 14px Arial';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            const metrics = ctx.measureText(text);
            const pw = 8, ph = 4;
            const y = top.y - 24;
            ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
            ctx.beginPath();
            ctx.roundRect(top.x - metrics.width / 2 - pw, y - 8 - ph, metrics.width + pw * 2, 16 + ph * 2, 4);
            ctx.fill();
            ctx.fillStyle = '#FFFFFF';
            ctx.fillText(text, top.x, y);
        }
    }

    // ── Calcul ──

    private key() {
        const p = (v: Vec3) => `${v.x.toFixed(4)},${v.y.toFixed(4)},${v.z.toFixed(4)}`;
        return `${this.currentPoints.map(p).join(';')}|${this.mode}|${this.refPoints.map(p).join(';')}|${this.altitude}`;
    }

    // Un sommet glissé relance le calcul, une fois le glisser fini.
    private watchPoints() {
        if (this.forme !== 'contour' || this.state !== 'closed' || this.pointerHandler.isDragging || this.computing) return;
        if (this.key() === this.computedKey) return;
        this.scheduleRecompute(RECOMPUTE_DELAY);
    }

    private scheduleRecompute(delay: number) {
        this.cancelRecompute();
        if (!this.pret()) return;
        this.computing = true;
        // Pendant le glisser d'une face, seuls les chiffres de la boîte
        // bougent : le panneau n'est pas reconstruit à chaque image.
        if (this.forme === 'boite') this.updateBoiteValues();
        else this.updatePanel();
        this.recomputeTimer = setTimeout(() => {
            this.recomputeTimer = null;
            if (this.forme === 'boite') {
                this.boiteResultat = this.computeBoite();
            } else {
                this.computedKey = this.key();
                this.calcul = this.compute();
            }
            this.computing = false;
            this.sync();
            this.refresh();
        }, delay);
    }

    private cancelRecompute() {
        if (this.recomputeTimer) {
            clearTimeout(this.recomputeTimer);
            this.recomputeTimer = null;
        }
        this.computing = false;
    }

    // Boîte du monde à lire : l'emprise du contour, sa couronne, et une
    // bonne hauteur de part et d'autre.
    private readBox(): BoundingBox {
        const up = this.up;
        const min = new Vec3(Infinity, Infinity, Infinity), max = new Vec3(-Infinity, -Infinity, -Infinity);
        for (const p of [...this.currentPoints, ...this.refPoints]) {
            for (const k of [-HAUTEUR_LUE, HAUTEUR_LUE]) {
                const q = new Vec3(p.x + up[0] * k, p.y + up[1] * k, p.z + up[2] * k);
                min.min(q);
                max.max(q);
            }
        }
        const box = new BoundingBox();
        box.setMinMax(min.subScalar(MARGE), max.addScalar(MARGE));
        return box;
    }

    // Les centres à lire : le détail le plus fin s'il est déjà chargé pour
    // l'emprise ; sinon le détail affiché, et on charge le plus fin.
    private centers(box: BoundingBox): SplatCenters | null {
        const finest = this.finest;
        this.finestRequest++;
        if (finest && finest.box.containsPoint(box.getMin()) && finest.box.containsPoint(box.getMax())) {
            this.fiabilite = finest.data.lod?.min === 0 ? { etat: 'fiable' } : { etat: 'partiel', raison: 'finer' };
            return finest.data;
        }
        const info = getSplatCenters(this.global);
        if (!info?.lod) {
            this.fiabilite = { etat: 'fiable' };
            return info;
        }
        const usage = displayedLodInBox(this.global, box) ?? info.lod;
        if (usage.max === 0) {
            this.fiabilite = { etat: 'fiable' };
            return info;
        }
        this.fiabilite = { etat: 'chargement' };
        const request = this.finestRequest;
        const cancelled = () => request !== this.finestRequest || !this.pret();
        loadFinestCenters(this.global, box, usage.min, cancelled)
        .catch((): FinestResult => ({ status: 'failed' }))
        .then((result) => {
            if (cancelled()) return;
            if (result.status === 'ok') {
                this.finest = { box, data: result.data };
                this.computedKey = '';
                this.scheduleRecompute(0);
            } else {
                this.fiabilite = { etat: 'partiel', raison: result.status === 'too-large' ? 'too-large' : result.status === 'unsupported' ? 'unsupported' : 'failed' };
                this.refresh();
            }
        });
        return info;
    }

    private compute(): Calcul | null {
        if (this.currentPoints.length < 3) return null;
        const box = this.readBox();
        const info = this.centers(box);
        if (!info) return null;
        const min = box.getMin(), max = box.getMax();
        const positions = centersToWorld(info.centers, info.worldMatrix, { min: [min.x, min.y, min.z], max: [max.x, max.y, max.z] });
        const up = this.up;
        const contour = this.currentPoints.map(toArr);

        let plan: { n: V3; d: number } | null = null;
        let sol: Calcul['sol'] = null;
        if (this.mode === 'sol') {
            const p = planSolAutour(positions, contour, up);
            if (p) {
                plan = { n: p.n, d: p.d };
                sol = { points: p.points, ecartType: p.ecartType };
            }
        } else if (this.mode === 'points') {
            if (this.refPoints.length === 3) {
                const [a, b, c] = this.refPoints.map(toArr);
                plan = planTroisPoints(a, b, c, up);
            }
        } else if (this.altitude !== null) {
            plan = planAltitude(this.altitude, up);
        }
        if (!plan) return { resultat: null, sol, plan: null };
        return { resultat: cubature(positions, contour, plan, up), sol, plan };
    }

    // La boîte, lue sur le même détail que le contour (le plus fin chargé).
    private computeBoite(): ResultatBoite | null {
        const box = new BoundingBox();
        const min = new Vec3(Infinity, Infinity, Infinity), max = new Vec3(-Infinity, -Infinity, -Infinity);
        for (const p of this.corners()) {
            min.min(p);
            max.max(p);
        }
        box.setMinMax(min.subScalar(MARGE_BOITE), max.addScalar(MARGE_BOITE));
        const info = this.centers(box);
        if (!info) return null;
        const lo = box.getMin(), hi = box.getMax();
        const positions = centersToWorld(info.centers, info.worldMatrix, { min: [lo.x, lo.y, lo.z], max: [hi.x, hi.y, hi.z] });
        const c = this.center, h = this.halfExtents;
        return cubatureBoite(positions, { centre: [c.x, c.y, c.z], demi: [h.x, h.y, h.z], cap: this.yaw });
    }

    // ── Consigne et panneau ──

    private refresh() {
        this.global.app.renderNextFrame = true;
        if ((this.releveId && !this.ctx.releves.isMine(this.releveId)) || (this.boiteReleveId && !this.ctx.releves.isMine(this.boiteReleveId))) this.sync();
        if (!this.active) return;
        this.updateHint();
        this.updatePanel();
    }

    private updateHint() {
        const ctx = this.ctx;
        if (this.forme === 'boite') {
            if (this.boiteState === 'idle') ctx.hint.set(OWNER, { step: 1, of: 2, text: ctx.say('volume.hint.place') });
            else ctx.hint.set(OWNER, { step: 2, of: 2, text: ctx.say('volume.hint.adjust'), keys: [{ key: 'Ctrl Z', label: ctx.say('keys.undo') }] });
            return;
        }
        const keys = [
            { key: ctx.say('keys.right-click'), label: ctx.say('keys.remove-point') },
            { key: ctx.say('keys.esc'), label: ctx.say('keys.abandon') }
        ];
        const n = this.currentPoints.length;
        if (this.state === 'idle') {
            ctx.hint.set(OWNER, { step: 1, of: 3, text: ctx.say('volume.hint.first') });
        } else if (this.state === 'placing' && n < 3) {
            ctx.hint.set(OWNER, { step: 1, of: 3, text: ctx.say('volume.hint.next'), keys });
        } else if (this.state === 'placing') {
            const close = document.createElement('button');
            close.className = 'tool-btn primary';
            close.textContent = ctx.say('volume.close');
            close.addEventListener('click', () => this.closeFromButton());
            ctx.hint.set(OWNER, { step: 1, of: 3, text: ctx.say('volume.hint.close'), keys: [{ key: ctx.say('keys.enter'), label: ctx.say('keys.close-zone') }, ...keys], extra: [close] });
        } else if (this.pickingRef()) {
            ctx.hint.set(OWNER, { step: 2, of: 3, text: ctx.say('volume.hint.ref-points', { n: this.refPoints.length + 1 }), keys: this.refPoints.length ? keys : [] });
        } else {
            ctx.hint.set(OWNER, { step: 3, of: 3, text: ctx.say('volume.hint.done'), keys: [{ key: 'Ctrl Z', label: ctx.say('keys.undo') }] });
        }
    }

    private updatePanel() {
        if (!this.active) return;
        const ctx = this.ctx;
        // Le curseur de rotation est tenu : le reconstruire le lâcherait.
        if (this.forme === 'boite' && this.yawBefore) {
            this.updateBoiteValues();
            return;
        }
        const body = ctx.shell.open(OWNER, ctx.say('volume.title'));
        if (this.forme === 'contour') ongletsZone(ctx, OWNER);
        else ctx.shell.setTabs(OWNER, []);
        const scrollTop = body.scrollTop;
        body.textContent = '';

        const formes = createSegmented<Forme>([
            { value: 'boite', label: ctx.say('volume.forme.boite'), title: ctx.say('volume.forme.boite-title') },
            { value: 'contour', label: ctx.say('volume.forme.contour'), title: ctx.say('volume.forme.contour-title') }
        ], this.forme, f => this.setForme(f));
        formes.classList.add('volume-forme');
        body.appendChild(formes);

        if (this.forme === 'boite') {
            this.fillBoitePanel(body);
            this.addKept(body);
            body.scrollTop = scrollTop;
            return;
        }

        const res = this.calcul?.resultat ?? null;
        if (this.state !== 'closed') {
            ctx.shell.setSummary(OWNER, '');
            addNote(body, ctx.say(this.state === 'idle' ? 'volume.empty' : 'volume.waiting', { n: this.currentPoints.length }));
        } else {
            ctx.shell.setSummary(OWNER, this.computing && !res ? ctx.say('volume.computing') : res ? vol(res.dessus) : '');
            const detail = el('div', 'shell-detail');
            body.appendChild(detail);
            if (res) {
                addRow(detail, ctx.say('volume.above'), vol(res.dessus), ctx.say('volume.above-title'));
                addRow(detail, ctx.say('volume.below'), vol(res.dessous), ctx.say('volume.below-title'));
                addRow(detail, ctx.say('volume.max-height'), len(res.hauteurMax));
                if (res.profondeurMax >= 0.02) addRow(detail, ctx.say('volume.max-depth'), len(res.profondeurMax));
                addRow(detail, ctx.say('volume.footprint'), fmtArea(res.surface));
                this.addReliability(detail);
                if (res.restes > 0.05) addNote(detail, ctx.say('volume.holes', { v: num(res.restes * 100, 0) }), true);
            } else if (!this.computing) {
                addNote(detail, ctx.say(this.missingPlanReason()), true);
            }

            addSectionTitle(body, ctx.say('volume.reference'));
            const modes: { value: ModeReference; label: string }[] = [
                { value: 'sol', label: ctx.say('volume.ref.sol') },
                { value: 'points', label: ctx.say('volume.ref.points') },
                { value: 'altitude', label: ctx.say('volume.ref.altitude') }
            ];
            const seg = createSegmented(modes, this.mode, m => this.setMode(m));
            seg.classList.add('volume-reference');
            body.appendChild(seg);
            this.addReferenceDetail(body);
        }

        addUnitField(body);
        this.addKept(body);

        ctx.shell.setActions(OWNER, [
            { label: ctx.say('measure.copy'), onClick: () => this.copyCurrent(), disabled: !res },
            { label: ctx.say('shell.clear'), onClick: () => this.clearFromButton(), disabled: this.state === 'idle' }
        ]);
        body.scrollTop = scrollTop;
    }

    // Les cubatures gardées, boîtes et contours ensemble ; chacune se rouvre
    // dans sa forme.
    private addKept(body: HTMLElement) {
        const ctx = this.ctx;
        const kept = ctx.releves.mine().filter((r): r is ReleveZone => r.type === 'zone' && r.lecture === 'cubature');
        if (!kept.length) return;
        const courant = this.forme === 'boite' ? this.boiteReleveId : this.releveId;
        addSectionTitle(body, ctx.say('volume.kept', { n: kept.length }));
        addList(body, [...kept].reverse().map(r => ({
            name: r.nom ? `${r.ref} · ${r.nom}` : r.ref,
            value: valeurTexte(r),
            selected: r.id === courant,
            onSelect: r.id === courant ? undefined : () => {
                allerAuReleve(this.global, r);
                ctx.releves.select(r.id);
                this.openReleve(r);
            },
            onDelete: () => this.deleteKept(r.id)
        })));
    }

    private missingPlanReason() {
        if (this.mode === 'sol') return 'volume.ref.sol-missing';
        if (this.mode === 'points') return 'volume.ref.points-missing';
        return 'volume.unavailable-note';
    }

    private addReliability(parent: HTMLElement) {
        const ctx = this.ctx;
        const f = this.fiabilite;
        const note = f.etat === 'fiable' ? ctx.say('volume.reliable') :
            f.etat === 'chargement' ? ctx.say('volume.loading') :
                ctx.say('volume.partial', { raison: ctx.say(`volume.partial.${f.raison}`) });
        const n = addNote(parent, note, f.etat === 'partiel');
        n.dataset.fiabilite = f.etat;
    }

    private addReferenceDetail(body: HTMLElement) {
        const ctx = this.ctx;
        if (this.mode === 'sol') {
            const sol = this.calcul?.sol;
            if (sol) addNote(body, ctx.say('volume.ref.sol-note', { n: num(sol.points, 0), e: ctl(sol.ecartType) }));
            else addNote(body, ctx.say('volume.ref.sol-help'));
        } else if (this.mode === 'points') {
            addNote(body, ctx.say(this.refPoints.length < 3 ? 'volume.ref.points-help' : 'volume.ref.points-done', { n: this.refPoints.length }));
            if (this.refPoints.length) {
                const again = el('button', 'tool-btn', ctx.say('volume.ref.points-again'));
                again.addEventListener('click', () => {
                    this.pointerHandler.track(ctx.say('history.reference-changed'), () => {
                        this.refPoints = [];
                        this.scheduleRecompute(0);
                        this.refresh();
                    });
                });
                body.appendChild(again);
            }
        } else {
            const row = el('label', 'shell-field');
            const axis = this.global.coords?.axisNames?.[2] ?? 'Z';
            row.appendChild(el('span', undefined, ctx.say('volume.ref.altitude-label', { axe: axis })));
            const input = el('input', 'tool-input');
            input.type = 'number';
            input.step = '0.01';
            input.dataset.field = 'altitude';
            input.value = this.altitude === null ? '' : this.altitudeAffichee(this.altitude).toFixed(3);
            input.addEventListener('change', () => {
                const a = parseFloat(input.value.replace(',', '.'));
                if (!Number.isFinite(a)) return;
                this.pointerHandler.track(ctx.say('history.reference-changed'), () => {
                    this.altitude = this.altitudeMonde(a);
                    this.scheduleRecompute(0);
                    this.refresh();
                });
            });
            row.appendChild(input);
            body.appendChild(row);
            if (this.altitude !== null) {
                const c = centroide(this.currentPoints.map(toArr));
                const shown = this.global.coords?.toDisplay ? this.global.coords.toDisplay(versVec3(c)) : c;
                addNote(body, ctx.say('volume.ref.altitude-note', { z: formatCoordsInline([shown[2], 0, 0], undefined, [axis]) }));
            }
        }
    }

    // ── Rendu ──

    private render() {
        if (!this.drawCanvas) return;
        const ctx2d = preparerCanevas(this.drawCanvas);
        if (this.forme === 'boite') {
            setEditingReleve(OWNER, this.boiteReleveId);
            if (this.boiteState === 'placed') this.drawBox(ctx2d);
            return;
        }
        setEditingReleve(OWNER, this.releveId);
        if (!this.currentPoints.length) return;

        const closed = this.state === 'closed';
        if (closed && this.calcul?.plan) this.drawPlane(ctx2d);

        const res = this.calcul?.resultat;
        dessinerZone(ctx2d, this.global.camera, {
            points: this.currentPoints,
            ferme: closed,
            enCours: this.state === 'placing',
            souris: { x: this.pointerHandler.mouseX, y: this.pointerHandler.mouseY },
            selection: this.pointerHandler.selectedIndex,
            handler: this.pointerHandler,
            etiquette: closed && res ? vol(res.dessus) : undefined
        });

        // Points du plan « 3 points ».
        for (const p of this.refPoints) {
            const s = worldToScreen(this.global.camera, p);
            if (s.behind) continue;
            ctx2d.beginPath();
            ctx2d.arc(s.x, s.y, 6, 0, Math.PI * 2);
            ctx2d.fillStyle = '#14B8A6';
            ctx2d.fill();
            ctx2d.strokeStyle = '#FFFFFF';
            ctx2d.lineWidth = 2;
            ctx2d.stroke();
        }
    }

    // Le plan de référence en quadrillage teal sous le contour.
    private drawPlane(ctx2d: CanvasRenderingContext2D) {
        const plan = this.calcul.plan;
        const up = this.up;
        const contour = this.currentPoints.map(toArr);
        const r = repere(plan, centroide(contour), up);
        const xy = contour.map((p) => {
            const d: V3 = [p[0] - r.o[0], p[1] - r.o[1], p[2] - r.o[2]];
            return [dot(d, r.u), dot(d, r.v)];
        });
        const x0 = Math.min(...xy.map(p => p[0])), x1 = Math.max(...xy.map(p => p[0]));
        const y0 = Math.min(...xy.map(p => p[1])), y1 = Math.max(...xy.map(p => p[1]));
        const span = Math.max(x1 - x0, y1 - y0);
        const pas = span / 10 > 0.5 ? 1 : span / 10 > 0.2 ? 0.5 : span / 10 > 0.05 ? 0.1 : 0.02;
        const at = (x: number, y: number) => new Vec3(r.o[0] + r.u[0] * x + r.v[0] * y, r.o[1] + r.u[1] * x + r.v[1] * y, r.o[2] + r.u[2] * x + r.v[2] * y);
        const camera = this.global.camera;
        ctx2d.strokeStyle = 'rgba(20, 184, 166, 0.55)';
        ctx2d.lineWidth = 1;
        const seg = (a: Vec3, b: Vec3) => {
            const sa = worldToScreen(camera, a), sb = worldToScreen(camera, b);
            if (sa.behind || sb.behind) return;
            ctx2d.beginPath();
            ctx2d.moveTo(sa.x, sa.y);
            ctx2d.lineTo(sb.x, sb.y);
            ctx2d.stroke();
        };
        const m = pas;
        for (let x = Math.floor((x0 - m) / pas) * pas; x <= x1 + m; x += pas) seg(at(x, y0 - m), at(x, y1 + m));
        for (let y = Math.floor((y0 - m) / pas) * pas; y <= y1 + m; y += pas) seg(at(x0 - m, y), at(x1 + m, y));
    }
}

export { VolumeTool };
