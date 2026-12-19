import { Vec3 } from 'playcanvas';

import { formatCoords } from './coordinates';
import { ToolPointerHandler } from './tool-pointer-handler';
import { worldToScreen, drawEdgeLabel, formatDistance, ACCENT_COLOR, verticalAxis } from './tool-utils';
import { getToolContext } from './tools/context';
import type { ToolContext } from './tools/context';
import { addDetails, addList, addNote, addRow, addSectionTitle, addUnitField } from './tools/shell-dom';
import { getLengthUnit, len, num, onLengthUnitChange, signedLen, slope as fmtSlope } from './tools/unit-setting';
import { segmentParts } from './tools/units';
import type { Global } from './types';

// ARTLIGHT (outils v2, lot A) : la mesure point à point.
//
// - Deux clics posent une mesure ; un clic de plus en commence une autre et
//   garde la précédente dans « Mesures de cette visite » (le carnet du lot C
//   les reprendra).
// - Clic droit court : retire le point posé ; Échap : abandonne la mesure
//   commencée ; Ctrl+Z défait chaque geste (historique commun).
// - Fermer l'outil ne perd rien : la mesure et la liste reviennent à la
//   réouverture.
// - Panneau commun (ToolShell) : la longueur en grand, puis « à plat »,
//   « dénivelé » et « pente » en mots, le détail par axe du repère replié.

type MeasureState = 'idle' | 'first_placed' | 'complete';

type V3 = [number, number, number];

type KeptMeasure = { n: number; a: Vec3; b: Vec3 };

type Snapshot = {
    state: MeasureState;
    points: V3[];
    kept: { n: number, a: V3, b: V3 }[];
    next: number;
};

const OWNER = 'measureMode';

const toArr = (v: Vec3): V3 => [v.x, v.y, v.z];
const toVec = (a: V3) => new Vec3(a[0], a[1], a[2]);

const KEPT_COLOR = 'rgba(190, 242, 100, 0.75)';

class MeasureTool {
    private global: Global;

    private pointerHandler: ToolPointerHandler;

    private points: Vec3[] = [];

    private measureState: MeasureState = 'idle';

    // Mesures terminées de cette visite, numérotées M1, M2… (numéros jamais
    // réattribués).
    private kept: KeptMeasure[] = [];

    private next = 1;

    private overlay: HTMLDivElement | null = null;

    private drawCanvas: HTMLCanvasElement | null = null;

    private updateHandler: ((dt: number) => void) | null = null;

    private active = false;

    // Détail du panneau, mis à jour pendant le glisser.
    private detail: HTMLDivElement | null = null;

    private axesOpen = false;

    private lastKey = '';

    private offUnit: (() => void) | null = null;

    constructor(global: Global) {
        this.global = global;
        this.pointerHandler = new ToolPointerHandler(global, {
            owner: OWNER,
            onCanvasClick: pos => this.handleClick(pos),
            getDraggablePoints: () => (this.measureState === 'complete' ? this.points : []),
            isTracing: () => this.measureState === 'first_placed',
            removeLastPoint: () => this.abandon(),
            abandonTracing: () => this.abandon(),
            snapshot: () => this.snapshot(),
            restore: s => this.restore(s as Snapshot),
            clickLabel: () => this.ctx.say(this.measureState === 'complete' ? 'history.measure-started' : 'history.point-added')
        });
    }

    private get ctx(): ToolContext {
        return getToolContext();
    }

    activate() {
        const { app } = this.global;
        this.active = true;

        this.overlay = document.createElement('div');
        this.overlay.id = 'measureOverlay';
        const ui = document.querySelector('#ui');
        ui.insertBefore(this.overlay, ui.firstChild);

        this.drawCanvas = document.createElement('canvas');
        this.drawCanvas.style.cssText = 'position:fixed;top:0;left:0;pointer-events:none;';
        this.overlay.appendChild(this.drawCanvas);

        this.pointerHandler.activate();
        this.offUnit = onLengthUnitChange(() => this.refresh());

        this.updateHandler = () => {
            this.render();
        };
        app.on('update', this.updateHandler);
        this.refresh();
    }

