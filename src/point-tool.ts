// ARTLIGHT (TKT-225)
//
// Outil « Point XYZ » : chaque clic pose un point numéroté (P1, P2…) et affiche
// ses coordonnées. Les points se déplacent (glisser, gizmo) et se suppriment.
// Un panneau les liste ; un clic sur une ligne copie « X;Y;Z », un bouton
// copie tous les points, une ligne par point.
//
// Aucun mapping d'axes ici : tout passe par CoordinateSystem et les fonctions
// de formatage de coordinates.ts (voir la spec « Coordonnées et repères »).
//
// TKT-226 : le panneau règle aussi le zéro utilisateur. « Définir le zéro »
// et « Orienter X » font du clic suivant sur le modèle un point de référence
// au lieu d'un nouveau point ; les coordonnées réelles du zéro se saisissent
// sous ces boutons.
//
// TKT-227 : sur une scène géoréférencée, le panneau affiche ce que représente H
// et, pour une scène en UTM, propose de basculer en Lambert-93.
//
// TKT-231 : si H est ellipsoïdale, une 2e bascule affiche l'altitude NGF.
//
// Outils v2, lot C : chaque point est un relevé du carnet (P1, P2…, numéros
// jamais réattribués dans la visite). La liste de l'outil est celle des
// points du carnet faits sur cet appareil ; l'outil les dessine avec leurs
// coordonnées tant qu'il est ouvert, le calque des relevés ensuite.

import { Vec3 } from 'playcanvas';

import { coordsForClipboard, formatCoordsInline } from './coordinates';
import type { HeightChoice, Projection, Triple } from './coordinates';
import { localize } from './localization';
import { ToolPointerHandler } from './tool-pointer-handler';
import { worldToScreen, copyTable, ACCENT_COLOR } from './tool-utils';
import { getToolContext } from './tools/context';
import type { ToolContext } from './tools/context';
import { setEditingReleve } from './tools/overlay';
import { titreDe } from './tools/releves-model';
import type { RelevePoint } from './tools/releves-model';
import { enregistrerOuverture } from './tools/releves-router';
import { toTriple, toVec3, vueCourante } from './tools/releves-ui';
import type { Global } from './types';

type XyzPoint = {
    id: string;
    label: string;
    pos: Vec3;
};

// Effet du prochain clic sur le modèle.
type PickMode = 'point' | 'zero' | 'axis';

type PanelRow = {
    row: HTMLDivElement;
    coords: HTMLSpanElement;
};

// Durée du retour « Copié ».
const COPIED_FEEDBACK_MS = 2500;

const OWNER = 'pointMode';

// L'état de l'outil vit dans le carnet : sa photographie ne porte rien
// d'autre (le carnet est photographié à côté, voir ToolContext.capture).
type Snapshot = null;

const LABEL_FONT = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

class PointTool {
    private global: Global;

    private pointerHandler: ToolPointerHandler;

    // Points du carnet faits sur cet appareil, dans l'ordre de création. Les
    // numéros ne sont jamais réattribués : supprimer P2 laisse P3 en P3,
    // pour ne pas fausser un relevé déjà noté.
    private points: XyzPoint[] = [];

    private offStore: (() => void) | null = null;

    private overlay: HTMLDivElement | null = null;

    private drawCanvas: HTMLCanvasElement | null = null;

    private updateHandler: ((dt: number) => void) | null = null;

    private keyHandler: ((e: KeyboardEvent) => void) | null = null;

    private panel: HTMLElement | null = null;

    private active = false;

    private listEl: HTMLDivElement | null = null;

    private emptyEl: HTMLDivElement | null = null;


    private rows: PanelRow[] = [];


    private pickMode: PickMode = 'point';

    private frameEl: HTMLSpanElement | null = null;

    private zeroButton: HTMLButtonElement | null = null;

    private axisButton: HTMLButtonElement | null = null;

    private clearZeroButton: HTMLButtonElement | null = null;

    private pickHintEl: HTMLDivElement | null = null;

    private knownEl: HTMLDivElement | null = null;

    private knownInputs: HTMLInputElement[] = [];

    private projectionEl: HTMLDivElement | null = null;

    private projectionButtons: { value: Projection, button: HTMLButtonElement }[] = [];

    private heightChoiceEl: HTMLDivElement | null = null;

    private heightButtons: { value: HeightChoice, button: HTMLButtonElement }[] = [];

    private heightEl: HTMLDivElement | null = null;

