import { Vec3 } from 'playcanvas';

import { SplatBoxHighlight } from './splat-highlight';
import { ToolPointerHandler } from './tool-pointer-handler';
import { worldToScreen, drawEdgeLabel, getSplatCenters, ACCENT_COLOR, accentRgba } from './tool-utils';
import { getToolContext } from './tools/context';
import type { Capture, ToolContext } from './tools/context';
import { setEditingReleve } from './tools/overlay';
import type { ReleveZone } from './tools/releves-model';
import { enregistrerOuverture } from './tools/releves-router';
import { allerAuReleve, valeurTexte, vueCourante } from './tools/releves-ui';
import { addDetails, addList, addNote, addRow, addSectionTitle, addUnitField, el } from './tools/shell-dom';
import { count, len, num, onLengthUnitChange, vol } from './tools/unit-setting';
import type { Global } from './types';

// ARTLIGHT: cubature (TKT-170). On pose une boîte dans la scène, on la déplace
// et on la redimensionne ; le volume mesuré est celui sous l'enveloppe visible
// des splats contenus dans la boîte, considéré comme plein. Les splats ne
// décrivent qu'une surface : on quadrille l'emprise au sol de la boîte, on
// prend pour chaque cellule la hauteur du dessus de la matière au-dessus du
// fond de la boîte, et on somme hauteur × aire de cellule.

type VolumeState = 'idle' | 'placed';

type V3 = [number, number, number];

type Snapshot = {
    state: VolumeState;
    center: V3;
    halfExtents: V3;
    yaw: number;
    id: string | null;
};

const OWNER = 'volumeMeasureMode';

// Poignées : une par face (±X, ±Y, ±Z locaux), puis le centre en dernier pour
// que les faces restent attrapables quand la boîte est petite à l'écran.
const FACE_HANDLES: { axis: 0 | 1 | 2; sign: 1 | -1 }[] = [
    { axis: 0, sign: 1 }, { axis: 0, sign: -1 },
    { axis: 1, sign: 1 }, { axis: 1, sign: -1 },
    { axis: 2, sign: 1 }, { axis: 2, sign: -1 }
];
const CENTER_HANDLE = FACE_HANDLES.length;

const DEFAULT_SIZE = 1;             // m — arête de la boîte posée au clic
const MIN_HALF_EXTENT = 0.005;      // m — une boîte ne descend pas sous 1 cm
const MIN_SPLATS_PER_CELL = 2;      // en dessous, la cellule est un flotteur isolé
const TOP_PERCENTILE = 0.9;         // dessus de matière, robuste aux flotteurs
const TARGET_SPLATS_PER_CELL = 8;
const MIN_GRID_RES = 8;
const MAX_GRID_RES = 150;
const HOLE_FILL_PASSES = 3;
const HOLE_FILL_MIN_NEIGHBORS = 4;  // sur 8 — ne bouche que les trous entourés
const RECOMPUTE_DELAY = 150;        // ms — regroupe les recalculs pendant un glisser
// Sous ce nombre de splats dans la boîte, la mesure est trop grossière. En LOD,
// c'est le signe qu'un niveau de détail faible est chargé à cet endroit.
const LOW_DENSITY_SPLATS = 1000;

type VolumeResult = {
    volume: number;         // m³
    coverage: number;       // part des cellules de l'emprise portant de la matière
    splatCount: number;
    maxHeight: number;      // m — plus haut point de l'enveloppe au-dessus du fond
};

class VolumeTool {
    private global: Global;

    private pointerHandler: ToolPointerHandler;

    private state: VolumeState = 'idle';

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

    private result: VolumeResult | null = null;

    private computing = false;

    private recomputeTimer: ReturnType<typeof setTimeout> | null = null;

    private overlay: HTMLDivElement | null = null;

    private drawCanvas: HTMLCanvasElement | null = null;

    private panel: HTMLElement | null = null;

    private panelValues: Record<string, HTMLElement> = {};

