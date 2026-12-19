import { Vec3 } from 'playcanvas';

import { formatCoords } from './coordinates';
import { createSegmented } from './tool-panel';
import { ToolPointerHandler } from './tool-pointer-handler';
import { worldToScreen, drawEdgeLabel, ACCENT_COLOR, verticalAxis } from './tool-utils';
import { aimSettings, onAimSettingsChange, setForcedConstraint } from './tools/aim';
import type { AimResult } from './tools/aim';
import { getToolContext } from './tools/context';
import type { ToolContext } from './tools/context';
import { isSquare, polylineLength, surfaceAngle } from './tools/measure-math';
import { setEditingReleve } from './tools/overlay';
import { probeScene } from './tools/probe-scene';
import type { ModeMesure, ReleveMesure } from './tools/releves-model';
import { enregistrerOuverture } from './tools/releves-router';
import { allerAuReleve, toTriple, valeurTexte, vueCourante } from './tools/releves-ui';
import { addDetails, addList, addNote, addRow, addSectionTitle, addUnitField, el } from './tools/shell-dom';
import { getLengthUnit, len, num, onLengthUnitChange, signedLen, slope as fmtSlope } from './tools/unit-setting';
import { segmentParts } from './tools/units';
import type { Global } from './types';

// ARTLIGHT (outils v2, lots A et B) : la mesure.
//
// Quatre façons de mesurer, la dernière choisie est gardée :
// - Point à point : deux clics. « Enchaîner » ajoute des points à la suite
//   (segments et total) ; double-clic, Entrée ou « Terminer » finit.
// - Hauteur : un clic au sol ou au plafond, la surface d'en face est trouvée
//   le long de la verticale.
// - Mur à mur : un clic sur un mur, le mur d'en face est trouvé le long de
//   sa normale ramenée à l'horizontale.
// - Angle : un clic sur chaque surface ; « D'équerre » de 89,5° à 90,5°.
// Un clic de plus commence une nouvelle mesure ; la précédente est déjà dans
// le carnet de relevés (lot C : une mesure terminée y est écrite aussitôt,
// et y suit chaque correction). Clic droit court : retire le dernier point ;
// Échap : abandonne le tracé ; Ctrl+Z défait chaque geste. Les extrémités
// d'une mesure finie se glissent, sur la surface.
// Voir docs/outils-v2.md, §2 et §3.

type MeasureMode = 'line' | 'height' | 'wall' | 'angle';

type MeasureState = 'idle' | 'tracing' | 'complete';

type V3 = [number, number, number];

type Measure = {
    mode: MeasureMode;
    points: Vec3[];
    // Normales des surfaces visées (Angle seulement).
    normals: Vec3[];
    // Mesure automatique faite sur le niveau de détail affiché, pas le plus fin.
    coarse?: boolean;
    // Relevé du carnet qui porte cette mesure, une fois terminée.
    id?: string;
};

type SavedMeasure = { mode: MeasureMode, points: V3[], normals: V3[], coarse?: boolean, id?: string };

type Snapshot = {
    state: MeasureState;
    current: SavedMeasure;
};

const OWNER = 'measureMode';

const MODES: MeasureMode[] = ['line', 'height', 'wall', 'angle'];
const MODE_KEY = 'artlight.measure.mode';
const CHAIN_KEY = 'artlight.measure.chain';

const toArr = (v: Vec3): V3 => [v.x, v.y, v.z];
const toVec = (a: V3) => new Vec3(a[0], a[1], a[2]);

// Façon de mesurer de l'outil et nature du relevé, dans les deux sens.
const toReleveMode = (m: Measure): ModeMesure => {
    switch (m.mode) {
        case 'height': return 'hauteur';
        case 'wall': return 'mur';
        case 'angle': return 'angle';
        default: return m.points.length > 2 ? 'chaine' : 'points';
    }
};

const fromReleveMode = (mode: ModeMesure): MeasureMode => {
    switch (mode) {
        case 'hauteur': return 'height';
        case 'mur': return 'wall';
        case 'angle': return 'angle';
        default: return 'line';
    }
};

const readPref = (key: string) => {
    try {
        return localStorage.getItem(key);
    } catch {
        return null;
    }
};