    private noteEl: HTMLDivElement | null = null;

    private coordsHandler = () => this.refreshZero();

    constructor(global: Global) {
        enregistrerOuverture(OWNER, r => r.type === 'point' && this.openReleve(r));
        this.global = global;
        this.pointerHandler = new ToolPointerHandler(global, {
            owner: OWNER,
            onCanvasClick: pos => this.handleClick(pos),
            // En sélection du zéro, un clic sur un point existant vise le
            // modèle dessous au lieu de saisir le point.
            getDraggablePoints: () => (this.pickMode === 'point' ? this.points.map(p => p.pos) : []),
            dragOnSurface: () => true,
            // Le « tracé en cours » de cet outil est la visée du zéro ou de
            // l'axe : clic droit et Échap l'annulent.
            isTracing: () => this.pickMode !== 'point',
            removeLastPoint: () => this.setPickMode('point'),
            abandonTracing: () => this.setPickMode('point'),
            snapshot: () => this.snapshot(),
            restore: () => this.restore(),
            clickLabel: () => this.ctx.say('history.point-added')
        });
    }

    private get ctx(): ToolContext {
        return getToolContext();
    }

    // ── Historique ──

    private snapshot(): Snapshot {
        this.sync();
        return null;
    }

    private restore() {
        this.pointerHandler.reset();
        this.reload();
    }

    // ── Carnet ──

    // Relit les points du carnet (après un geste, un effacement dans le
    // carnet, un rechargement).
    private reload() {
        this.points = this.ctx.releves.mine()
        .filter((r): r is RelevePoint => r.type === 'point')
        .map(r => ({ id: r.id, label: titreDe(r), pos: toVec3(r.position) }));
        if (this.pointerHandler.selectedIndex >= this.points.length) this.pointerHandler.selectedIndex = -1;
        this.rebuildList();
        this.global.app.renderNextFrame = true;
    }

    // Écrit dans le carnet les positions corrigées (glisser, gizmo).
    private sync() {
        const store = this.ctx.releves;
        for (const p of this.points) {
            const r = store.get(p.id);
            if (r?.type !== 'point') continue;
            const pos = toTriple(p.pos);
            if (pos.every((v, i) => Math.abs(v - r.position[i]) < 1e-7)) continue;
            store.upsert({ id: r.id, type: 'point', position: pos, vue: r.vue });
        }
    }

    // Sélectionne un point du carnet (ouvert depuis le panneau « Relevés »).
    openReleve(r: RelevePoint) {
        const index = this.points.findIndex(p => p.id === r.id);
        if (index >= 0) this.pointerHandler.selectedIndex = index;
        this.global.app.renderNextFrame = true;
    }

    private updateHint() {
        if (!this.active) return;
        const ctx = this.ctx;
        if (this.pickMode !== 'point') {
            ctx.hint.set(OWNER, {
                text: ctx.say(this.pickMode === 'zero' ? 'zero.pick-zero' : 'zero.pick-axis'),
                keys: [{ key: ctx.say('keys.esc'), label: ctx.say('keys.cancel') }]
            });
        } else if (this.points.length === 0) {
            ctx.hint.set(OWNER, { text: ctx.say('point.hint.first') });
        } else {
            ctx.hint.set(OWNER, {
                text: ctx.say('point.hint.more'),
                keys: [{ key: ctx.say('keys.delete'), label: ctx.say('keys.delete-point') }, { key: 'Ctrl Z', label: ctx.say('keys.undo') }]
            });
        }
    }