    private yawInput: HTMLInputElement | null = null;

    private yawBefore: Capture<Snapshot> | null = null;

    // Relevé du carnet que la boîte posée représente (lot C).
    private releveId: string | null = null;

    private lowDensityHint: HTMLElement | null = null;

    private moreOpen = false;

    private active = false;

    private offUnit: (() => void) | null = null;

    // Splats de la boîte teintés en vert, pour voir ce qui est évalué.
    private highlight: SplatBoxHighlight;

    private highlightEnabled = true;

    private updateHandler: ((dt: number) => void) | null = null;

    constructor(global: Global) {
        enregistrerOuverture(OWNER, r => r.type === 'zone' && this.openReleve(r));
        this.global = global;
        this.highlight = new SplatBoxHighlight(global);
        for (let i = 0; i <= CENTER_HANDLE; i++) {
            this.handles.push(new Vec3());
            this.lastHandles.push(new Vec3());
        }
        this.pointerHandler = new ToolPointerHandler(global, {
            owner: OWNER,
            onCanvasClick: pos => this.handleClick(pos),
            getDraggablePoints: () => (this.state === 'placed' ? this.handles : []),
            // Une boîte se pose d'un clic : il n'y a pas de tracé en cours.
            isTracing: () => false,
            removeLastPoint: () => {},
            abandonTracing: () => {},
            snapshot: () => this.snapshot(),
            restore: s => this.restore(s as Snapshot),
            clickLabel: () => this.ctx.say('history.box-placed')
        });
    }

    private get ctx(): ToolContext {
        return getToolContext();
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

        this.updateHandler = () => {
            this.syncFromHandles();
            this.render();
        };
        app.on('update', this.updateHandler);

        // La boîte de la fois précédente revient, recalculée (le détail chargé
        // a pu changer).
        if (this.state === 'placed') {
            this.writeHandles();
            this.scheduleRecompute(0);
        }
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
        this.removePanel();
        this.ctx.hint.clear(OWNER);
        this.highlight.clear();
        this.sync();
        setEditingReleve(OWNER, null);

        if (this.overlay) {
            this.overlay.remove();
            this.overlay = null;
        }

        this.drawCanvas = null;
        // La boîte reste : elle revient à la réouverture.
    }

    destroy() {
        this.deactivate();
        this.pointerHandler.destroy();
    }

    private handleClick(pos: Vec3) {
        if (this.state === 'placed') {
            // Les poignées sont prises par le glisser du ToolPointerHandler ;
            // un clic dans le vide désélectionne.
            this.pointerHandler.selectedIndex = -1;
            return;
        }

        // La boîte se pose sur le point cliqué, face à la caméra.
        const forward = this.global.camera.forward;
        this.yaw = Math.hypot(forward.x, forward.z) > 1e-6 ? Math.atan2(-forward.x, -forward.z) : 0;
        this.halfExtents.set(DEFAULT_SIZE / 2, DEFAULT_SIZE / 2, DEFAULT_SIZE / 2);
        this.center.set(pos.x, pos.y + DEFAULT_SIZE / 2, pos.z);
        this.state = 'placed';
        this.releveId = null;

        this.updateAxes();
        this.writeHandles();
        this.refresh();
        this.scheduleRecompute(0);
    }

    private clearAll() {
        if (this.releveId) this.ctx.releves.remove(this.releveId);
        this.releveId = null;
        this.state = 'idle';
        this.result = null;
        this.cancelRecompute();
        this.highlight.clear();
        this.pointerHandler.reset();
        this.refresh();
    }

    private clearFromButton() {
        const ctx = this.ctx;
        const done = this.pointerHandler.track(ctx.say('history.box-cleared'), () => this.clearAll());
        if (done) ctx.toast.show(ctx.say('volume.cleared'), { label: ctx.say('history.undo'), onClick: () => ctx.undo() });
    }

    // ── Historique ──