const writePref = (key: string, value: string) => {
    try {
        localStorage.setItem(key, value);
    } catch {
        // stockage refusé : le choix vaut pour la visite
    }
};

const emptyMeasure = (mode: MeasureMode): Measure => ({ mode, points: [], normals: [] });

const save = (m: Measure): SavedMeasure => ({ mode: m.mode, points: m.points.map(toArr), normals: m.normals.map(toArr), coarse: m.coarse, id: m.id });
const load = (m: SavedMeasure): Measure => ({ mode: m.mode, points: m.points.map(toVec), normals: m.normals.map(toVec), coarse: m.coarse, id: m.id });

class MeasureTool {
    private global: Global;

    private pointerHandler: ToolPointerHandler;

    private current: Measure;

    private measureState: MeasureState = 'idle';

    // Façon de mesurer choisie (gardée d'une visite à l'autre).
    private mode: MeasureMode;

    private chain: boolean;

    private overlay: HTMLDivElement | null = null;

    private drawCanvas: HTMLCanvasElement | null = null;

    private updateHandler: ((dt: number) => void) | null = null;

    private keyHandler: ((e: KeyboardEvent) => void) | null = null;

    private active = false;

    // Détail du panneau, mis à jour pendant le glisser.
    private detail: HTMLDivElement | null = null;

    private axesOpen = false;

    private lastKey = '';

    private offUnit: (() => void) | null = null;

    private offAim: (() => void) | null = null;

    // Sonde en cours (Hauteur, Mur à mur) : un nouveau clic la remplace.
    private probeToken = 0;

    private probing = false;

    constructor(global: Global) {
        enregistrerOuverture(OWNER, r => r.type === 'mesure' && this.openReleve(r));
        this.global = global;
        const mode = readPref(MODE_KEY) as MeasureMode;
        this.mode = MODES.includes(mode) ? mode : 'line';
        this.chain = readPref(CHAIN_KEY) === '1';
        this.current = emptyMeasure(this.mode);
        this.pointerHandler = new ToolPointerHandler(global, {
            owner: OWNER,
            onCanvasClick: (pos, x, y, aim) => this.handleClick(pos, aim),
            getDraggablePoints: () => (this.measureState === 'complete' && this.current.mode !== 'angle' ? this.current.points : []),
            getSnapPoints: () => this.snapPoints(),
            getAnchor: () => (this.measureState === 'tracing' && this.current.mode === 'line' ? this.current.points[this.current.points.length - 1] : null),
            surfaceOnly: () => this.nextMode() !== 'line',
            dragOnSurface: () => true,
            isTracing: () => this.measureState === 'tracing',
            removeLastPoint: () => this.removeLast(),
            abandonTracing: () => this.abandon(),
            snapshot: () => this.snapshot(),
            restore: s => this.restore(s as Snapshot),
            clickLabel: () => this.ctx.say(this.measureState === 'complete' ? 'history.measure-started' : 'history.point-added')
        });
    }

    private get ctx(): ToolContext {
        return getToolContext();
    }

    // Façon de mesurer du prochain clic : celle du tracé en cours, sinon le
    // choix du panneau.
    private nextMode(): MeasureMode {
        return this.measureState === 'tracing' ? this.current.mode : this.mode;
    }

    // Points auxquels s'accrocher : le tracé en cours d'abord (son dernier
    // point finit une mesure enchaînée), puis les mesures visibles du carnet.
    private snapPoints(): Vec3[] {
        if (this.nextMode() !== 'line') return [];
        const pts = [...this.current.points];
        for (const r of this.ctx.releves.all()) {
            if (r.type !== 'mesure' || !r.visible || r.mode === 'angle' || r.id === this.current.id) continue;
            for (const p of r.points) pts.push(toVec(p));
        }
        return pts;
    }

    // ── Carnet ──