    activate() {
        const { app } = this.global;

        // Calque purement visuel (pointer-events: none), le panneau excepté
        this.overlay = document.createElement('div');
        this.overlay.id = 'pointOverlay';
        const ui = document.querySelector('#ui');
        ui.insertBefore(this.overlay, ui.firstChild);

        this.drawCanvas = document.createElement('canvas');
        this.drawCanvas.style.cssText = 'position:fixed;top:0;left:0;pointer-events:none;';
        this.overlay.appendChild(this.drawCanvas);

        this.active = true;
        this.offStore = this.ctx.releves.on((change) => {
            if (change.kind !== 'select') this.reload();
        });
        this.reload();
        this.showPanel();
        this.pointerHandler.activate();
        this.updateHint();
        this.global.events.on('coords:changed', this.coordsHandler);

        this.keyHandler = (event: KeyboardEvent) => {
            if (event.key !== 'Delete' && event.key !== 'Backspace') return;
            const target = event.target as HTMLElement | null;
            if (target?.closest?.('input, textarea, [contenteditable]')) return;
            const selected = this.pointerHandler.selectedIndex;
            if (selected >= 0 && selected < this.points.length) {
                event.preventDefault();
                this.deleteTracked(selected);
            }
        };
        document.addEventListener('keydown', this.keyHandler);

        this.updateHandler = () => {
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

        this.active = false;
        this.sync();
        this.offStore?.();
        this.offStore = null;
        setEditingReleve(OWNER, null);
        this.pointerHandler.deactivate();
        this.global.events.off('coords:changed', this.coordsHandler);
        this.pickMode = 'point';

        this.removePanel();
        this.ctx.hint.clear(OWNER);

        if (this.overlay) {
            this.overlay.remove();
            this.overlay = null;
        }

        this.drawCanvas = null;
        // Les points restent dans le carnet, dessinés par son calque.
    }

    destroy() {
        this.deactivate();
        this.pointerHandler.destroy();
    }

    private handleClick(pos: Vec3) {
        const { coords } = this.global;

        if (this.pickMode === 'zero') {
            coords.setZero(pos);
            this.setPickMode('point');
            this.showStatus(localize('artlight.zero.set'));
            return;
        }

        if (this.pickMode === 'axis') {
            const ok = coords.orientX(pos);
            this.setPickMode('point');
            this.showStatus(localize(ok ? 'artlight.zero.axis-set' : 'artlight.zero.axis-vertical'));
            return;
        }

        // Comme l'outil Mesure : un clic sur un point le sélectionne (géré par
        // ToolPointerHandler) ; un clic ailleurs désélectionne d'abord.
        if (this.pointerHandler.selectedIndex >= 0) {
            this.pointerHandler.selectedIndex = -1;
            return;
        }

        const position = toTriple(pos);
        this.ctx.releves.upsert({ type: 'point', position, vue: vueCourante(this.global, position) });
        if (this.points.length === 1) this.ctx.shell.suggest('half');
    }

    private deletePoint(index: number) {
        const point = this.points[index];
        this.pointerHandler.reset();
        if (point) this.ctx.releves.remove(point.id);
    }

    private deleteTracked(index: number) {
        const label = this.points[index]?.label;
        if (!label) return;
        this.pointerHandler.track(this.ctx.say('history.point-deleted', { name: label }), () => this.deletePoint(index));
    }

    private clearAll() {
        this.pointerHandler.reset();
        for (const p of this.points.slice()) this.ctx.releves.remove(p.id);
    }

    private clearFromButton() {
        const ctx = this.ctx;
        const done = this.pointerHandler.track(ctx.say('history.points-cleared'), () => this.clearAll());
        if (done) ctx.toast.show(ctx.say('point.cleared'), { label: ctx.say('history.undo'), onClick: () => ctx.undo() });
    }

    // Coordonnées affichées : repère source, ou relatives au zéro.
    private coordsOf(point: XyzPoint) {
        return this.global.coords.toDisplay(point.pos);
    }

    // ── Rendu canvas ──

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

        // Le panneau suit les déplacements. Mis à jour à chaque image, et pas
        // seulement pendant le glisser : le dernier mouvement avant le relâcher
        // peut ne pas avoir eu d'image à lui.
        this.updateRowValues();

        // Les points de l'appareil sont dessinés ici, avec leurs coordonnées.
        setEditingReleve(OWNER, this.points.map(p => p.id));
        if (this.points.length === 0) return;

        const camera = this.global.camera;
        const selected = this.pointerHandler.selectedIndex;
        const { frameName: frame, axisNames: axes } = this.global.coords;

        for (let i = 0; i < this.points.length; i++) {
            const point = this.points[i];
            const sp = worldToScreen(camera, point.pos);
            if (sp.behind) continue;

            const isSelected = i === selected;
            ctx.beginPath();
            ctx.arc(sp.x, sp.y, isSelected ? 8 : 6, 0, Math.PI * 2);
            ctx.fillStyle = isSelected ? '#FFFFFF' : ACCENT_COLOR;
            ctx.fill();
            ctx.strokeStyle = isSelected ? ACCENT_COLOR : '#FFFFFF';
            ctx.lineWidth = 2;
            ctx.stroke();

            this.drawLabel(ctx, sp, point.label, formatCoordsInline(this.coordsOf(point), frame, axes));
        }

        if (selected >= 0 && selected < this.points.length) {
            this.pointerHandler.renderGizmo(ctx, camera, this.points[selected].pos);
        }
    }