    deactivate() {
        const { app } = this.global;
        this.active = false;

        if (this.updateHandler) {
            app.off('update', this.updateHandler);
            this.updateHandler = null;
        }
        this.offUnit?.();
        this.offUnit = null;

        this.pointerHandler.deactivate();
        this.ctx.shell.close(OWNER);
        this.ctx.hint.clear(OWNER);
        this.detail = null;

        if (this.overlay) {
            this.overlay.remove();
            this.overlay = null;
        }
        this.drawCanvas = null;
        // La mesure en cours et la liste restent : elles reviennent à la
        // réouverture.
    }

    destroy() {
        this.deactivate();
        this.pointerHandler.destroy();
    }

    // ── Gestes ──

    private handleClick(pos: Vec3) {
        if (this.measureState === 'idle') {
            this.points = [pos.clone()];
            this.measureState = 'first_placed';
        } else if (this.measureState === 'first_placed') {
            this.points.push(pos.clone());
            this.measureState = 'complete';
        } else {
            // Mesure terminée : elle est gardée dans la liste, et ce clic
            // commence la suivante.
            this.keepCurrent();
            this.points = [pos.clone()];
            this.measureState = 'first_placed';
            this.pointerHandler.selectedIndex = -1;
        }
        this.refresh();
    }

    private keepCurrent() {
        if (this.measureState !== 'complete' || this.points.length !== 2) return;
        this.kept.push({ n: this.next++, a: this.points[0].clone(), b: this.points[1].clone() });
    }

    private abandon() {
        this.points = [];
        this.measureState = 'idle';
        this.pointerHandler.reset();
        this.refresh();
    }

    // « Effacer » : la mesure courante, annulable six secondes par l'avis.
    private clearCurrent() {
        const done = this.pointerHandler.track(this.ctx.say('history.measure-cleared'), () => this.abandon());
        if (done) this.offerUndo('measure.cleared');
    }

    private deleteKept(n: number) {
        const done = this.pointerHandler.track(this.ctx.say('history.measure-cleared'), () => {
            this.kept = this.kept.filter(k => k.n !== n);
            this.refresh();
        });
        if (done) this.offerUndo('measure.cleared');
    }

    private offerUndo(key: string) {
        const ctx = this.ctx;
        ctx.toast.show(ctx.say(key), { label: ctx.say('history.undo'), onClick: () => ctx.undo() });
    }

    private copyCurrent() {
        if (this.points.length !== 2) return;
        const text = len(this.points[0].distance(this.points[1]));
        navigator.clipboard?.writeText(text).then(
            () => this.ctx.hint.flash(this.ctx.say('measure.copied', { value: text }), 2500),
            () => this.ctx.hint.flash(this.ctx.say('measure.copy-failed'), 2500)
        );
    }

    // ── Historique ──

    private snapshot(): Snapshot {
        return {
            state: this.measureState,
            points: this.points.map(toArr),
            kept: this.kept.map(k => ({ n: k.n, a: toArr(k.a), b: toArr(k.b) })),
            next: this.next
        };
    }

    private restore(s: Snapshot) {
        this.measureState = s.state;
        this.points = s.points.map(toVec);
        this.kept = s.kept.map(k => ({ n: k.n, a: toVec(k.a), b: toVec(k.b) }));
        this.next = s.next;
        this.pointerHandler.reset();
        this.refresh();
    }

    // ── Consigne et panneau ──

    private refresh() {
        this.global.app.renderNextFrame = true;
        if (!this.active) return;
        this.updateHint();
        this.buildPanel();
    }

    private updateHint() {
        const ctx = this.ctx;
        const keys = [{ key: ctx.say('keys.right-click'), label: ctx.say('keys.remove-point') }, { key: ctx.say('keys.esc'), label: ctx.say('keys.abandon') }];
        if (this.measureState === 'idle') {
            ctx.hint.set(OWNER, { step: 1, of: 2, text: ctx.say('measure.hint.first') });
        } else if (this.measureState === 'first_placed') {
            ctx.hint.set(OWNER, { step: 2, of: 2, text: ctx.say('measure.hint.second'), keys });
        } else {
            ctx.hint.set(OWNER, { text: ctx.say('measure.hint.done'), keys: [{ key: 'Ctrl Z', label: ctx.say('keys.undo') }] });
        }
    }