    // Écrit la mesure terminée dans le carnet (ou l'y met à jour). Une
    // mesure dont le relevé a été effacé ailleurs (carnet) est lâchée.
    private sync() {
        const m = this.current;
        const store = this.ctx.releves;
        if (m.id && !store.isMine(m.id)) {
            this.current = emptyMeasure(this.mode);
            this.measureState = 'idle';
            this.pointerHandler.reset();
            return;
        }
        if (this.measureState !== 'complete' || m.points.length < 2) return;
        const value = m.mode === 'angle' ? this.angleOf(m) : polylineLength(m.points.map(toArr));
        if (value === null) return;
        const points = m.points.map(toTriple);
        const old = store.get(m.id);
        const centre = points.reduce<V3>((c, p) => [c[0] + p[0] / points.length, c[1] + p[1] / points.length, c[2] + p[2] / points.length], [0, 0, 0]);
        const r = store.upsert({
            id: m.id,
            type: 'mesure',
            mode: toReleveMode(m),
            points,
            normales: m.mode === 'angle' ? m.normals.map(toTriple) : undefined,
            valeur: value,
            grossier: m.coarse || undefined,
            vue: old?.vue ?? vueCourante(this.global, centre)
        });
        m.id = r.id;
    }

    // Rouvre un relevé du carnet pour le corriger (la mesure en cours, si
    // elle est finie, est déjà dans le carnet).
    openReleve(r: ReleveMesure) {
        this.sync();
        this.current = {
            mode: fromReleveMode(r.mode),
            points: r.points.map(toVec),
            normals: (r.normales ?? []).map(toVec),
            coarse: r.grossier,
            id: r.id
        };
        this.measureState = 'complete';
        this.pointerHandler.reset();
        this.refresh();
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
        this.offAim = onAimSettingsChange(() => this.refresh());

        // Entrée finit une mesure enchaînée.
        this.keyHandler = (event: KeyboardEvent) => {
            if (event.key !== 'Enter') return;
            const target = event.target as HTMLElement | null;
            if (target?.closest?.('input, textarea, select, button, [contenteditable]')) return;
            if (this.canFinish()) {
                event.preventDefault();
                this.finishChain();
            }
        };
        document.addEventListener('keydown', this.keyHandler);

        this.updateHandler = () => {
            this.render();
        };
        app.on('update', this.updateHandler);
        this.showLegendOnce();
        this.refresh();
    }

    deactivate() {
        const { app } = this.global;
        this.active = false;
        this.probeToken++;
        this.probing = false;

        if (this.updateHandler) {
            app.off('update', this.updateHandler);
            this.updateHandler = null;
        }
        if (this.keyHandler) {
            document.removeEventListener('keydown', this.keyHandler);
            this.keyHandler = null;
        }
        this.offUnit?.();
        this.offUnit = null;
        this.offAim?.();
        this.offAim = null;
        setForcedConstraint(null);

        this.pointerHandler.deactivate();
        this.sync();
        setEditingReleve(OWNER, null);
        this.ctx.shell.close(OWNER);
        this.ctx.hint.clear(OWNER);
        this.detail = null;

        if (this.overlay) {
            this.overlay.remove();
            this.overlay = null;
        }
        this.drawCanvas = null;
        // La mesure en cours reste : elle revient à la réouverture.
    }

    destroy() {
        this.deactivate();
        this.pointerHandler.destroy();
    }

    // Légende des repères d'accrochage, une fois par appareil.
    private showLegendOnce() {
        if (readPref('artlight.aim.legend') === '1') return;
        writePref('artlight.aim.legend', '1');
        this.ctx.hint.flash(this.ctx.say('aim.legend'), 9000);
    }

    // ── Gestes ──

    private handleClick(pos: Vec3, aim?: AimResult) {
        const mode = this.nextMode();
        if (mode === 'height' || mode === 'wall') {
            this.startProbe(mode, aim?.raw ?? pos, aim?.normal ?? null);
            return;
        }
        if (mode === 'angle') {
            this.clickAngle(pos, aim);
            return;
        }

        const pts = this.current.points;
        if (this.measureState === 'tracing') {
            // Clic sur le dernier point posé : il finit une mesure enchaînée,
            // il ne fait rien d'autre.
            if (aim?.snap === 'point' && aim.pointIndex === pts.length - 1) {
                if (this.canFinish()) this.finishChain(false);
                return;
            }
            pts.push(pos.clone());
            if (!this.chain && pts.length >= 2) this.measureState = 'complete';
        } else {
            this.startNew('line');
            this.current.points = [pos.clone()];
            this.measureState = 'tracing';
        }
        this.refresh();
    }