    // Étiquette d'une ligne à droite du point : « P1 » en accent, puis les
    // coordonnées. Bascule à gauche si elle déborde de la fenêtre.
    private drawLabel(ctx: CanvasRenderingContext2D, screen: { x: number; y: number }, name: string, text: string) {
        ctx.font = LABEL_FONT;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';

        const padX = 8;
        const gap = 6;
        const boxH = 22;
        const nameW = ctx.measureText(name).width;
        const textW = ctx.measureText(text).width;
        const boxW = padX * 2 + nameW + gap + textW;

        const offset = 14;
        let x = screen.x + offset;
        if (x + boxW > window.innerWidth - 8) {
            x = screen.x - offset - boxW;
        }
        x = Math.max(8, x);
        const y = Math.min(Math.max(8, screen.y - boxH / 2), window.innerHeight - 8 - boxH);

        ctx.fillStyle = 'rgba(24, 24, 27, 0.92)';
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(x, y, boxW, boxH, 6);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = ACCENT_COLOR;
        ctx.fillText(name, x + padX, y + boxH / 2);
        ctx.fillStyle = '#e4e4e7';
        ctx.fillText(text, x + padX + nameW + gap, y + boxH / 2);
    }

    // ── Panneau ──

    private showPanel() {
        this.removePanel();

        const ctx = this.ctx;
        const body = ctx.shell.open(OWNER, localize('artlight.point.title'));
        body.textContent = '';
        this.panel = body;

        // Le nom du repère s'affiche à côté du titre (refreshZero).
        this.frameEl = document.createElement('span');

        this.panel.appendChild(this.buildProjectionSection());

        this.emptyEl = document.createElement('div');
        this.emptyEl.className = 'tool-note';
        this.emptyEl.textContent = localize('artlight.point.empty');
        this.panel.appendChild(this.emptyEl);

        this.listEl = document.createElement('div');
        this.listEl.className = 'point-list';
        this.panel.appendChild(this.listEl);

        this.panel.appendChild(this.buildZeroSection());

        this.noteEl = document.createElement('div');
        this.noteEl.className = 'tool-note';
        this.panel.appendChild(this.noteEl);

        this.refreshZero();
        this.rebuildList();
    }

    private updateActions() {
        if (!this.panel) return;
        const ctx = this.ctx;
        const none = this.points.length === 0;
        ctx.shell.setActions(OWNER, [
            {
                label: localize('artlight.point.copy-all'),
                onClick: () => this.copy(this.points.map(p => coordsForClipboard(this.coordsOf(p)))),
                disabled: none,
                primary: !none
            },
            { label: ctx.say('shell.clear'), onClick: () => this.clearFromButton(), disabled: none }
        ]);
    }

    // ── Système géoréférencé (TKT-227) ──

    private buildProjectionSection() {
        const { coords } = this.global;
        const section = document.createElement('div');
        section.className = 'point-geo';

        // Choix du système (UTM, Lambert-93, zone CC), seulement si une
        // conversion est possible.
        this.projectionEl = document.createElement('div');
        this.projectionEl.className = 'point-projection';
        this.projectionEl.setAttribute('role', 'group');
        this.projectionEl.setAttribute('aria-label', localize('artlight.coords.system'));
        this.projectionButtons = coords.projectionChoices.map(({ value, name }) => {
            const button = document.createElement('button');
            button.className = 'point-zero-button';
            button.textContent = name;
            button.addEventListener('click', () => {
                coords.projection = value;
            });
            this.projectionEl.appendChild(button);
            return { value, button };
        });
        section.appendChild(this.projectionEl);

        // Bascule H ellipsoïdale ↔ altitude NGF, seulement si H est ellipsoïdale.
        this.heightChoiceEl = document.createElement('div');
        this.heightChoiceEl.className = 'point-projection';
        this.heightChoiceEl.setAttribute('role', 'group');
        this.heightChoiceEl.setAttribute('aria-label', localize('artlight.coords.height-system'));
        const heights: [HeightChoice, string][] = [
            ['ellipsoid', localize('artlight.coords.height-choice-ellipsoid')],
            ['ngf', localize('artlight.coords.height-choice-ngf')]
        ];
        this.heightButtons = heights.map(([value, label]) => {
            const button = document.createElement('button');
            button.className = 'point-zero-button';
            button.textContent = label;
            button.addEventListener('click', () => {
                coords.height = value;
            });
            this.heightChoiceEl.appendChild(button);
            return { value, button };
        });
        section.appendChild(this.heightChoiceEl);

        this.heightEl = document.createElement('div');
        this.heightEl.className = 'point-height';
        section.appendChild(this.heightEl);

        return section;
    }

