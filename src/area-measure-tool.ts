import { Vec3 } from 'playcanvas';

import { ToolPointerHandler } from './tool-pointer-handler';
import { worldToScreen, drawEdgeLabel, ACCENT_COLOR, accentRgba } from './tool-utils';
import { getToolContext } from './tools/context';
import type { ToolContext } from './tools/context';
import { setEditingReleve } from './tools/overlay';
import type { ReleveZone } from './tools/releves-model';
import { enregistrerOuverture } from './tools/releves-router';
import { allerAuReleve, toTriple, toVec3, valeurTexte, vueCourante } from './tools/releves-ui';
import { addList, addNote, addRow, addSectionTitle, addUnitField } from './tools/shell-dom';
import { area as fmtArea, count, len, onLengthUnitChange } from './tools/unit-setting';
import type { Global } from './types';

// ARTLIGHT (outils v2, lot A) : la surface d'un contour.
//
// - On clique les coins ; un clic sur le premier ferme le contour.
// - Clic droit court : retire le dernier coin ; Échap : abandonne le contour.
// - Contour fermé : les coins se glissent ; un clic à côté commence la
//   suivante. Lot C : un contour fermé est un relevé du carnet (S1, S2…),
//   écrit dès qu'il est fermé et suivi à chaque correction.
// - Fermer l'outil ne perd rien ; Ctrl+Z défait chaque geste.

type AreaMeasureState = 'idle' | 'placing' | 'closed';

type V3 = [number, number, number];

type Snapshot = {
    state: AreaMeasureState;
    points: V3[];
    id: string | null;
};

const OWNER = 'areaMeasureMode';

const CLOSE_RADIUS_SQ_MOUSE = 400;
const CLOSE_RADIUS_SQ_TOUCH = 484;

const toArr = (v: Vec3): V3 => [v.x, v.y, v.z];
const toVec = (a: V3) => new Vec3(a[0], a[1], a[2]);

class AreaMeasureTool {
    private global: Global;

    private pointerHandler: ToolPointerHandler;

    private state: AreaMeasureState = 'idle';

    private currentPoints: Vec3[] = [];

    // Relevé du carnet qui porte le contour fermé.
    private releveId: string | null = null;

    private overlay: HTMLDivElement | null = null;

    private drawCanvas: HTMLCanvasElement | null = null;

    private updateHandler: ((dt: number) => void) | null = null;

    private active = false;

    private detail: HTMLDivElement | null = null;

    private lastKey = '';