    private clickAngle(pos: Vec3, aim?: AimResult) {
        if (!aim?.normal) {
            this.ctx.hint.flash(this.ctx.say('measure.angle.no-surface'), 3500);
            return;
        }
        if (this.measureState === 'tracing') {
            this.current.points.push(pos.clone());
            this.current.normals.push(aim.normal.clone());
            this.measureState = 'complete';
        } else {
            this.startNew('angle');
            this.current.points = [pos.clone()];
            this.current.normals = [aim.normal.clone()];
            this.measureState = 'tracing';
        }
        this.refresh();
    }

    // La mesure finie reste dans le carnet ; on en prépare une nouvelle.
    private startNew(mode: MeasureMode) {
        this.sync();
        this.current = emptyMeasure(mode);
        this.measureState = 'idle';
        this.pointerHandler.selectedIndex = -1;
    }

    // Hauteur et Mur à mur : la surface d'en face, cherchée dans le nuage.
    private startProbe(mode: 'height' | 'wall', origin: Vec3, normal: Vec3 | null) {
        const ctx = this.ctx;
        const up = verticalAxis(this.global);
        let dirs: Vec3[];
        if (mode === 'height') {
            const along = normal ? normal.dot(up) : 0;
            // Sol ou plafond visé : vers l'intérieur ; sinon dans les deux sens.
            dirs = Math.abs(along) > 0.7 ? [up.clone().mulScalar(Math.sign(along))] : [up.clone(), up.clone().mulScalar(-1)];
        } else {
            const h = normal ? normal.clone().sub(up.clone().mulScalar(normal.dot(up))) : null;
            if (!h || !normal || Math.abs(normal.dot(up)) > 0.7 || h.length() < 1e-6) {
                ctx.hint.flash(ctx.say('measure.wall.aim-wall'), 3500);
                return;
            }
            dirs = [h.normalize()];
        }

        const token = ++this.probeToken;
        this.probing = true;
        this.refresh();
        const cancelled = () => token !== this.probeToken || !this.active;
        probeScene(this.global, origin, dirs, cancelled, () => ctx.hint.flash(ctx.say('measure.probe.loading'), 4000))
        .catch(() => ({ status: 'none' as const }))
        .then((r) => {
            if (cancelled()) return;
            this.probing = false;
            if (r.status !== 'ok') {
                ctx.hint.flash(ctx.say(r.status === 'no-data' ? 'measure.probe.no-data' : 'measure.probe.none'), 4000);
                this.refresh();
                return;
            }
            const label = ctx.say(mode === 'height' ? 'history.height-measured' : 'history.wall-measured');
            this.pointerHandler.track(label, () => {
                this.startNew(mode);
                const [a, b] = [r.result.fromPoint, r.result.toPoint];
                this.current.points = [new Vec3(a[0], a[1], a[2]), new Vec3(b[0], b[1], b[2])];
                this.current.coarse = r.lod === 'displayed';
                this.measureState = 'complete';
            });
            this.refresh();
        });
    }

    private canFinish() {
        return this.measureState === 'tracing' && this.current.mode === 'line' && this.current.points.length >= 2;
    }

    // Finit une mesure enchaînée (Entrée, double-clic, « Terminer »).
    private finishChain(track = true) {
        const finish = () => {
            this.measureState = 'complete';
            this.refresh();
        };
        if (track) this.pointerHandler.track(this.ctx.say('history.measure-finished'), finish);
        else finish();
    }

    private removeLast() {
        this.current.points.pop();
        this.current.normals.splice(this.current.points.length);
        if (this.current.points.length === 0) {
            this.abandon();
            return;
        }
        this.refresh();
    }

    // Abandonne le tracé ; une mesure finie (« Effacer ») quitte le carnet.
    private abandon() {
        if (this.current.id) this.ctx.releves.remove(this.current.id);
        this.current = emptyMeasure(this.mode);
        this.measureState = 'idle';
        this.pointerHandler.reset();
        this.refresh();
    }