    // ── Zéro (TKT-226) ──

    private buildZeroSection() {
        const section = document.createElement('div');
        section.className = 'point-zero';

        // Titre : ces boutons ne règlent que le zéro, pas les points posés.
        const title = document.createElement('div');
        title.className = 'point-zero-title';
        title.textContent = localize('artlight.zero.section');
        const optional = document.createElement('span');
        optional.className = 'point-zero-optional';
        optional.textContent = localize('artlight.zero.optional');
        title.appendChild(optional);
        section.appendChild(title);

        const actions = document.createElement('div');
        actions.className = 'point-zero-actions';

        const makeButton = (key: string, onClick: () => void) => {
            const button = document.createElement('button');
            button.className = 'point-zero-button';
            button.textContent = localize(key);
            button.addEventListener('click', onClick);
            actions.appendChild(button);
            return button;
        };

        this.zeroButton = makeButton('artlight.zero.define', () => {
            this.setPickMode(this.pickMode === 'zero' ? 'point' : 'zero');
        });
        this.axisButton = makeButton('artlight.zero.orient', () => {
            this.setPickMode(this.pickMode === 'axis' ? 'point' : 'axis');
        });
        this.clearZeroButton = makeButton('artlight.zero.clear', () => {
            this.setPickMode('point');
            this.global.coords.clearZero();
        });
        section.appendChild(actions);

        this.pickHintEl = document.createElement('div');
        this.pickHintEl.className = 'point-zero-hint';
        section.appendChild(this.pickHintEl);

        // Coordonnées réelles du point zéro, 0 par défaut.
        this.knownEl = document.createElement('div');
        this.knownEl.className = 'point-zero-known';
        const knownLabel = document.createElement('span');
        knownLabel.className = 'point-zero-known-label';
        knownLabel.textContent = localize('artlight.zero.known-label');
        this.knownEl.appendChild(knownLabel);
        this.knownInputs = ['X', 'Y', 'Z'].map((axis) => {
            const field = document.createElement('label');
            field.className = 'point-zero-field';
            const name = document.createElement('span');
            name.textContent = axis;
            const input = document.createElement('input');
            input.type = 'text';
            input.inputMode = 'decimal';
            input.spellcheck = false;
            input.setAttribute('aria-label', `${localize('artlight.zero.known-label')} ${axis}`);
            input.addEventListener('change', () => this.applyKnown());
            input.addEventListener('keydown', (event) => {
                event.stopPropagation();
                if (event.key === 'Enter') input.blur();
            });
            field.append(name, input);
            this.knownEl.appendChild(field);
            return input;
        });
        section.appendChild(this.knownEl);

        return section;
    }

    private setPickMode(mode: PickMode) {
        this.pickMode = mode;
        if (mode !== 'point') this.pointerHandler.selectedIndex = -1;
        this.refreshZero();
        this.global.app.renderNextFrame = true;
    }

    // Accepte la virgule comme séparateur décimal. Une valeur illisible est
    // ignorée et le champ reprend la valeur mémorisée.
    private applyKnown() {
        const values = this.knownInputs.map((input) => {
            const text = input.value.trim().replace(/\s/g, '').replace(',', '.');
            return text === '' ? 0 : Number(text);
        });
        if (values.every(Number.isFinite)) {
            this.global.coords.setKnown(values as Triple);
        }
        this.refreshZero();
    }