    private snapshot(): Snapshot {
        this.sync();
        const c = this.center, h = this.halfExtents;
        return { state: this.state, center: [c.x, c.y, c.z], halfExtents: [h.x, h.y, h.z], yaw: this.yaw, id: this.releveId };
    }

    private restore(s: Snapshot) {
        this.state = s.state;
        this.releveId = s.id;
        this.center.set(...s.center);
        this.halfExtents.set(...s.halfExtents);
        this.yaw = s.yaw;
        this.pointerHandler.reset();
        this.updateAxes();
        if (this.state === 'placed') {
            this.writeHandles();
            this.scheduleRecompute(0);
        } else {
            this.result = null;
            this.cancelRecompute();
            this.highlight.clear();
        }
        this.refresh();
    }

    // ── Carnet de relevés ──

    // La boîte posée est un relevé du carnet ; il suit chaque réglage. Le
    // volume n'est écrit qu'une fois calculé pour la boîte telle qu'elle est.
    private sync() {
        const store = this.ctx.releves;
        if (this.releveId && !store.isMine(this.releveId)) {
            this.releveId = null;
            return;
        }
        if (this.state !== 'placed') return;
        const c = this.center, h = this.halfExtents;
        const sol = this.corners().filter((_, i) => !(i & 2));
        // Ordre du contour : (-x,-z), (+x,-z), (+x,+z), (-x,+z).
        const contour = [sol[0], sol[1], sol[3], sol[2]].map(p => [p.x, p.y, p.z] as V3);
        const old = store.get(this.releveId);
        const r = store.upsert({
            id: this.releveId ?? undefined,
            type: 'zone',
            lecture: 'cubature',
            points: contour,
            ouvertures: [],
            boite: { centre: [c.x, c.y, c.z], demiTailles: [h.x, h.y, h.z], cap: this.yaw },
            resultats: !this.computing && this.result ? { volume: this.result.volume, couverture: this.result.coverage, hauteurMax: this.result.maxHeight } : {},
            vue: old?.vue ?? vueCourante(this.global, [c.x, c.y, c.z])
        });
        this.releveId = r.id;
    }

    // Rouvre une cubature du carnet pour la corriger.
    openReleve(r: ReleveZone) {
        this.sync();
        if (!r.boite) return;
        this.releveId = r.id;
        this.state = 'placed';
        this.center.set(...r.boite.centre);
        this.halfExtents.set(...r.boite.demiTailles);
        this.yaw = r.boite.cap;
        this.result = null;
        this.pointerHandler.reset();
        this.updateAxes();
        this.writeHandles();
        this.scheduleRecompute(0);
        this.refresh();
    }

    // Garde la boîte au carnet et en prépare une autre.
    private startNewBox() {
        this.pointerHandler.track(this.ctx.say('history.box-new'), () => {
            this.sync();
            this.releveId = null;
            this.state = 'idle';
            this.result = null;
            this.cancelRecompute();
            this.highlight.clear();
            this.pointerHandler.reset();
            this.refresh();
        });
    }

    private deleteKept(id: string) {
        const ctx = this.ctx;
        const done = this.pointerHandler.track(ctx.say('history.box-cleared'), () => {
            if (id === this.releveId) {
                this.clearAll();
            } else {
                ctx.releves.remove(id);
                this.refresh();
            }
        });
        if (done) ctx.toast.show(ctx.say('volume.cleared'), { label: ctx.say('history.undo'), onClick: () => ctx.undo() });
    }

    private addKept(body: HTMLElement) {
        const ctx = this.ctx;
        const kept = ctx.releves.mine().filter((r): r is ReleveZone => r.type === 'zone' && r.lecture === 'cubature');
        if (!kept.length) return;
        addSectionTitle(body, ctx.say('volume.kept', { n: kept.length }));
        addList(body, [...kept].reverse().map(r => ({
            name: r.nom ? `${r.ref} · ${r.nom}` : r.ref,
            value: valeurTexte(r),
            selected: r.id === this.releveId,
            onSelect: () => {
                allerAuReleve(this.global, r);
                ctx.releves.select(r.id);
                if (r.id !== this.releveId) this.openReleve(r);
            },
            onDelete: () => this.deleteKept(r.id)
        })));
    }