    private setMode(mode: MeasureMode) {
        if (mode === this.mode) return;
        // Un tracé commencé dans l'autre façon de mesurer est abandonné
        // (annulable) ; une mesure finie reste.
        if (this.measureState === 'tracing') {
            this.pointerHandler.track(this.ctx.say('history.tracing-abandoned'), () => this.abandon());
        }
        this.mode = mode;
        writePref(MODE_KEY, mode);
        this.probeToken++;
        this.probing = false;
        this.refresh();
    }

    private setChain(on: boolean) {
        this.chain = on;
        writePref(CHAIN_KEY, on ? '1' : '0');
        // Sans enchaîner, un tracé de deux points ou plus est fini.
        if (!on && this.canFinish()) this.finishChain();
        this.refresh();
    }

    // « Effacer » : la mesure courante, annulable six secondes par l'avis.
    private clearCurrent() {
        const done = this.pointerHandler.track(this.ctx.say('history.measure-cleared'), () => this.abandon());
        if (done) this.offerUndo('measure.cleared');
    }

    private deleteKept(id: string) {
        const done = this.pointerHandler.track(this.ctx.say('history.measure-cleared'), () => {
            this.ctx.releves.remove(id);
            this.refresh();
        });
        if (done) this.offerUndo('measure.cleared');
    }

    private offerUndo(key: string) {
        const ctx = this.ctx;
        ctx.toast.show(ctx.say(key), { label: ctx.say('history.undo'), onClick: () => ctx.undo() });
    }

    // ── Valeurs ──

    private angleOf(m: Measure): number | null {
        if (m.normals.length < 2) return null;
        return surfaceAngle(toArr(m.normals[0]), toArr(m.normals[1]), toArr(verticalAxis(this.global)));
    }

    private valueText(m: Measure): string {
        if (m.mode === 'angle') {
            const a = this.angleOf(m);
            return a === null ? '' : `${num(a, 1)}°`;
        }
        return len(polylineLength(m.points.map(toArr)));
    }

    private copyCurrent() {
        if (this.measureState !== 'complete') return;
        const text = this.valueText(this.current);
        navigator.clipboard?.writeText(text).then(
            () => this.ctx.hint.flash(this.ctx.say('measure.copied', { value: text }), 2500),
            () => this.ctx.hint.flash(this.ctx.say('measure.copy-failed'), 2500)
        );
    }

    // ── Historique ──

    private snapshot(): Snapshot {
        this.sync();
        return {
            state: this.measureState,
            current: save(this.current)
        };
    }

    private restore(s: Snapshot) {
        this.measureState = s.state;
        this.current = load(s.current);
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
        const remove = { key: ctx.say('keys.right-click'), label: ctx.say('keys.remove-point') };
        const esc = { key: ctx.say('keys.esc'), label: ctx.say('keys.abandon') };
        const aimKeys = [
            { key: ctx.say('keys.shift'), label: ctx.say('keys.plumb-level') },
            { key: ctx.say('keys.alt'), label: ctx.say('keys.no-snap') }
        ];
        const mode = this.nextMode();
        if (this.probing) {
            ctx.hint.set(OWNER, { text: ctx.say('measure.probe.searching') });
            return;
        }
        if (this.measureState === 'complete') {
            ctx.hint.set(OWNER, {
                text: ctx.say(this.current.mode === 'angle' ? 'measure.hint.done-angle' : 'measure.hint.done'),
                keys: [{ key: 'Ctrl Z', label: ctx.say('keys.undo') }]
            });
            return;
        }
        if (mode === 'height' || mode === 'wall') {
            ctx.hint.set(OWNER, { text: ctx.say(`measure.hint.${mode}`) });
        } else if (mode === 'angle') {
            const tracing = this.measureState === 'tracing';
            ctx.hint.set(OWNER, { step: tracing ? 2 : 1, of: 2, text: ctx.say(tracing ? 'measure.hint.angle-second' : 'measure.hint.angle-first'), keys: tracing ? [remove, esc] : [] });
        } else if (this.chain) {
            const n = this.current.points.length;
            if (n === 0) {
                ctx.hint.set(OWNER, { text: ctx.say('measure.hint.chain-first'), keys: aimKeys });
            } else {
                ctx.hint.set(OWNER, {
                    text: ctx.say(n === 1 ? 'measure.hint.second' : 'measure.hint.chain-next'),
                    keys: n >= 2 ? [{ key: ctx.say('keys.enter'), label: ctx.say('keys.finish') }, remove, esc, ...aimKeys] : [remove, esc, ...aimKeys]
                });
            }
        } else if (this.measureState === 'idle') {
            ctx.hint.set(OWNER, { step: 1, of: 2, text: ctx.say('measure.hint.first'), keys: aimKeys });
        } else {
            ctx.hint.set(OWNER, { step: 2, of: 2, text: ctx.say('measure.hint.second'), keys: [remove, esc, ...aimKeys] });
        }
    }

