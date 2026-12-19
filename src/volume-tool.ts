import { BoundingBox, Vec3 } from 'playcanvas';

import { formatCoordsInline } from './coordinates';
import { createSegmented } from './tool-panel';
import { ToolPointerHandler } from './tool-pointer-handler';
import { displayedLodInBox, getSplatCenters, loadFinestCenters, verticalAxis, worldToScreen } from './tool-utils';
import type { FinestResult, SplatCenters } from './tool-utils';
import { getToolContext } from './tools/context';
import type { ToolContext } from './tools/context';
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
import { oublierZone, publierZone, zoneAReprendre } from './tools/zone-partagee';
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
// Remplace la boîte à poignées (TKT-170). Une cubature gardée en boîte se
// rouvre en contour : son emprise, à l'altitude du fond de la boîte.
// Voir docs/outils-v2.md, §5.2.

type VolumeState = 'idle' | 'placing' | 'closed';

type V3 = [number, number, number];

type Snapshot = {
    state: VolumeState;
    points: V3[];
    mode: ModeReference;
    refPoints: V3[];
    altitude: number | null;
    id: string | null;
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

class VolumeTool {
    private global: Global;

    private pointerHandler: ToolPointerHandler;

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

    constructor(global: Global) {
        enregistrerOuverture(OWNER, r => r.type === 'zone' && this.openReleve(r));
        this.global = global;
        this.pointerHandler = new ToolPointerHandler(global, {
            owner: OWNER,
            onCanvasClick: (pos, clientX, clientY) => this.handleClick(pos, clientX, clientY),
            getDraggablePoints: () => (this.state === 'closed' && !this.pickingRef() ? this.currentPoints : []),
            getSnapPoints: () => [...this.currentPoints, ...this.refPoints],
            getAnchor: () => (this.state === 'placing' && this.currentPoints.length ? this.currentPoints[this.currentPoints.length - 1] : null),
            dragOnSurface: () => true,
            isTracing: () => this.state === 'placing' || (this.pickingRef() && this.refPoints.length > 0),
            removeLastPoint: () => this.removeLastPoint(),
            abandonTracing: () => this.abandonTracing(),
            closeTracing: () => this.closeZone(),
            closeLabel: () => this.ctx.say('history.zone-closed'),
            snapshot: () => this.snapshot(),
            restore: s => this.restore(s as Snapshot),
            clickLabel: () => this.ctx.say(this.pickingRef() ? 'history.ref-point' : this.clickWillClose() ? 'history.zone-closed' : 'history.point-added')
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
        return this.state === 'closed' && this.mode === 'points' && this.refPoints.length < 3;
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

        this.adoptSharedZone();

        this.updateHandler = () => {
            this.watchPoints();
            this.render();
        };
        app.on('update', this.updateHandler);

        // La zone de la fois précédente revient, recalculée (le détail
        // chargé a pu changer).
        this.computedKey = '';
        if (this.state === 'closed') this.scheduleRecompute(0);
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
        this.sync();
        setEditingReleve(OWNER, null);

        if (this.overlay) {
            this.overlay.remove();
            this.overlay = null;
        }

        this.drawCanvas = null;
        // La zone reste : elle revient à la réouverture.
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

    // Rouvre une cubature du carnet. Une cubature d'avant le lot D (boîte)
    // revient en contour, au fond de sa boîte.
    openReleve(r: ReleveZone) {
        this.sync();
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
        } else if (r.boite) {
            this.mode = 'altitude';
            this.altitude = r.boite.centre[1] - r.boite.demiTailles[1];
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
        const done = this.pointerHandler.track(ctx.say('history.zone-cleared'), () => this.abandon());
        if (done) ctx.toast.show(ctx.say('volume.cleared'), { label: ctx.say('history.undo'), onClick: () => ctx.undo() });
    }

    private deleteKept(id: string) {
        const ctx = this.ctx;
        const done = this.pointerHandler.track(ctx.say('history.zone-cleared'), () => {
            if (id === this.releveId) {
                this.abandon();
            } else {
                ctx.releves.remove(id);
                this.refresh();
            }
        });
        if (done) ctx.toast.show(ctx.say('volume.cleared'), { label: ctx.say('history.undo'), onClick: () => ctx.undo() });
    }

    private copyCurrent() {
        const r = this.calcul?.resultat;
        if (!r) return;
        const text = vol(r.dessus);
        navigator.clipboard?.writeText(text).then(
            () => this.ctx.hint.flash(this.ctx.say('measure.copied', { value: text }), 2500),
            () => this.ctx.hint.flash(this.ctx.say('measure.copy-failed'), 2500)
        );
    }

    // ── Historique ──

    private snapshot(): Snapshot {
        this.sync();
        return {
            state: this.state,
            points: this.currentPoints.map(toArr),
            mode: this.mode,
            refPoints: this.refPoints.map(toArr),
            altitude: this.altitude,
            id: this.releveId
        };
    }

    private restore(s: Snapshot) {
        this.state = s.state;
        this.currentPoints = s.points.map(versVec3);
        this.mode = s.mode;
        this.refPoints = s.refPoints.map(versVec3);
        this.altitude = s.altitude;
        this.releveId = s.id;
        this.pointerHandler.reset();
        this.calcul = null;
        this.computedKey = '';
        if (this.state === 'closed') {
            this.publish();
            this.scheduleRecompute(0);
        } else {
            this.cancelRecompute();
        }
        this.refresh();
    }

    // ── Calcul ──

    private key() {
        const p = (v: Vec3) => `${v.x.toFixed(4)},${v.y.toFixed(4)},${v.z.toFixed(4)}`;
        return `${this.currentPoints.map(p).join(';')}|${this.mode}|${this.refPoints.map(p).join(';')}|${this.altitude}`;
    }

    // Un sommet glissé relance le calcul, une fois le glisser fini.
    private watchPoints() {
        if (this.state !== 'closed' || this.pointerHandler.isDragging || this.computing) return;
        if (this.key() === this.computedKey) return;
        this.scheduleRecompute(RECOMPUTE_DELAY);
    }

    private scheduleRecompute(delay: number) {
        this.cancelRecompute();
        if (this.state !== 'closed') return;
        this.computing = true;
        this.updatePanel();
        this.recomputeTimer = setTimeout(() => {
            this.recomputeTimer = null;
            this.computedKey = this.key();
            this.calcul = this.compute();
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
        const cancelled = () => request !== this.finestRequest || this.state !== 'closed';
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

    // ── Consigne et panneau ──

    private refresh() {
        this.global.app.renderNextFrame = true;
        if (this.releveId && !this.ctx.releves.isMine(this.releveId)) this.sync();
        if (!this.active) return;
        this.updateHint();
        this.updatePanel();
    }

    private updateHint() {
        const ctx = this.ctx;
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
        const body = ctx.shell.open(OWNER, ctx.say('volume.title'));
        ongletsZone(ctx, OWNER);
        const scrollTop = body.scrollTop;
        body.textContent = '';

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

        const kept = ctx.releves.mine().filter((r): r is ReleveZone => r.type === 'zone' && r.lecture === 'cubature');
        if (kept.length) {
            addSectionTitle(body, ctx.say('volume.kept', { n: kept.length }));
            addList(body, [...kept].reverse().map(r => ({
                name: r.nom ? `${r.ref} · ${r.nom}` : r.ref,
                value: valeurTexte(r),
                selected: r.id === this.releveId,
                onSelect: r.id === this.releveId ? undefined : () => {
                    allerAuReleve(this.global, r);
                    ctx.releves.select(r.id);
                    this.openReleve(r);
                },
                onDelete: () => this.deleteKept(r.id)
            })));
        }

        ctx.shell.setActions(OWNER, [
            { label: ctx.say('measure.copy'), onClick: () => this.copyCurrent(), disabled: !res },
            { label: ctx.say('shell.clear'), onClick: () => this.clearFromButton(), disabled: this.state === 'idle' }
        ]);
        body.scrollTop = scrollTop;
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