    private refreshZero() {
        const { coords } = this.global;
        const zero = coords.zero;

        if (this.frameEl) this.frameEl.textContent = coords.frameName;
        if (this.panel) this.ctx.shell.setSummary(OWNER, coords.frameName);

        // Le repère relatif ne dépend pas du système : bascules et note sur H
        // masquées tant qu'un zéro est actif.
        const geo = coords.heightRef !== null && !zero;
        this.projectionEl?.classList.toggle('hidden', !geo || coords.projectionChoices.length === 0);
        this.projectionButtons.forEach(({ value, button }) => {
            const active = coords.projection === value;
            button.classList.toggle('active', active);
            button.setAttribute('aria-pressed', String(active));
        });
        this.heightChoiceEl?.classList.toggle('hidden', !geo || !coords.canConvertHeight);
        this.heightButtons.forEach(({ value, button }) => {
            const active = coords.height === value;
            button.classList.toggle('active', active);
            button.setAttribute('aria-pressed', String(active));
        });
        if (this.heightEl) {
            this.heightEl.textContent = geo ? localize(`artlight.coords.height-${coords.heightStatus}`) : '';
            this.heightEl.parentElement?.classList.toggle('hidden', !geo);
        }

        const axes = coords.axisNames.join(';');
        if (this.noteEl) this.noteEl.textContent = localize('artlight.point.help').replace('{axes}', axes);
        this.rows.forEach(({ row }) => {
            row.title = localize('artlight.point.copy-hint').replace('{axes}', axes);
        });

        this.zeroButton?.classList.toggle('active', this.pickMode === 'zero');
        this.axisButton?.classList.toggle('active', this.pickMode === 'axis');
        if (this.axisButton) this.axisButton.disabled = !zero;
        if (this.clearZeroButton) this.clearZeroButton.disabled = !zero;

        if (this.pickHintEl) {
            const hint = this.pickMode === 'zero' ? 'artlight.zero.pick-zero' :
                this.pickMode === 'axis' ? 'artlight.zero.pick-axis' : '';
            this.pickHintEl.textContent = hint ? localize(hint) : '';
            this.pickHintEl.classList.toggle('hidden', !hint);
        }

        this.knownEl?.classList.toggle('hidden', !zero);
        if (zero) {
            const values = coordsForClipboard(zero.known);
            this.knownInputs.forEach((input, i) => {
                if (document.activeElement !== input) input.value = values[i];
            });
        }

        this.updateRowValues();
        this.updateHint();
    }

    private rebuildList() {
        if (!this.listEl) return;

        this.listEl.replaceChildren();
        this.rows = this.points.map((point, index) => {
            const row = document.createElement('div');
            row.className = 'point-row';
            row.setAttribute('role', 'button');
            row.tabIndex = 0;
            row.title = localize('artlight.point.copy-hint').replace('{axes}', this.global.coords.axisNames.join(';'));

            const name = document.createElement('span');
            name.className = 'point-name';
            name.textContent = point.label;

            const coords = document.createElement('span');
            coords.className = 'point-coords';

            const del = document.createElement('button');
            del.className = 'point-delete';
            del.textContent = '×';
            del.title = localize('artlight.point.delete');
            del.setAttribute('aria-label', `${localize('artlight.point.delete')} ${point.label}`);
            del.addEventListener('click', (event) => {
                event.stopPropagation();
                this.deleteTracked(index);
            });

            const copyRow = () => {
                this.copy([coordsForClipboard(this.coordsOf(point))], point.label);
            };
            row.addEventListener('click', copyRow);
            row.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    copyRow();
                }
            });

            row.append(name, coords, del);
            this.listEl.appendChild(row);
            return { row, coords };
        });

        this.emptyEl?.classList.toggle('hidden', this.points.length > 0);
        this.updateActions();
        this.updateRowValues();
        this.updateHint();
    }

    private updateRowValues() {
        for (let i = 0; i < this.rows.length && i < this.points.length; i++) {
            const text = formatCoordsInline(this.coordsOf(this.points[i]), undefined, this.global.coords.axisNames);
            const el = this.rows[i].coords;
            if (el.textContent !== text) el.textContent = text;
        }
    }

    private copy(values: string[][], label?: string) {
        if (values.length === 0) return;
        copyTable(values).then((ok) => {
            let message = localize('artlight.point.copy-failed');
            if (ok) {
                message = label ?
                    localize('artlight.point.copied-one').replace('{label}', label) :
                    localize('artlight.point.copied-all');
            }
            this.showStatus(message);
        });
    }

    private showStatus(message: string) {
        this.ctx.hint.flash(message, COPIED_FEEDBACK_MS);
    }

    private removePanel() {
        if (this.panel) {
            this.ctx.shell.close(OWNER);
            this.panel = null;
        }
        this.listEl = null;
        this.emptyEl = null;
        this.rows = [];
        this.frameEl = null;
        this.zeroButton = null;
        this.axisButton = null;
        this.clearZeroButton = null;
        this.pickHintEl = null;
        this.knownEl = null;
        this.knownInputs = [];
        this.projectionEl = null;
        this.projectionButtons = [];
        this.heightChoiceEl = null;
        this.heightButtons = [];
        this.heightEl = null;
        this.noteEl = null;
    }
}

export { PointTool };