    private buildPanel() {
        const ctx = this.ctx;
        const body = ctx.shell.open(OWNER, ctx.say('measure.title'));
        body.textContent = '';

        // Façon de mesurer.
        const modeRow = el('div', 'shell-field shell-field-wide');
        modeRow.appendChild(createSegmented<MeasureMode>(
            MODES.map(m => ({ value: m, label: ctx.say(`measure.mode.${m}`), title: ctx.say(`measure.mode.${m}-title`) })),
            this.mode,
            m => this.setMode(m)
        ));
        modeRow.querySelectorAll('button').forEach((b, i) => b.setAttribute('data-mode', MODES[i]));
        body.appendChild(modeRow);

        if (this.mode === 'line') {
            const chainRow = el('label', 'shell-check');
            const box = el('input');
            box.type = 'checkbox';
            box.id = 'measureChain';
            box.checked = this.chain;
            box.addEventListener('change', () => this.setChain(box.checked));
            chainRow.append(box, el('span', undefined, ctx.say('measure.chain')));
            body.appendChild(chainRow);

            // Au doigt, pas de Maj : deux boutons tiennent la contrainte.
            if (ctx.isTouch()) {
                const row = el('div', 'shell-field');
                row.appendChild(el('span', undefined, ctx.say('measure.constraint')));
                type Forced = 'none' | 'plumb' | 'level';
                row.appendChild(createSegmented<Forced>([
                    { value: 'none', label: ctx.say('measure.constraint.none') },
                    { value: 'plumb', label: ctx.say('aim.plumb-button') },
                    { value: 'level', label: ctx.say('aim.level-button') }
                ], aimSettings.forced ?? 'none', v => setForcedConstraint(v === 'none' ? null : v)));
                body.appendChild(row);
            }
        }

        this.detail = document.createElement('div');
        this.detail.className = 'shell-detail';
        body.appendChild(this.detail);
        this.lastKey = '';
        this.updateDetail();

        addUnitField(body);

        // Mesures du carnet faites sur cet appareil.
        const kept = ctx.releves.mine().filter((r): r is ReleveMesure => r.type === 'mesure');
        if (kept.length) {
            addSectionTitle(body, ctx.say('measure.kept', { n: kept.length }));
            addList(body, [...kept].reverse().map(r => ({
                name: r.nom ? `${r.ref} · ${r.nom}` : `${r.ref} · ${ctx.say(`releves.nature.${r.mode}`)}`,
                value: valeurTexte(r),
                selected: r.id === this.current.id,
                onSelect: r.id === this.current.id ? undefined : () => {
                    allerAuReleve(this.global, r);
                    this.ctx.releves.select(r.id);
                    this.openReleve(r);
                },
                onDelete: () => this.deleteKept(r.id)
            })));
            addNote(body, ctx.say('measure.kept-note'));
        }

        const complete = this.measureState === 'complete';
        const actions = [
            { label: ctx.say('measure.copy'), onClick: () => this.copyCurrent(), disabled: !complete },
            { label: ctx.say('shell.clear'), onClick: () => this.clearCurrent(), disabled: this.measureState === 'idle' }
        ];
        if (this.canFinish() && this.chain) {
            actions.unshift({ label: ctx.say('measure.finish'), onClick: () => this.finishChain(), disabled: false });
        }
        ctx.shell.setActions(OWNER, actions);
    }