    // ── Consigne et panneau ──

    private refresh() {
        this.global.app.renderNextFrame = true;
        if (this.releveId && !this.ctx.releves.isMine(this.releveId)) {
            this.releveId = null;
            this.state = 'idle';
            this.result = null;
            this.cancelRecompute();
            this.highlight.clear();
            this.pointerHandler.reset();
        }
        if (!this.active) return;
        const ctx = this.ctx;
        if (this.state === 'idle') {
            ctx.hint.set(OWNER, { text: ctx.say('volume.hint.place') });
        } else {
            ctx.hint.set(OWNER, { text: ctx.say('volume.hint.adjust'), keys: [{ key: 'Ctrl Z', label: ctx.say('keys.undo') }] });
        }
        this.showPanel();
    }

    // ── Boîte et poignées ──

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

    // Appelée à chaque changement de la boîte : replace les poignées et fait
    // suivre la surbrillance.
    private writeHandles() {
        FACE_HANDLES.forEach(({ axis, sign }, i) => {
            this.handles[i].copy(this.axes[axis]).mulScalar(sign * this.halfExtent(axis)).add(this.center);
        });
        this.handles[CENTER_HANDLE].copy(this.center);
        for (let i = 0; i < this.handles.length; i++) {
            this.lastHandles[i].copy(this.handles[i]);
        }
        this.updateHighlight();
    }

    private updateHighlight() {
        if (this.state === 'placed' && this.highlightEnabled) {
            this.highlight.set(this.center, this.axes[0], this.axes[2], this.halfExtents);
        } else {
            this.highlight.clear();
        }
    }

    // ToolPointerHandler déplace librement la poignée attrapée ; on traduit ce
    // déplacement en translation (centre) ou en redimensionnement (face, la
    // face opposée restant fixe), puis on replace toutes les poignées.
    private syncFromHandles() {
        if (this.state !== 'placed') return;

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
            if (sign * (face - opposite) < 2 * MIN_HALF_EXTENT) {
                face = opposite + sign * 2 * MIN_HALF_EXTENT;
            }
            this.setHalfExtent(axis, Math.abs(face - opposite) / 2);
            this.center.add(new Vec3().copy(dir).mulScalar((face + opposite) / 2));
        }

        this.writeHandles();
        this.updatePanel();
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

    // ── Calcul du volume ──

    private scheduleRecompute(delay: number) {
        this.cancelRecompute();
        this.computing = true;
        this.updatePanel();
        this.recomputeTimer = setTimeout(() => {
            this.recomputeTimer = null;
            this.result = this.computeVolume();
            this.computing = false;
            this.sync();
            this.updatePanel();
            this.global.app.renderNextFrame = true;
        }, delay);
    }

    private cancelRecompute() {
        if (this.recomputeTimer) {
            clearTimeout(this.recomputeTimer);
            this.recomputeTimer = null;
        }
        this.computing = false;
    }