    private buildPanel() {
        const ctx = this.ctx;
        const body = ctx.shell.open(OWNER, ctx.say('measure.title'));
        body.textContent = '';

        this.detail = document.createElement('div');
        this.detail.className = 'shell-detail';
        body.appendChild(this.detail);
        this.lastKey = '';
        this.updateDetail();

        addUnitField(body);

        // Mesures de cette visite.
        if (this.kept.length) {
            addSectionTitle(body, ctx.say('measure.kept', { n: this.kept.length }));
            addList(body, [...this.kept].reverse().map(k => ({
                name: `M${k.n}`,
                value: len(k.a.distance(k.b)),
                onDelete: () => this.deleteKept(k.n)
            })));
            addNote(body, ctx.say('measure.kept-note'));
        }

        const complete = this.measureState === 'complete';
        ctx.shell.setActions(OWNER, [
            { label: ctx.say('measure.copy'), onClick: () => this.copyCurrent(), disabled: !complete },
            { label: ctx.say('shell.clear'), onClick: () => this.clearCurrent(), disabled: this.measureState === 'idle' }
        ]);
    }

    // Longueur, à plat, dénivelé, pente ; détail par axe replié. Refait à
    // chaque image pendant un glisser (seulement si les points ont bougé).
    private updateDetail() {
        const ctx = this.ctx;
        const el = this.detail;
        if (!el) return;
        const key = `${this.measureState}|${this.points.map(p => `${p.x},${p.y},${p.z}`).join(';')}|${getLengthUnit()}|${this.axesOpen}`;
        if (key === this.lastKey) return;
        this.lastKey = key;
        el.textContent = '';

        if (this.measureState !== 'complete' || this.points.length !== 2) {
            ctx.shell.setSummary(OWNER, '');
            addNote(el, ctx.say(this.measureState === 'idle' ? 'measure.empty' : 'measure.waiting'));
            return;
        }

        const [a, b] = this.points;
        const up = verticalAxis(this.global);
        const parts = segmentParts(toArr(a), toArr(b), toArr(up));
        ctx.shell.setSummary(OWNER, len(parts.length));

        addRow(el, ctx.say('measure.horizontal'), len(parts.horizontal));
        addRow(el, ctx.say('measure.rise'), signedLen(parts.rise));
        if (parts.slope === null) {
            addRow(el, ctx.say('measure.slope'), ctx.say('measure.vertical'));
        } else {
            addRow(el, ctx.say('measure.slope'), `${fmtSlope(Math.abs(parts.slope))} · ${num(Math.abs(parts.angle), 1)}°`);
        }

        // Écarts par axe du repère, pour un géomètre.
        const details = addDetails(el, ctx.say('measure.axes', { frame: this.global.coords.frameName }), this.axesOpen, (open) => {
            this.axesOpen = open;
        });
        const { coords } = this.global;
        const delta = coords.deltaToDisplay(a, b);
        coords.axisNames.forEach((name, i) => addRow(details, `Δ${name}`, signedLen(delta[i])));
    }

    // ── Rendu ──