    // Valeur en grand, puis le détail ; refait à chaque image pendant un
    // glisser (seulement si les points ont bougé).
    private updateDetail() {
        const ctx = this.ctx;
        const elDetail = this.detail;
        if (!elDetail) return;
        const m = this.current;
        const key = `${this.measureState}|${m.mode}|${this.mode}|${this.chain}|${this.probing}|${m.points.map(p => `${p.x},${p.y},${p.z}`).join(';')}|${getLengthUnit()}|${this.axesOpen}`;
        if (key === this.lastKey) return;
        this.lastKey = key;
        elDetail.textContent = '';

        if (this.measureState !== 'complete') {
            ctx.shell.setSummary(OWNER, '');
            const mode = this.nextMode();
            if (this.measureState === 'idle') {
                addNote(elDetail, ctx.say(mode === 'line' && this.chain ? 'measure.empty.chain' : `measure.empty.${mode}`));
            } else if (mode === 'line' && m.points.length >= 2) {
                this.addSegments(elDetail, m);
            } else {
                addNote(elDetail, ctx.say(mode === 'angle' ? 'measure.waiting-angle' : 'measure.waiting'));
            }
            return;
        }

        if (m.mode === 'angle') {
            const a = this.angleOf(m);
            ctx.shell.setSummary(OWNER, a === null ? '' : `${num(a, 1)}°`);
            if (a !== null) {
                if (isSquare(a)) addRow(elDetail, ctx.say('measure.square'), ctx.say('measure.square-yes'));
                else addRow(elDetail, ctx.say('measure.square-gap'), `${a > 90 ? '+' : '−'}${num(Math.abs(a - 90), 1)}°`);
            }
            addNote(elDetail, ctx.say('measure.angle-note'));
            return;
        }

        if (m.points.length > 2) {
            ctx.shell.setSummary(OWNER, len(polylineLength(m.points.map(toArr))));
            this.addSegments(elDetail, m);
            return;
        }

        const [a, b] = m.points;
        const up = verticalAxis(this.global);
        const parts = segmentParts(toArr(a), toArr(b), toArr(up));
        ctx.shell.setSummary(OWNER, len(parts.length));

        if (m.mode === 'height' || m.mode === 'wall') {
            addRow(elDetail, ctx.say('measure.kind'), ctx.say(`measure.mode.${m.mode}`));
        }
        addRow(elDetail, ctx.say('measure.horizontal'), len(parts.horizontal));
        addRow(elDetail, ctx.say('measure.rise'), signedLen(parts.rise));
        if (parts.slope === null) {
            addRow(elDetail, ctx.say('measure.slope'), ctx.say('measure.vertical'));
        } else {
            addRow(elDetail, ctx.say('measure.slope'), `${fmtSlope(Math.abs(parts.slope))} · ${num(Math.abs(parts.angle), 1)}°`);
        }
        if (m.coarse) addNote(elDetail, ctx.say('measure.probe.coarse'), true);

        // Écarts par axe du repère, pour un géomètre.
        const details = addDetails(elDetail, ctx.say('measure.axes', { frame: this.global.coords.frameName }), this.axesOpen, (open) => {
            this.axesOpen = open;
        });
        const { coords } = this.global;
        const delta = coords.deltaToDisplay(a, b);
        coords.axisNames.forEach((name, i) => addRow(details, `Δ${name}`, signedLen(delta[i])));
    }