    private computeVolume(): VolumeResult | null {
        const info = getSplatCenters(this.global);
        if (!info) return null;

        const { centers, numSplats, worldMatrix: m } = info;
        const [ax, , az] = this.axes;
        const { x: hx, y: hy, z: hz } = this.halfExtents;
        const cx = this.center.x, cy = this.center.y, cz = this.center.z;
        const bottom = cy - hy;
        const height = 2 * hy;

        // Passe 1 : splats dans la boîte, en coordonnées locales (u, w) de
        // l'emprise et hauteur h au-dessus du fond.
        const us: number[] = [];
        const ws: number[] = [];
        const hs: number[] = [];
        for (let i = 0; i < numSplats; i++) {
            const idx = i * 3;
            const lx = centers[idx], ly = centers[idx + 1], lz = centers[idx + 2];
            const wx = m[0] * lx + m[4] * ly + m[8] * lz + m[12];
            const wy = m[1] * lx + m[5] * ly + m[9] * lz + m[13];
            const wz = m[2] * lx + m[6] * ly + m[10] * lz + m[14];

            const h = wy - bottom;
            if (h < 0 || h > height) continue;
            const dx = wx - cx, dz = wz - cz;
            const u = dx * ax.x + dz * ax.z;
            if (u < -hx || u > hx) continue;
            const w = dx * az.x + dz * az.z;
            if (w < -hz || w > hz) continue;

            us.push(u);
            ws.push(w);
            hs.push(h);
        }

        const splatCount = hs.length;
        if (splatCount === 0) {
            return { volume: 0, coverage: 0, splatCount: 0, maxHeight: 0 };
        }

        // Grille adaptée à la densité, proportionnée à l'emprise.
        const aspect = hx / hz;
        const cells = splatCount / TARGET_SPLATS_PER_CELL;
        const clampRes = (v: number) => Math.max(MIN_GRID_RES, Math.min(MAX_GRID_RES, Math.round(v)));
        const resZ = clampRes(Math.sqrt(cells / aspect));
        const resX = clampRes(resZ * aspect);
        const cellCount = resX * resZ;
        const cellArea = (2 * hx / resX) * (2 * hz / resZ);

        // Passe 2 : tri des hauteurs par cellule (tri par dénombrement).
        const cellOf = new Int32Array(splatCount);
        const counts = new Int32Array(cellCount + 1);
        for (let k = 0; k < splatCount; k++) {
            const gi = Math.min(Math.floor((us[k] + hx) / (2 * hx) * resX), resX - 1);
            const gj = Math.min(Math.floor((ws[k] + hz) / (2 * hz) * resZ), resZ - 1);
            const cell = gj * resX + gi;
            cellOf[k] = cell;
            counts[cell + 1]++;
        }
        for (let c = 0; c < cellCount; c++) counts[c + 1] += counts[c];
        const sorted = new Float32Array(splatCount);
        const cursor = counts.slice(0, cellCount);
        for (let k = 0; k < splatCount; k++) {
            sorted[cursor[cellOf[k]]++] = hs[k];
        }

        // Dessus de la matière par cellule (percentile haut) ; NaN = pas de donnée.
        let tops = new Float32Array(cellCount).fill(NaN);
        let filled = 0;
        for (let c = 0; c < cellCount; c++) {
            const start = counts[c], end = counts[c + 1];
            const n = end - start;
            if (n < MIN_SPLATS_PER_CELL) continue;
            const slice = sorted.subarray(start, end).sort();
            tops[c] = slice[Math.floor(TOP_PERCENTILE * (n - 1))];
            filled++;
        }
        const coverage = filled / cellCount;

        // Bouche les trous entourés de matière (splats manquants sur la surface),
        // sans étendre le tas vers les bords vides de la boîte.
        for (let pass = 0; pass < HOLE_FILL_PASSES; pass++) {
            const next = tops.slice();
            let changed = false;
            for (let j = 0; j < resZ; j++) {
                for (let i = 0; i < resX; i++) {
                    if (!Number.isNaN(tops[j * resX + i])) continue;
                    let sum = 0, n = 0;
                    for (let dj = -1; dj <= 1; dj++) {
                        for (let di = -1; di <= 1; di++) {
                            const ni = i + di, nj = j + dj;
                            if ((di === 0 && dj === 0) || ni < 0 || nj < 0 || ni >= resX || nj >= resZ) continue;
                            const v = tops[nj * resX + ni];
                            if (!Number.isNaN(v)) {
                                sum += v;
                                n++;
                            }
                        }
                    }
                    if (n >= HOLE_FILL_MIN_NEIGHBORS) {
                        next[j * resX + i] = sum / n;
                        changed = true;
                    }
                }
            }
            tops = next;
            if (!changed) break;
        }

        let volume = 0;
        let maxHeight = 0;
        for (let c = 0; c < cellCount; c++) {
            const t = tops[c];
            if (Number.isNaN(t)) continue;
            volume += t * cellArea;
            if (t > maxHeight) maxHeight = t;
        }

        return { volume, coverage, splatCount, maxHeight };
    }