    private render() {
        if (!this.drawCanvas) return;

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

        const camera = this.global.camera;

        // Mesures gardées : trait plus discret, nom et longueur.
        for (const k of this.kept) {
            const sa = worldToScreen(camera, k.a);
            const sb = worldToScreen(camera, k.b);
            if (sa.behind || sb.behind) continue;
            ctx.strokeStyle = KEPT_COLOR;
            ctx.lineWidth = 1.5;
            ctx.setLineDash([6, 4]);
            ctx.beginPath();
            ctx.moveTo(sa.x, sa.y);
            ctx.lineTo(sb.x, sb.y);
            ctx.stroke();
            ctx.setLineDash([]);
            for (const s of [sa, sb]) {
                ctx.beginPath();
                ctx.arc(s.x, s.y, 3.5, 0, Math.PI * 2);
                ctx.fillStyle = KEPT_COLOR;
                ctx.fill();
            }
            this.drawTag(ctx, `M${k.n} · ${formatDistance(k.a.distance(k.b))}`, (sa.x + sb.x) / 2, (sa.y + sb.y) / 2);
        }

        if (this.points.length === 0) {
            this.updateDetail();
            return;
        }

        const screenPoints = this.points.map(p => worldToScreen(camera, p));
        if (screenPoints.some(s => s.behind)) {
            this.updateDetail();
            return;
        }

        if (this.points.length === 2) {
            ctx.strokeStyle = ACCENT_COLOR;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(screenPoints[0].x, screenPoints[0].y);
            ctx.lineTo(screenPoints[1].x, screenPoints[1].y);
            ctx.stroke();

            drawEdgeLabel(ctx, this.points[0], this.points[1], screenPoints[0], screenPoints[1]);
        } else if (this.measureState === 'first_placed') {
            // Mesure commencée : un trait pointillé suit la souris.
            const { mouseX, mouseY } = this.pointerHandler;
            ctx.strokeStyle = ACCENT_COLOR;
            ctx.lineWidth = 1.5;
            ctx.setLineDash([5, 5]);
            ctx.beginPath();
            ctx.moveTo(screenPoints[0].x, screenPoints[0].y);
            ctx.lineTo(mouseX, mouseY);
            ctx.stroke();
            ctx.setLineDash([]);
        }

        for (let i = 0; i < screenPoints.length; i++) {
            const sp = screenPoints[i];
            const isSelected = this.measureState === 'complete' && i === this.pointerHandler.selectedIndex;
            const pinRadius = isSelected ? 8 : 6;
            ctx.beginPath();
            ctx.arc(sp.x, sp.y, pinRadius, 0, Math.PI * 2);
            ctx.fillStyle = isSelected ? '#FFFFFF' : ACCENT_COLOR;
            ctx.fill();
            ctx.strokeStyle = isSelected ? ACCENT_COLOR : '#FFFFFF';
            ctx.lineWidth = 2;
            ctx.stroke();
        }

        const selIdx = this.pointerHandler.selectedIndex;
        if (this.measureState === 'complete' && selIdx >= 0 && selIdx < this.points.length) {
            this.pointerHandler.renderGizmo(ctx, camera, this.points[selIdx]);
            this.drawCoordTooltip(ctx, screenPoints[selIdx], this.points[selIdx], selIdx + 1);
        }

        this.updateDetail();
    }

    private drawTag(ctx: CanvasRenderingContext2D, text: string, x: number, y: number) {
        ctx.font = '12px Arial';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const w = ctx.measureText(text).width;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
        ctx.beginPath();
        ctx.roundRect(x - w / 2 - 5, y - 9, w + 10, 18, 4);
        ctx.fill();
        ctx.fillStyle = '#e4e4e7';
        ctx.fillText(text, x, y);
    }

    // Coordonnées du point sélectionné, dans le repère affiché.
    private drawCoordTooltip(
        ctx: CanvasRenderingContext2D,
        screen: { x: number; y: number },
        p: Vec3,
        index: number
    ) {
        const { coords } = this.global;
        const lines = [
            `P${index} · ${coords.frameName}`,
            ...formatCoords(coords.toDisplay(p), coords.axisNames)
        ];

        ctx.font = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';

        const padX = 8;
        const padY = 6;
        const lineHeight = 15;
        let maxW = 0;
        for (const line of lines) {
            const w = ctx.measureText(line).width;
            if (w > maxW) maxW = w;
        }
        const boxW = maxW + padX * 2;
        const boxH = lineHeight * lines.length + padY * 2;

        const offset = 16;
        let x = screen.x + offset;
        let y = screen.y - boxH / 2;
        if (x + boxW > window.innerWidth - 8) {
            x = screen.x - offset - boxW;
        }
        if (y < 8) y = 8;
        if (y + boxH > window.innerHeight - 8) y = window.innerHeight - 8 - boxH;

        ctx.fillStyle = 'rgba(24, 24, 27, 0.92)';
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(x, y, boxW, boxH, 6);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = ACCENT_COLOR;
        ctx.fillText(lines[0], x + padX, y + padY);
        ctx.fillStyle = '#e4e4e7';
        for (let i = 1; i < lines.length; i++) {
            ctx.fillText(lines[i], x + padX, y + padY + lineHeight * i);
        }
    }
}

export { MeasureTool };