    // Segments d'une mesure enchaînée, et leur total.
    private addSegments(parent: HTMLElement, m: Measure) {
        const ctx = this.ctx;
        for (let i = 1; i < m.points.length; i++) {
            addRow(parent, ctx.say('measure.segment', { n: i }), len(m.points[i - 1].distance(m.points[i])));
        }
        addRow(parent, ctx.say('measure.total'), len(polylineLength(m.points.map(toArr))));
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

        // Les mesures gardées sont dessinées par le calque des relevés ;
        // celle qu'on corrige ici, par l'outil.
        setEditingReleve(OWNER, this.current.id);

        const m = this.current;
        if (m.points.length === 0) {
            this.updateDetail();
            return;
        }

        const screenPoints = m.points.map(p => worldToScreen(camera, p));
        if (screenPoints.some(s => s.behind)) {
            this.updateDetail();
            return;
        }

        if (m.mode === 'angle') {
            this.renderAngle(ctx, m, screenPoints);
        } else if (m.points.length >= 2) {
            ctx.strokeStyle = ACCENT_COLOR;
            ctx.lineWidth = 2;
            ctx.beginPath();
            screenPoints.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
            ctx.stroke();
            for (let i = 1; i < m.points.length; i++) {
                drawEdgeLabel(ctx, m.points[i - 1], m.points[i], screenPoints[i - 1], screenPoints[i]);
            }
        }

        // Tracé commencé : le trait suit le point visé (accroché, contraint),
        // avec sa longueur ; à défaut, la souris.
        if (this.measureState === 'tracing' && m.mode === 'line') {
            const last = m.points[m.points.length - 1];
            const sl = screenPoints[screenPoints.length - 1];
            const preview = this.pointerHandler.preview;
            const ps = preview ? worldToScreen(camera, preview.position) : null;
            const target = ps && !ps.behind ? ps : { x: this.pointerHandler.mouseX, y: this.pointerHandler.mouseY };
            ctx.strokeStyle = ACCENT_COLOR;
            ctx.lineWidth = 1.5;
            ctx.setLineDash([5, 5]);
            ctx.beginPath();
            ctx.moveTo(sl.x, sl.y);
            ctx.lineTo(target.x, target.y);
            ctx.stroke();
            ctx.setLineDash([]);
            if (preview && ps && !ps.behind && preview.snap !== 'point') {
                const suffix = preview.constraint ? this.ctx.say(`aim.${preview.constraint}`) : undefined;
                drawEdgeLabel(ctx, last, preview.position, sl, ps, suffix);
            }
        }

        const selIdx = this.pointerHandler.selectedIndex;
        for (let i = 0; i < screenPoints.length; i++) {
            const sp = screenPoints[i];
            const isSelected = this.measureState === 'complete' && i === selIdx;
            const pinRadius = isSelected ? 8 : 6;
            ctx.beginPath();
            ctx.arc(sp.x, sp.y, pinRadius, 0, Math.PI * 2);
            ctx.fillStyle = isSelected ? '#FFFFFF' : ACCENT_COLOR;
            ctx.fill();
            ctx.strokeStyle = isSelected ? ACCENT_COLOR : '#FFFFFF';
            ctx.lineWidth = 2;
            ctx.stroke();
        }

        if (this.measureState === 'complete' && m.mode !== 'angle' && selIdx >= 0 && selIdx < m.points.length) {
            this.pointerHandler.renderGizmo(ctx, camera, m.points[selIdx]);
            this.drawCoordTooltip(ctx, screenPoints[selIdx], m.points[selIdx], selIdx + 1);
        }

        this.updateDetail();
    }

    // Angle : un trait court le long de chaque surface visée, et la valeur
    // entre les deux points.
    private renderAngle(ctx: CanvasRenderingContext2D, m: Measure, s: { x: number, y: number }[]) {
        if (m.points.length < 2) return;
        ctx.strokeStyle = ACCENT_COLOR;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(s[0].x, s[0].y);
        ctx.lineTo(s[1].x, s[1].y);
        ctx.stroke();
        ctx.setLineDash([]);
        const a = this.angleOf(m);
        if (a === null) return;
        const mid = this.labelAnchor(s);
        const text = `${num(a, 1)}°${isSquare(a) ? ` · ${this.ctx.say('measure.square-short')}` : ''}`;
        ctx.font = '13px Arial';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const w = ctx.measureText(text).width;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
        ctx.beginPath();
        ctx.roundRect(mid.x - w / 2 - 6, mid.y - 10, w + 12, 20, 4);
        ctx.fill();
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(text, mid.x, mid.y);
    }

    private labelAnchor(s: { x: number, y: number }[]) {
        if (s.length === 2) return { x: (s[0].x + s[1].x) / 2, y: (s[0].y + s[1].y) / 2 };
        const i = Math.floor((s.length - 1) / 2);
        return { x: (s[i].x + s[i + 1].x) / 2, y: (s[i].y + s[i + 1].y) / 2 };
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