    // ── Rendu ──

    private render() {
        if (!this.drawCanvas) return;
        setEditingReleve(OWNER, this.releveId);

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

        if (this.state === 'placed') {
            this.drawBox(ctx);
        }
    }

    private drawBox(ctx: CanvasRenderingContext2D) {
        const camera = this.global.camera;
        const corners = this.corners();
        const screen = corners.map(p => worldToScreen(camera, p));

        // Fond de la boîte (plan de référence du calcul) légèrement teinté.
        const base = [0, 1, 5, 4].map(i => screen[i]);
        if (base.every(s => !s.behind)) {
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
            if (!screen[a].behind && !screen[b].behind) {
                drawEdgeLabel(ctx, corners[a], corners[b], screen[a], screen[b]);
            }
        }

        // Poignées : faces en carré, centre en rond.
        const selected = this.pointerHandler.selectedIndex;
        for (let i = 0; i < this.handles.length; i++) {
            const sp = worldToScreen(camera, this.handles[i]);
            if (sp.behind) continue;
            const isSelected = i === selected;
            const r = isSelected ? 8 : 6;
            ctx.beginPath();
            if (i === CENTER_HANDLE) {
                ctx.arc(sp.x, sp.y, r, 0, Math.PI * 2);
            } else {
                ctx.rect(sp.x - r, sp.y - r, r * 2, r * 2);
            }
            ctx.fillStyle = isSelected ? '#FFFFFF' : ACCENT_COLOR;
            ctx.fill();
            ctx.strokeStyle = isSelected ? ACCENT_COLOR : '#FFFFFF';
            ctx.lineWidth = 2;
            ctx.stroke();
        }

        if (selected >= 0 && selected < this.handles.length) {
            this.pointerHandler.renderGizmo(ctx, camera, this.handles[selected]);
        }

        // Volume au-dessus du centre de la boîte.
        const top = worldToScreen(camera, new Vec3().copy(this.axes[1]).mulScalar(this.halfExtents.y).add(this.center));
        if (!top.behind) {
            const text = this.computing ? '…' : this.result ? vol(this.result.volume) : '?';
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

    // ── Panneau ──

    private showPanel() {
        const ctx = this.ctx;
        const body = ctx.shell.open(OWNER, ctx.say('volume.title'));
        body.textContent = '';
        this.panel = body;
        this.panelValues = {};
        this.yawInput = null;
        this.lowDensityHint = null;

        if (this.state === 'idle') {
            ctx.shell.setSummary(OWNER, '');
            addNote(body, ctx.say('volume.empty'));
            this.addKept(body);
            ctx.shell.setActions(OWNER, []);
            return;
        }

        const v = this.panelValues;
        v.dimensions = addRow(body, ctx.say('volume.box'), '');
        v.maxHeight = addRow(body, ctx.say('volume.max-height'), '');
        v.coverage = addRow(body, ctx.say('volume.coverage'), '', ctx.say('volume.coverage-title'));

        // En LOD, le détail chargé dépend de la position de la caméra : après
        // s'être rapproché, on relance le calcul sans toucher à la boîte.
        this.lowDensityHint = addNote(body, ctx.say('volume.low-density'), true);
        this.lowDensityHint.classList.add('hidden');

        // Orientation de la boîte autour de la verticale ; un geste du curseur
        // est un pas d'historique.
        const yawRow = el('label', 'shell-field');
        const yawLabel = el('span', undefined, ctx.say('volume.rotation'));
        this.yawInput = el('input');
        this.yawInput.type = 'range';
        this.yawInput.min = '-180';
        this.yawInput.max = '180';
        this.yawInput.step = '1';
        const yawValue = el('span', 'shell-field-value');
        v.yaw = yawValue;
        this.yawInput.addEventListener('pointerdown', () => {
            this.yawBefore ??= ctx.capture(() => this.snapshot());
        });
        this.yawInput.addEventListener('keydown', () => {
            this.yawBefore ??= ctx.capture(() => this.snapshot());
        });
        this.yawInput.addEventListener('input', () => {
            this.yawBefore ??= ctx.capture(() => this.snapshot());
            this.yaw = Number(this.yawInput.value) * Math.PI / 180;
            this.updateAxes();
            this.writeHandles();
            this.updatePanel();
            this.scheduleRecompute(RECOMPUTE_DELAY);
            this.global.app.renderNextFrame = true;
        });
        this.yawInput.addEventListener('change', () => {
            const before = this.yawBefore;
            this.yawBefore = null;
            if (!before) return;
            const after = ctx.capture(() => this.snapshot());
            if (JSON.stringify(before) === JSON.stringify(after)) return;
            const restore = (s: Snapshot) => this.restore(s);
            ctx.history.push({
                label: ctx.say('history.box-rotated'),
                owner: OWNER,
                undo: () => ctx.reinstate(restore, before),
                redo: () => ctx.reinstate(restore, after)
            });
        });
        yawRow.append(yawLabel, this.yawInput, yawValue);
        body.appendChild(yawRow);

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

        const more = addDetails(body, ctx.say('volume.more'), this.moreOpen, (open) => {
            this.moreOpen = open;
        });
        v.boxVolume = addRow(more, ctx.say('volume.box-volume'), '');
        v.splats = addRow(more, ctx.say('volume.splats'), '');
        addUnitField(more);

        addNote(body, ctx.say('volume.note'));
        this.addKept(body);

        ctx.shell.setActions(OWNER, [
            { label: ctx.say('volume.new-box'), onClick: () => this.startNewBox() },
            { label: ctx.say('volume.recompute'), onClick: () => this.scheduleRecompute(0) },
            { label: ctx.say('shell.clear'), onClick: () => this.clearFromButton() }
        ]);
        this.updatePanel();
    }

    private updatePanel() {
        if (!this.panel || this.state !== 'placed') return;
        const ctx = this.ctx;

        const { x: hx, y: hy, z: hz } = this.halfExtents;
        const v = this.panelValues;
        const r = this.result;
        const pending = this.computing || !r;

        ctx.shell.setSummary(OWNER, this.computing ? ctx.say('volume.computing') : r ? vol(r.volume) : ctx.say('volume.unavailable'));
        v.dimensions.textContent = `${len(2 * hx)} × ${len(2 * hz)} × ${len(2 * hy)}`;
        v.boxVolume.textContent = vol(8 * hx * hy * hz);
        v.maxHeight.textContent = pending ? '–' : len(r.maxHeight);
        v.coverage.textContent = pending ? '–' : `${num(r.coverage * 100, 0)} %`;
        v.splats.textContent = pending ? '–' : count(r.splatCount);
        this.lowDensityHint?.classList.toggle('hidden', pending || r.splatCount >= LOW_DENSITY_SPLATS);

        let deg = Math.round(this.yaw * 180 / Math.PI);
        if (deg > 180) deg -= 360;
        if (deg < -180) deg += 360;
        if (v.yaw) v.yaw.textContent = `${num(deg, 0)}°`;
        if (this.yawInput && document.activeElement !== this.yawInput) {
            this.yawInput.value = String(deg);
        }
    }

    private removePanel() {
        if (this.panel) {
            this.ctx.shell.close(OWNER);
            this.panel = null;
            this.panelValues = {};
            this.yawInput = null;
            this.lowDensityHint = null;
        }
    }
}

export { VolumeTool };