    private offUnit: (() => void) | null = null;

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
            removeLastPoint: () => this.removeLastPoint(),
            abandonTracing: () => this.abandon(),
            snapshot: () => this.snapshot(),
            restore: s => this.restore(s as Snapshot),
            clickLabel: () => this.ctx.say(this.clickWillClose() ? 'history.area-closed' : 'history.point-added')
        });
    }

    private get ctx(): ToolContext {
        return getToolContext();
    }

    activate() {
        const { app } = this.global;
        this.active = true;

        // Purely visual overlay — pointer-events: none
        this.overlay = document.createElement('div');
        this.overlay.id = 'areaMeasureOverlay';
        const ui = document.querySelector('#ui');
        ui.insertBefore(this.overlay, ui.firstChild);

        this.drawCanvas = document.createElement('canvas');
        this.drawCanvas.style.cssText = 'position:fixed;top:0;left:0;pointer-events:none;';
        this.overlay.appendChild(this.drawCanvas);

        this.pointerHandler.activate();
        this.offUnit = onLengthUnitChange(() => this.refresh());

        this.updateHandler = () => {
            this.render();
            this.updateDetail();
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

        this.sync();
        setEditingReleve(OWNER, null);
        this.pointerHandler.deactivate();
        this.ctx.shell.close(OWNER);
        this.ctx.hint.clear(OWNER);
        this.detail = null;

        if (this.overlay) {
            this.overlay.remove();
            this.overlay = null;
        }

        this.drawCanvas = null;
        // Le contour en cours reste : il revient à la réouverture.
    }

    destroy() {
        this.deactivate();
        this.pointerHandler.destroy();
    }

    // ── Gestes ──

    // Le prochain clic fermerait-il le contour (près du premier coin) ?
    private clickWillClose() {
        if (this.state !== 'placing' || this.currentPoints.length < 3) return false;
        const first = worldToScreen(this.global.camera, this.currentPoints[0]);
        if (first.behind) return false;
        const dx = this.pointerHandler.mouseX - first.x;
        const dy = this.pointerHandler.mouseY - first.y;
        return dx * dx + dy * dy < (this.ctx.isTouch ? CLOSE_RADIUS_SQ_TOUCH : CLOSE_RADIUS_SQ_MOUSE);
    }

    private handleClick(pos: Vec3, clientX: number, clientY: number) {
        if (this.state === 'idle') {
            this.currentPoints = [pos.clone()];
            this.state = 'placing';
        } else if (this.state === 'closed') {
            if (this.pointerHandler.selectedIndex >= 0) {
                // Un coin était choisi : le clic à côté le libère seulement.
                this.pointerHandler.selectedIndex = -1;
                return;
            }
            // La surface reste dans le carnet, la suivante commence.
            this.sync();
            this.releveId = null;
            this.currentPoints = [pos.clone()];
            this.state = 'placing';
        } else if (this.state === 'placing') {
            // Fermer en cliquant le premier coin.
            if (this.currentPoints.length >= 3) {
                const firstScreen = worldToScreen(this.global.camera, this.currentPoints[0]);
                if (!firstScreen.behind) {
                    const sdx = clientX - firstScreen.x;
                    const sdy = clientY - firstScreen.y;
                    if (sdx * sdx + sdy * sdy < (this.ctx.isTouch ? CLOSE_RADIUS_SQ_TOUCH : CLOSE_RADIUS_SQ_MOUSE)) {
                        this.state = 'closed';
                        this.refresh();
                        return;
                    }
                }
            }
            this.currentPoints.push(pos.clone());
        }
        this.refresh();
    }

    private closeFromButton() {
        if (this.state !== 'placing' || this.currentPoints.length < 3) return;
        this.pointerHandler.track(this.ctx.say('history.area-closed'), () => {
            this.state = 'closed';
            this.refresh();
        });
    }

    private removeLastPoint() {
        this.currentPoints.pop();
        if (this.currentPoints.length === 0) this.state = 'idle';
        this.refresh();
    }

    // ── Carnet ──

    // Écrit le contour fermé dans le carnet (ou l'y met à jour). Un contour
    // dont le relevé a été effacé ailleurs est lâché.
    private sync() {
        const store = this.ctx.releves;
        if (this.releveId && !store.isMine(this.releveId)) {
            this.releveId = null;
            this.currentPoints = [];
            this.state = 'idle';
            this.pointerHandler.reset();
            return;
        }
        if (this.state !== 'closed' || this.currentPoints.length < 3) return;
        const points = this.currentPoints.map(toTriple);
        const old = store.get(this.releveId);
        const centre = points.reduce<V3>((c, p) => [c[0] + p[0] / points.length, c[1] + p[1] / points.length, c[2] + p[2] / points.length], [0, 0, 0]);
        const r = store.upsert({
            id: this.releveId ?? undefined,
            type: 'zone',
            lecture: 'surface',
            points,
            ouvertures: [],
            resultats: { aire: this.calculateArea(this.currentPoints), perimetre: this.perimeter(this.currentPoints, true) },
            vue: old?.vue ?? vueCourante(this.global, centre)
        });
        this.releveId = r.id;
    }

    // Rouvre une surface du carnet pour la corriger.
    openReleve(r: ReleveZone) {
        this.sync();
        this.releveId = r.id;
        this.currentPoints = r.points.map(toVec3);
        this.state = 'closed';
        this.pointerHandler.reset();
        this.refresh();
    }

    // Abandonne le contour ; une surface fermée (« Effacer ») quitte le
    // carnet.
    private abandon() {
        if (this.releveId) this.ctx.releves.remove(this.releveId);
        this.releveId = null;
        this.currentPoints = [];
        this.state = 'idle';
        this.pointerHandler.reset();
        this.refresh();
    }

    private clearCurrent() {
        const done = this.pointerHandler.track(this.ctx.say('history.area-cleared'), () => this.abandon());
        if (done) this.offerUndo();
    }

    private deleteKept(id: string) {
        const done = this.pointerHandler.track(this.ctx.say('history.area-cleared'), () => {
            this.ctx.releves.remove(id);
            this.refresh();
        });
        if (done) this.offerUndo();
    }

    private offerUndo() {
        const ctx = this.ctx;
        ctx.toast.show(ctx.say('area.cleared'), { label: ctx.say('history.undo'), onClick: () => ctx.undo() });
    }

    private copyCurrent() {
        if (this.state !== 'closed') return;
        const text = fmtArea(this.calculateArea(this.currentPoints));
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
            id: this.releveId
        };
    }

    private restore(s: Snapshot) {
        this.state = s.state;
        this.currentPoints = s.points.map(toVec);
        this.releveId = s.id;
        this.pointerHandler.reset();
        this.refresh();
    }

    // ── Consigne et panneau ──

    private refresh() {
        this.global.app.renderNextFrame = true;
        this.sync();
        if (!this.active) return;
        this.updateHint();
        this.buildPanel();
    }

    private updateHint() {
        const ctx = this.ctx;
        const keys = [
            { key: ctx.say('keys.right-click'), label: ctx.say('keys.remove-point') },
            { key: ctx.say('keys.esc'), label: ctx.say('keys.abandon') }
        ];
        const n = this.currentPoints.length;
        if (this.state === 'idle') {
            ctx.hint.set(OWNER, { step: 1, of: 3, text: ctx.say('area.hint.first') });
        } else if (this.state === 'placing' && n < 3) {
            ctx.hint.set(OWNER, { step: 2, of: 3, text: ctx.say('area.hint.next'), keys });
        } else if (this.state === 'placing') {
            const close = document.createElement('button');
            close.className = 'tool-btn primary';
            close.textContent = ctx.say('area.close');
            close.addEventListener('click', () => this.closeFromButton());
            ctx.hint.set(OWNER, { step: 3, of: 3, text: ctx.say('area.hint.close'), keys, extra: [close] });
        } else {
            ctx.hint.set(OWNER, { text: ctx.say('area.hint.done'), keys: [{ key: 'Ctrl Z', label: ctx.say('keys.undo') }] });
        }
    }

    private buildPanel() {
        const ctx = this.ctx;
        const body = ctx.shell.open(OWNER, ctx.say('area.title'));
        body.textContent = '';

        this.detail = document.createElement('div');
        this.detail.className = 'shell-detail';
        body.appendChild(this.detail);
        this.lastKey = '';
        this.updateDetail();

        addUnitField(body);

        const kept = ctx.releves.mine().filter((r): r is ReleveZone => r.type === 'zone' && r.lecture === 'surface');
        if (kept.length) {
            addSectionTitle(body, ctx.say('area.kept', { n: kept.length }));
            addList(body, [...kept].reverse().map(r => ({
                name: r.nom ? `${r.ref} · ${r.nom}` : r.ref,
                value: valeurTexte(r),
                selected: r.id === this.releveId,
                onSelect: r.id === this.releveId ? undefined : () => {
                    allerAuReleve(this.global, r);
                    this.ctx.releves.select(r.id);
                    this.openReleve(r);
                },
                onDelete: () => this.deleteKept(r.id)
            })));
            addNote(body, ctx.say('area.kept-note'));
        }

        ctx.shell.setActions(OWNER, [
            { label: ctx.say('measure.copy'), onClick: () => this.copyCurrent(), disabled: this.state !== 'closed' },
            { label: ctx.say('shell.clear'), onClick: () => this.clearCurrent(), disabled: this.state === 'idle' }
        ]);
    }

    // Surface en grand, périmètre et nombre de coins ; refait pendant un
    // glisser (seulement si les coins ont bougé).
    private updateDetail() {
        const ctx = this.ctx;
        const el = this.detail;
        if (!el) return;
        const key = `${this.state}|${this.currentPoints.map(p => `${p.x},${p.y},${p.z}`).join(';')}`;
        if (key === this.lastKey) return;
        this.lastKey = key;
        el.textContent = '';

        const pts = this.currentPoints;
        if (this.state !== 'closed') {
            ctx.shell.setSummary(OWNER, '');
            addNote(el, ctx.say(this.state === 'idle' ? 'area.empty' : 'area.waiting', { n: pts.length }));
            if (pts.length >= 2) addRow(el, ctx.say('area.traced'), len(this.perimeter(pts, false)));
            return;
        }

        ctx.shell.setSummary(OWNER, fmtArea(this.calculateArea(pts)));
        addRow(el, ctx.say('area.perimeter'), len(this.perimeter(pts, true)));
        addRow(el, ctx.say('area.corners'), count(pts.length));
        addNote(el, ctx.say('area.plane-note'));
    }

    private perimeter(points: Vec3[], closed: boolean) {
        let sum = 0;
        for (let i = 0; i < points.length - 1; i++) sum += points[i].distance(points[i + 1]);
        if (closed && points.length >= 3) sum += points[points.length - 1].distance(points[0]);
        return sum;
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

        // Les surfaces gardées sont dessinées par le calque des relevés ;
        // celle qu'on corrige ici, par l'outil.
        setEditingReleve(OWNER, this.releveId);

        if (this.currentPoints.length > 0) {
            this.drawPolygon(ctx, this.currentPoints, this.state === 'closed');
        }
    }

    private drawTag(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, size: number) {
        ctx.font = `bold ${size}px Arial`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const metrics = ctx.measureText(text);
        const pw = 8, ph = 4;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
        ctx.beginPath();
        ctx.roundRect(x - metrics.width / 2 - pw, y - size / 2 - ph, metrics.width + pw * 2, size + ph * 2, 4);
        ctx.fill();
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(text, x, y);
    }

    private drawPolygon(ctx: CanvasRenderingContext2D, points: Vec3[], closed: boolean) {
        const camera = this.global.camera;
        const screenPoints = points.map(p => worldToScreen(camera, p));
        const allVisible = screenPoints.every(s => !s.behind);
        if (!allVisible) return;

        // Draw filled polygon
        if (closed && screenPoints.length >= 3) {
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
            const pinRadius = isSelected ? 8 : 6;
            ctx.beginPath();
            ctx.arc(sp.x, sp.y, pinRadius, 0, Math.PI * 2);
            ctx.fillStyle = isSelected ? '#FFFFFF' : ACCENT_COLOR;
            ctx.fill();
            ctx.strokeStyle = isSelected ? ACCENT_COLOR : '#FFFFFF';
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
            drawEdgeLabel(ctx, points[points.length - 1], points[0], screenPoints[screenPoints.length - 1], screenPoints[0]);
        }

        // Surface au centre du contour fermé.
        if (closed && screenPoints.length >= 3) {
            let cx = 0, cy = 0;
            for (const sp of screenPoints) {
                cx += sp.x;
                cy += sp.y;
            }
            this.drawTag(ctx, fmtArea(this.calculateArea(points)), cx / screenPoints.length, cy / screenPoints.length, 14);
        }
    }

    private calculateArea(points: Vec3[]): number {
        if (points.length < 3) return 0;

        const normal = new Vec3(0, 0, 0);
        for (let i = 0; i < points.length; i++) {
            const curr = points[i];
            const next = points[(i + 1) % points.length];
            normal.x += (curr.y - next.y) * (curr.z + next.z);
            normal.y += (curr.z - next.z) * (curr.x + next.x);
            normal.z += (curr.x - next.x) * (curr.y + next.y);
        }
        const len = normal.length();
        if (len < 1e-10) return 0;
        normal.mulScalar(1 / len);

        const absX = Math.abs(normal.x);
        const absY = Math.abs(normal.y);
        const absZ = Math.abs(normal.z);

        let up: Vec3;
        if (absX <= absY && absX <= absZ) {
            up = new Vec3(1, 0, 0);
        } else if (absY <= absZ) {
            up = new Vec3(0, 1, 0);
        } else {
            up = new Vec3(0, 0, 1);
        }

        const uAxis = new Vec3().cross(up, normal).normalize();
        const vAxis = new Vec3().cross(normal, uAxis).normalize();

        const origin = points[0];
        const coords2d: { u: number; v: number }[] = [];
        for (const p of points) {
            const d = new Vec3().sub2(p, origin);
            coords2d.push({
                u: d.dot(uAxis),
                v: d.dot(vAxis)
            });
        }

        let area = 0;
        for (let i = 0; i < coords2d.length; i++) {
            const j = (i + 1) % coords2d.length;
            area += coords2d[i].u * coords2d[j].v;
            area -= coords2d[j].u * coords2d[i].v;
        }

        return Math.abs(area) / 2;
    }
}

export { AreaMeasureTool };
