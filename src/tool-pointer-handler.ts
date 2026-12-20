import { Vec3 } from 'playcanvas';
import type { Entity } from 'playcanvas';

import { TAP_EPSILON } from './input/shared';
import { Picker } from './picker';
import { closeTools, findPointNear, worldToScreen } from './tool-utils';
import { Aim, aimSettings, setLoupe } from './tools/aim';
import type { AimRequest, AimResult } from './tools/aim';
import { getToolContext } from './tools/context';
import type { Capture, ToolMode } from './tools/context';
import { TranslateGizmo } from './translate-gizmo';
import type { GizmoAxis } from './translate-gizmo';
import type { Global } from './types';

// ARTLIGHT (outils v2, lot A) : un outil dit s'il a un tracé en cours (clic
// droit court : retirer son dernier point ; Échap : l'abandonner), et donne
// une photographie de son état pour l'historique commun (Ctrl+Z).
//
// Lot B : le point posé est un point visé (aim.ts) : accroché à un point
// déjà posé, un angle, une arête, ou contraint par Maj. `getSnapPoints` dit
// les sommets visibles auxquels s'accrocher, `getAnchor` le point précédent.
export interface ToolPointerCallbacks {
    owner: ToolMode;
    onCanvasClick(pos: Vec3, clientX: number, clientY: number, aim?: AimResult): void;
    getDraggablePoints(): Vec3[];
    getSnapPoints?(): Vec3[];
    getAnchor?(): Vec3 | null;
    // L'outil attend un point (loupe et accrochage au survol) ; vrai par défaut.
    wantsPoint?(): boolean;
    // Seulement la surface et sa normale (mesure d'angle).
    surfaceOnly?(): boolean;
    // Les sommets glissés se reposent sur la surface (mesure, surface,
    // planéité, point). Sans lui, ils glissent dans le plan face à la caméra
    // (poignées de la boîte de cubature et de la coupe).
    dragOnSurface?(): boolean;
    // Un sommet glissé a été reposé sur la surface.
    onPointDragged?(index: number, aim: AimResult): void;
    isTracing(): boolean;
    removeLastPoint(): void;
    abandonTracing(): void;
    // Lot D : fermer le tracé en cours (zone) par Entrée ou un double-clic.
    // Absent : ni l'un ni l'autre ne ferment rien.
    closeTracing?(): void;
    closeLabel?(): string;
    snapshot(): unknown;
    restore(state: unknown): void;
    // Nom du geste d'un clic dans la scène (« Point posé » par défaut).
    clickLabel?(): string;
    // Maquette sur la visite (lot A) : un clic que l'outil prend lui-même
    // (un élément de la maquette visé), avant de chercher un point du relevé.
    // Vrai : le clic est pris, aucun point n'est posé.
    onCanvasTap?(clientX: number, clientY: number): boolean;
}

// Double-clic (ou double appui) qui ferme une zone : deux clics à moins de
// 400 ms et 8 px l'un de l'autre.
const DOUBLE_CLICK_MS = 400;
const DOUBLE_CLICK_PX = 8;

// Fenêtre pendant laquelle un Échap est attribué à la sortie de capture souris.
const ESCAPE_AFTER_LOCK_EXIT_MS = 300;

// ARTLIGHT (TKT-242) : un menu ou un panneau de l'interface ouvert prend
// l'Échap (ui.ts le referme) ; l'outil ignore cet appui-là.
const uiPopupOpen = () => !!document.querySelector(
    '#buttonsContainer .subBar:not(.hidden), #settingsPanel:not(.hidden), #infoPanel:not(.hidden)'
);

// Interface posée sur la scène : un clic dessus n'est pas un clic dans la
// scène. La barre est visée par ses groupes de boutons et ses menus, pas en
// entier : son espace vide laisse encore poser un point. La barre des outils
// (#toolDock, lot A) en fait partie : sans elle, recliquer un outil ou
// appuyer sur Aide posait aussi un point, ou déplaçait la coupe, sous le
// bouton (retour de Maxime du 19/12/2026).
const UI_SELECTOR = [
    '#controlsWrap .buttonGroup', '#controlsWrap .subBar', '#toolDock', '#timelineContainer',
    '#minimap', '#equipementsPanel', '.tool-panel', '.tool-hint', '#toolShell', '#toolToast',
    '#phoneTop', '#sectionPanel', '#sectionFolder',
    '#volumePanel', '#measurePanel', '#pointPanel', '#settingsPanel', '#infoPanelContent',
    '#maquetteRideau .maquette-rideau-poignee'
].join(', ');

// Prise d'un sommet ou d'une poignée : 20 px à la souris, 22 px au doigt
// (rayons au carré).
const GRAB_RADIUS_SQ_MOUSE = 400;
const GRAB_RADIUS_SQ_TOUCH = 484;

// Appui long du doigt : au bout de 250 ms sans bouger, la loupe apparaît
// au-dessus du doigt (lot B) et montre, grossi, le point sous le doigt ; on
// glisse pour viser, on relâche pour poser.
const AIM_DELAY_MS = 250;
const AIM_MOVE_CANCEL_PX = 10;

// ARTLIGHT (TKT-224) : sans float32 blendable, le picking passe en 16F avec
// une passe d'affinage. On le signale une fois par chargement de page, à la
// première activation d'un outil de mesure, par une consigne passagère.
let lowPrecisionNoticeShown = false;

const showLowPrecisionNotice = () => {
    if (lowPrecisionNoticeShown) return;
    lowPrecisionNoticeShown = true;
    const ctx = getToolContext();
    ctx.hint.flash(ctx.say('low-precision-picking'));
};

class ToolPointerHandler {
    selectedIndex = -1;

    mouseX = 0;

    mouseY = 0;

    get isDragging(): boolean {
        return this.dragIndex >= 0;
    }

    private global: Global;

    private picker: Picker;

    private callbacks: ToolPointerCallbacks;

    private gizmo = new TranslateGizmo();

    private activeAxis: GizmoAxis = null;

    private hoverAxis: GizmoAxis = null;

    private dragOrigin = new Vec3();

    private dragGrabOffset = new Vec3();

    private dragAxisGrabOffset = new Vec3();

    private dragIndex = -1;

    // Sommet lâché dont le dernier pointage de surface est encore en route.
    private settleIndex = -1;

    // Un pointage de surface attend l'image suivante.
    private dragPickScheduled = false;

    private dragPlaneNormal = new Vec3();

    private dragPlanePoint = new Vec3();

    private downX = 0;

    private downY = 0;

    private isDown = false;

    private downOnCanvas = false;

    private rightDownX = 0;

    private rightDownY = 0;

    private rightIsDown = false;

    // Photographie de l'outil au début d'un glisser, pour l'historique.
    private dragBefore: Capture<unknown> | null = null;

    // Appui long du doigt (voir AIM_DELAY_MS).
    private aimTimer: ReturnType<typeof setTimeout> | null = null;

    private aiming = false;

    private aimPointerId = -1;

    private aimX = 0;

    private aimY = 0;

    private touches = new Set<number>();

    // Lot B : visée, touches Maj et Alt, glisser le long de la surface.
    private aim: Aim;

    private shift = false;

    private alt = false;

    private dragScreenOffset = { x: 0, y: 0 };

    private dragPickBusy = false;

    private dragPickPending: { x: number, y: number } | null = null;

    private dragAlongPlane = false;

    private _onModifierKey: ((e: KeyboardEvent) => void) | null = null;

    private _onAimMove: ((e: PointerEvent) => void) | null = null;

    private _onPointerCancel: ((e: PointerEvent) => void) | null = null;

    private _onDocumentPointerDown: ((e: PointerEvent) => void) | null = null;

    private _onDocumentPointerMove: ((e: PointerEvent) => void) | null = null;

    private _onDocumentPointerUp: ((e: PointerEvent) => void) | null = null;

    private _onCanvasContextMenu: ((e: Event) => void) | null = null;

    private _keyHandler: ((e: KeyboardEvent) => void) | null = null;

    private _onPointerLockChange: (() => void) | null = null;

    private _pointerLockExitTime = -Infinity;

    // Lot D : dernier clic posé (double-clic) et pointage encore en route.
    private lastClick = { t: -Infinity, x: 0, y: 0 };

    private pendingPick: Promise<void> = Promise.resolve();

    // Change à chaque fermeture de l'outil : le picking est asynchrone, et sa
    // réponse peut arriver une fois l'outil fermé.
    private session = 0;

    private _savedCursor = '';

    constructor(global: Global, callbacks: ToolPointerCallbacks) {
        this.global = global;
        this.picker = new Picker(global.app, global.camera);
        this.callbacks = callbacks;
        this.aim = new Aim(global, this.picker);
    }

    // Point visé au repos du pointeur (aperçu du tracé), ou null.
    get preview(): AimResult | null {
        return this.aim.preview;
    }

    private aimRequest(clientX: number, clientY: number, touch: boolean, excludeIndex?: number): AimRequest {
        const cb = this.callbacks;
        return {
            clientX,
            clientY,
            touch,
            snapPoints: cb.getSnapPoints?.() ?? cb.getDraggablePoints(),
            anchor: cb.getAnchor?.() ?? null,
            shift: this.shift,
            alt: this.alt,
            surfaceOnly: cb.surfaceOnly?.() ?? false,
            excludeIndex
        };
    }

    private say = (key: string) => getToolContext().say(key);

    private overUi(event: PointerEvent): boolean {
        const appCanvas = this.global.app.graphicsDevice.canvas as HTMLCanvasElement;
        const rect = appCanvas.getBoundingClientRect();
        const overCanvas = event.clientX >= rect.left && event.clientX <= rect.right &&
                           event.clientY >= rect.top && event.clientY <= rect.bottom;
        return !overCanvas || (event.target !== appCanvas && !!(event.target as HTMLElement)?.closest?.(UI_SELECTOR));
    }

    // Survol : loupe et repère d'accrochage tant que l'outil attend un point
    // et que la vue ne tourne pas.
    private hoverAt(clientX: number, clientY: number) {
        if (this.callbacks.wantsPoint?.() === false) {
            this.aim.hideHover();
            return;
        }
        this.aim.hover(this.aimRequest(clientX, clientY, false), this.say);
    }

    // Geste suivi par l'historique commun : photographie avant, geste,
    // photographie après ; rien n'est empilé si rien n'a changé.
    track(label: string, mutate: () => void): boolean {
        const { owner, snapshot, restore } = this.callbacks;
        return getToolContext().track(owner, label, () => snapshot(), s => restore(s), mutate);
    }

    renderGizmo(ctx: CanvasRenderingContext2D, camera: Entity, worldPos: Vec3) {
        this.gizmo.render(ctx, camera, worldPos, this.activeAxis, this.hoverAxis);
    }

    activate() {
        const { app, events } = this.global;
        const appCanvas = app.graphicsDevice.canvas as HTMLCanvasElement;

        if (!this.picker.highPrecision) {
            showLowPrecisionNotice();
        }

        this._savedCursor = appCanvas.style.cursor;
        appCanvas.style.cursor = 'crosshair';
        document.getElementById('ui')?.style.setProperty('cursor', 'crosshair');

        // Document capture-phase pointerdown.
        // Fires before canvas bubble-phase listeners (PlayCanvas orbit controller).
        // Only intercepts (stopPropagation) when starting a vertex drag.
        this._onDocumentPointerDown = (event: PointerEvent) => {
            // Track right-click start position (for distinguishing click vs drag)
            if (event.button === 2 && event.target === appCanvas) {
                this.rightDownX = event.clientX;
                this.rightDownY = event.clientY;
                this.rightIsDown = true;
                return;
            }

            if (event.pointerType === 'touch') this.touches.add(event.pointerId);
            // Un second doigt annule la visée : c'est un zoom ou un déplacement.
            if (this.touches.size > 1) this.cancelAim();

            if (event.button !== 0) return;
            this.shift = event.shiftKey;
            this.alt = event.altKey;

            // Accept clicks on the canvas or on transparent overlays above it
            const rect = appCanvas.getBoundingClientRect();
            const overCanvas = event.clientX >= rect.left && event.clientX <= rect.right &&
                               event.clientY >= rect.top && event.clientY <= rect.bottom;
            if (!overCanvas || (event.target !== appCanvas && (event.target as HTMLElement)?.closest?.(UI_SELECTOR))) {
                this.downOnCanvas = false;
                return;
            }

            this.downX = event.clientX;
            this.downY = event.clientY;
            this.isDown = true;
            this.downOnCanvas = true;
            events.fire('inputEvent', 'interact');

            const points = this.callbacks.getDraggablePoints();

            // Check gizmo axis hit first when a point is selected
            if (this.selectedIndex >= 0 && this.selectedIndex < points.length) {
                const hitAxis = this.gizmo.hitTest(this.global.camera, points[this.selectedIndex], event.clientX, event.clientY);
                if (hitAxis) {
                    this.startAxisDrag(points, this.selectedIndex, hitAxis, event.clientX, event.clientY);
                    event.stopPropagation();
                    return;
                }
            }

            if (points.length > 0) {
                const hitIdx = findPointNear(this.global.camera, points, event.clientX, event.clientY, this.grabRadius(event));
                if (hitIdx !== -1) {
                    this.startDrag(points, hitIdx, event.clientX, event.clientY);
                    event.stopPropagation();
                    return;
                }
            }

            if (event.pointerType === 'touch' && this.touches.size === 1) this.armAim(event);
        };
        document.addEventListener('pointerdown', this._onDocumentPointerDown, true);

        this._onDocumentPointerMove = (event: PointerEvent) => {
            this.mouseX = event.clientX;
            this.mouseY = event.clientY;
            this.shift = event.shiftKey;
            this.alt = event.altKey;

            // Loupe et accrochage au survol de la souris ; cachés quand la
            // vue tourne (bouton enfoncé) ou au-dessus de l'interface.
            if (event.pointerType !== 'touch' && this.dragIndex < 0) {
                const moved = this.isDown && Math.abs(event.clientX - this.downX) + Math.abs(event.clientY - this.downY) >= TAP_EPSILON;
                if (event.buttons !== 0 && (moved || !this.isDown)) this.aim.hideHover();
                else if (event.buttons === 0 && !this.overUi(event)) this.hoverAt(event.clientX, event.clientY);
                else if (event.buttons === 0) this.aim.hideHover();
            }

            if (this.dragIndex >= 0) {
                const points = this.callbacks.getDraggablePoints();
                if (this.activeAxis) {
                    this.updateAxisDrag(points, event.clientX, event.clientY);
                } else {
                    this.updateDrag(points, event.clientX, event.clientY);
                }
                appCanvas.style.cursor = 'grabbing';
            } else {
                const points = this.callbacks.getDraggablePoints();

                // Check gizmo hover first
                if (this.selectedIndex >= 0 && this.selectedIndex < points.length) {
                    const hitAxis = this.gizmo.hitTest(this.global.camera, points[this.selectedIndex], event.clientX, event.clientY);
                    if (hitAxis) {
                        this.hoverAxis = hitAxis;
                        appCanvas.style.cursor = 'grab';
                        return;
                    }
                }
                this.hoverAxis = null;

                if (points.length > 0) {
                    const hitIdx = findPointNear(this.global.camera, points, event.clientX, event.clientY);
                    appCanvas.style.cursor = hitIdx !== -1 ? 'grab' : 'crosshair';
                } else {
                    appCanvas.style.cursor = 'crosshair';
                }
            }
        };
        document.addEventListener('pointermove', this._onDocumentPointerMove);

        this._onDocumentPointerUp = (event: PointerEvent) => {
            this.touches.delete(event.pointerId);

            // ARTLIGHT (outils v2, D3) : un clic droit court retire le dernier
            // point du tracé en cours, et rien d'autre. Sans tracé, il ne fait
            // rien ; glissé, il reste le déplacement de la vue.
            if (event.button === 2 && this.rightIsDown) {
                this.rightIsDown = false;
                const dx = event.clientX - this.rightDownX;
                const dy = event.clientY - this.rightDownY;
                if (dx * dx + dy * dy < 25 && this.callbacks.isTracing()) {
                    this.track(getToolContext().say('history.point-removed'), () => this.callbacks.removeLastPoint());
                }
                return;
            }

            if (event.button !== 0 || !this.isDown) return;
            this.isDown = false;

            // Visée au doigt : le point se pose sous le réticule.
            if (this.aiming && event.pointerId === this.aimPointerId) {
                const x = this.aimX, y = this.aimY;
                this.cancelAim();
                this.pickAt(x, y);
                return;
            }
            this.cancelAim();

            // If we were dragging, just stop the drag
            if (this.dragIndex >= 0) {
                this.stopDrag();
                const points = this.callbacks.getDraggablePoints();
                if (points.length > 0) {
                    const hitIdx = findPointNear(this.global.camera, points, event.clientX, event.clientY);
                    appCanvas.style.cursor = hitIdx !== -1 ? 'grab' : 'crosshair';
                } else {
                    appCanvas.style.cursor = 'crosshair';
                }
                return;
            }

            if (!this.downOnCanvas) return;

            // Ignore camera-orbit drags. ARTLIGHT: same tolerance as the
            // upstream click navigation (TAP_EPSILON) — the former 5 px made
            // a slightly shaky click (trackpad) silently drop the pick.
            const dx = event.clientX - this.downX;
            const dy = event.clientY - this.downY;
            if (Math.abs(dx) + Math.abs(dy) >= TAP_EPSILON) return;

            events.fire('inputEvent', 'interact');
            if (this.doubleClick(event.clientX, event.clientY)) return;
            this.pickAt(event.clientX, event.clientY);
        };
        document.addEventListener('pointerup', this._onDocumentPointerUp);

        // Pendant la visée, le glisser du doigt déplace le réticule et non la
        // vue : les mouvements sont arrêtés avant la caméra (phase de capture).
        this._onAimMove = (event: PointerEvent) => {
            if (event.pointerId !== this.aimPointerId) return;
            if (this.aimTimer && !this.aiming) {
                const dx = event.clientX - this.downX;
                const dy = event.clientY - this.downY;
                if (dx * dx + dy * dy > AIM_MOVE_CANCEL_PX * AIM_MOVE_CANCEL_PX) this.cancelAim();
                return;
            }
            if (!this.aiming) return;
            event.stopPropagation();
            const rect = appCanvas.getBoundingClientRect();
            if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
                // Hors de la scène : la pose est annulée.
                this.cancelAim();
                this.isDown = false;
                return;
            }
            this.moveAim(event.clientX, event.clientY);
        };
        document.addEventListener('pointermove', this._onAimMove, true);

        this._onPointerCancel = (event: PointerEvent) => {
            this.touches.delete(event.pointerId);
            if (event.pointerId === this.aimPointerId) {
                this.cancelAim();
                this.isDown = false;
            }
        };
        document.addEventListener('pointercancel', this._onPointerCancel, true);

        this._onCanvasContextMenu = (event: Event) => {
            event.preventDefault();
        };
        appCanvas.addEventListener('contextmenu', this._onCanvasContextMenu);

        // ARTLIGHT: Échap sert d'abord à la navigation (sortie des contrôles
        // clavier / de la capture souris, sortie du mode marche). Cet appui-là
        // ne doit pas effacer la mesure en cours : seul un Échap « libre »
        // efface. Le navigateur peut livrer le keydown juste après avoir rendu
        // la souris ; d'où la courte fenêtre après la sortie de capture.
        this._onPointerLockChange = () => {
            if (!document.pointerLockElement) {
                this._pointerLockExitTime = performance.now();
            }
        };
        document.addEventListener('pointerlockchange', this._onPointerLockChange);

        // ARTLIGHT (outils v2, D3) : Échap abandonne le tracé en cours (geste
        // annulable) ; sans tracé, il ferme l'outil, qui garde ce qu'il a.
        this._keyHandler = (event: KeyboardEvent) => {
            const target = event.target as HTMLElement | null;
            if (target?.closest?.('input, textarea, select, [contenteditable]')) return;
            // Lot D : Entrée ferme la zone en cours (sauf sur un bouton, qu'elle actionne).
            if (event.key === 'Enter' && !target?.closest?.('button') && this.callbacks.closeTracing && this.callbacks.isTracing()) {
                event.preventDefault();
                this.closeTracing();
                return;
            }
            if (event.key !== 'Escape' || this.escapeUsedByNavigation() || uiPopupOpen()) return;
            if (this.callbacks.isTracing()) {
                this.track(getToolContext().say('history.tracing-abandoned'), () => this.callbacks.abandonTracing());
            } else {
                closeTools(this.global.state);
            }
        };
        document.addEventListener('keydown', this._keyHandler);

        // Lot B : Maj (d'aplomb, à plat) et Alt (sans accrochage) se lisent
        // aussi au clavier, sans bouger la souris ; L montre ou cache la loupe.
        this._onModifierKey = (event: KeyboardEvent) => {
            const target = event.target as HTMLElement | null;
            if (target?.closest?.('input, textarea, select, [contenteditable]')) return;
            if (event.type === 'keydown' && !event.repeat && (event.key === 'l' || event.key === 'L') &&
                !event.ctrlKey && !event.metaKey && !event.altKey) {
                setLoupe(!aimSettings.loupe);
            }
            if (event.key !== 'Shift' && event.key !== 'Alt' && event.key !== 'l' && event.key !== 'L') return;
            if (event.key === 'Alt') event.preventDefault();
            const shift = event.shiftKey, alt = event.altKey;
            if (shift === this.shift && alt === this.alt && event.key !== 'l' && event.key !== 'L') return;
            this.shift = shift;
            this.alt = alt;
            if (this.dragIndex < 0 && !this.isDown && !this.aiming) this.hoverAt(this.mouseX, this.mouseY);
        };
        document.addEventListener('keydown', this._onModifierKey);
        document.addEventListener('keyup', this._onModifierKey);
    }

    deactivate() {
        this.session++;

        const { app } = this.global;
        const appCanvas = app.graphicsDevice.canvas as HTMLCanvasElement;

        if (this._onDocumentPointerDown) {
            document.removeEventListener('pointerdown', this._onDocumentPointerDown, true);
            this._onDocumentPointerDown = null;
        }
        if (this._onDocumentPointerMove) {
            document.removeEventListener('pointermove', this._onDocumentPointerMove);
            this._onDocumentPointerMove = null;
        }
        if (this._onDocumentPointerUp) {
            document.removeEventListener('pointerup', this._onDocumentPointerUp);
            this._onDocumentPointerUp = null;
        }
        if (this._onCanvasContextMenu) {
            appCanvas.removeEventListener('contextmenu', this._onCanvasContextMenu);
            this._onCanvasContextMenu = null;
        }
        if (this._keyHandler) {
            document.removeEventListener('keydown', this._keyHandler);
            this._keyHandler = null;
        }
        if (this._onModifierKey) {
            document.removeEventListener('keydown', this._onModifierKey);
            document.removeEventListener('keyup', this._onModifierKey);
            this._onModifierKey = null;
        }
        if (this._onPointerLockChange) {
            document.removeEventListener('pointerlockchange', this._onPointerLockChange);
            this._onPointerLockChange = null;
        }
        if (this._onAimMove) {
            document.removeEventListener('pointermove', this._onAimMove, true);
            this._onAimMove = null;
        }
        if (this._onPointerCancel) {
            document.removeEventListener('pointercancel', this._onPointerCancel, true);
            this._onPointerCancel = null;
        }
        this.cancelAim();
        this.aim.hideHover();
        this.touches.clear();
        this.settleIndex = -1;
        this.dragPickPending = null;
        this.finishDragHistory();

        appCanvas.style.cursor = this._savedCursor;
        document.getElementById('ui')?.style.removeProperty('cursor');
        this.selectedIndex = -1;
        this.dragIndex = -1;
        this.activeAxis = null;
        this.hoverAxis = null;
        this.isDown = false;
        this.downOnCanvas = false;
        this.rightIsDown = false;
    }

    destroy() {
        this.deactivate();
        this.picker.release();
    }

    reset() {
        this.selectedIndex = -1;
        this.dragIndex = -1;
        this.activeAxis = null;
        this.hoverAxis = null;
    }

    private escapeUsedByNavigation(): boolean {
        const { state } = this.global;
        const captureMode = state.cameraMode === 'walk' || state.cameraMode === 'fly';
        return !!document.pointerLockElement ||
            performance.now() - this._pointerLockExitTime < ESCAPE_AFTER_LOCK_EXIT_MS ||
            state.cameraMode === 'walk' ||
            (captureMode && state.gamingControls && state.inputMode === 'desktop');
    }

    private grabRadius(event: PointerEvent): number {
        return event.pointerType === 'touch' ? GRAB_RADIUS_SQ_TOUCH : GRAB_RADIUS_SQ_MOUSE;
    }

    // Fermeture d'une zone : attend que le point du clic précédent soit posé.
    private closeTracing() {
        const cb = this.callbacks;
        const session = this.session;
        this.pendingPick.then(() => {
            if (session !== this.session || !cb.closeTracing || !cb.isTracing()) return;
            this.track(cb.closeLabel?.() ?? getToolContext().say('history.zone-closed'), () => cb.closeTracing());
        });
    }

    // Second clic d'un double-clic pendant un tracé de zone : il ferme la
    // zone au lieu de poser un point (le premier a posé le dernier sommet).
    private doubleClick(clientX: number, clientY: number): boolean {
        const now = performance.now();
        const last = this.lastClick;
        const isDouble = now - last.t < DOUBLE_CLICK_MS && Math.hypot(clientX - last.x, clientY - last.y) < DOUBLE_CLICK_PX;
        this.lastClick = isDouble ? { t: -Infinity, x: 0, y: 0 } : { t: now, x: clientX, y: clientY };
        if (!isDouble || !this.callbacks.closeTracing) return false;
        this.closeTracing();
        return true;
    }

    private pickAt(clientX: number, clientY: number) {
        const appCanvas = this.global.app.graphicsDevice.canvas as HTMLCanvasElement;
        const rect = appCanvas.getBoundingClientRect();
        const x = (clientX - rect.left) / rect.width;
        const y = (clientY - rect.top) / rect.height;

        const session = this.session;
        const touch = this.global.state.inputMode === 'touch';
        if (x < 0 || x > 1 || y < 0 || y > 1) return;
        if (this.callbacks.onCanvasTap?.(clientX, clientY)) return;
        const done = this.aim.resolve(this.aimRequest(clientX, clientY, touch)).then((result): void => {
            if (!result || session !== this.session) return;
            const label = this.callbacks.clickLabel?.() ?? getToolContext().say('history.point-added');
            this.track(label, () => this.callbacks.onCanvasClick(result.position.clone(), clientX, clientY, result));
            if (!touch) this.hoverAt(clientX, clientY);
        });
        this.pendingPick = done.catch((): void => undefined);
    }

    private armAim(event: PointerEvent) {
        this.cancelAim();
        this.aimPointerId = event.pointerId;
        this.aimTimer = setTimeout(() => {
            this.aimTimer = null;
            if (!this.isDown || this.touches.size > 1) return;
            this.aiming = true;
            this.moveAim(this.downX, this.downY);
        }, AIM_DELAY_MS);
    }

    // Le point visé est sous le doigt ; la loupe le montre, grossi, au-dessus.
    private moveAim(fingerX: number, fingerY: number) {
        this.aimX = fingerX;
        this.aimY = fingerY;
        this.aim.hover(this.aimRequest(fingerX, fingerY, true), this.say);
    }

    private cancelAim() {
        if (this.aimTimer) clearTimeout(this.aimTimer);
        this.aimTimer = null;
        if (this.aiming) this.aim.hideHover();
        this.aiming = false;
        this.aimPointerId = -1;
    }

    private startDrag(points: Vec3[], index: number, clientX: number, clientY: number) {
        if (this.settleIndex >= 0) {
            this.settleIndex = -1;
            this.dragPickPending = null;
            this.finishDragHistory();
        }
        this.dragBefore = getToolContext().capture(() => this.callbacks.snapshot());
        this.dragIndex = index;
        this.selectedIndex = index;
        this.activeAxis = null;
        this.dragOrigin.copy(points[index]);

        const camera = this.global.camera;
        this.dragPlaneNormal.copy(camera.forward);
        this.dragPlanePoint.copy(points[index]);

        // Lot B : le point glissé se repose sur la surface, à l'endroit visé
        // décalé comme au moment de la prise (il ne saute pas sous le doigt).
        const s = worldToScreen(camera, points[index]);
        this.dragScreenOffset = s.behind ? { x: 0, y: 0 } : { x: s.x - clientX, y: s.y - clientY };
        this.dragPickPending = null;

        // Compute grab offset so the point doesn't jump on first move
        this.dragGrabOffset.set(0, 0, 0);
        const hitPos = this.rayPlaneHit(clientX, clientY);
        if (hitPos) {
            this.dragGrabOffset.sub2(hitPos, this.dragOrigin);
        }
    }

    private startAxisDrag(points: Vec3[], index: number, axis: GizmoAxis, clientX: number, clientY: number) {
        this.dragBefore = getToolContext().capture(() => this.callbacks.snapshot());
        this.dragIndex = index;
        this.selectedIndex = index;
        this.activeAxis = axis;
        this.dragOrigin.copy(points[index]);

        // Use camera-facing plane (same as free drag) to compute where the click
        // lands, then store the offset for the active axis component only.
        const { camera } = this.global;
        this.dragPlaneNormal.copy(camera.forward);
        this.dragPlanePoint.copy(points[index]);

        this.dragAxisGrabOffset.set(0, 0, 0);
        const hitPos = this.rayPlaneHit(clientX, clientY);
        if (hitPos) {
            if (axis === 'x') this.dragAxisGrabOffset.x = hitPos.x - this.dragOrigin.x;
            else if (axis === 'y') this.dragAxisGrabOffset.y = hitPos.y - this.dragOrigin.y;
            else if (axis === 'z') this.dragAxisGrabOffset.z = hitPos.z - this.dragOrigin.z;
        }
    }

    private updateDrag(points: Vec3[], clientX: number, clientY: number) {
        if (this.dragIndex < 0 || this.dragIndex >= points.length) return;

        // Alt : l'ancien glisser, dans le plan face à la caméra.
        if (!this.alt && this.callbacks.dragOnSurface?.()) {
            if (this.dragAlongPlane) {
                // Reprise de la surface : nouveau décalage de prise.
                const s = worldToScreen(this.global.camera, points[this.dragIndex]);
                this.dragScreenOffset = s.behind ? { x: 0, y: 0 } : { x: s.x - clientX, y: s.y - clientY };
                this.dragAlongPlane = false;
            }
            this.surfaceDrag(clientX + this.dragScreenOffset.x, clientY + this.dragScreenOffset.y);
            return;
        }
        if (!this.dragAlongPlane) {
            this.dragAlongPlane = true;
            this.dragPlaneNormal.copy(this.global.camera.forward);
            this.dragPlanePoint.copy(points[this.dragIndex]);
            const hit = this.rayPlaneHit(clientX, clientY);
            this.dragGrabOffset.set(0, 0, 0);
            if (hit) this.dragGrabOffset.sub2(hit, points[this.dragIndex]);
        }
        this.aim.hideHover();

        const hitPos = this.rayPlaneHit(clientX, clientY);
        if (!hitPos) return;

        const p = points[this.dragIndex];
        p.x = hitPos.x - this.dragGrabOffset.x;
        p.y = hitPos.y - this.dragGrabOffset.y;
        p.z = hitPos.z - this.dragGrabOffset.z;
        this.global.app.renderNextFrame = true;
    }

    private updateAxisDrag(points: Vec3[], clientX: number, clientY: number) {
        if (this.dragIndex < 0 || this.dragIndex >= points.length) return;
        if (!this.activeAxis) return;

        const hitPos = this.rayPlaneHit(clientX, clientY);
        if (!hitPos) return;

        // Start from the original position, then update only the active axis component
        const p = points[this.dragIndex];
        p.copy(this.dragOrigin);
        if (this.activeAxis === 'x') p.x = hitPos.x - this.dragAxisGrabOffset.x;
        else if (this.activeAxis === 'y') p.y = hitPos.y - this.dragAxisGrabOffset.y;
        else if (this.activeAxis === 'z') p.z = hitPos.z - this.dragAxisGrabOffset.z;

        this.global.app.renderNextFrame = true;
    }

    // Un pointage à la fois : la position la plus récente attend la fin du
    // précédent (au plus un par image, le picking étant lui-même sérialisé).
    private surfaceDrag(x: number, y: number) {
        if (this.dragPickBusy || this.dragPickScheduled) {
            this.dragPickPending = { x, y };
            return;
        }
        this.dragPickBusy = true;
        const index = this.dragIndex;
        const session = this.session;
        const touch = this.global.state.inputMode === 'touch';
        const req = this.aimRequest(x, y, touch, index);
        const live = () => this.dragIndex === index || this.settleIndex === index;
        this.aim.resolve(req).then((result) => {
            this.dragPickBusy = false;
            if (session !== this.session || !live() || this.alt) {
                this.settled(index);
                return;
            }
            if (result) {
                const points = this.callbacks.getDraggablePoints();
                if (index < points.length) {
                    points[index].copy(result.position);
                    this.callbacks.onPointDragged?.(index, result);
                    this.global.app.renderNextFrame = true;
                }
            }
            if (this.dragIndex === index) this.aim.showResult(result, req, this.say);
            if (this.dragPickPending) {
                // Le suivant part à l'image d'après, avec la position la plus
                // récente (celle du lâcher, s'il a eu lieu entre-temps).
                this.dragPickScheduled = true;
                requestAnimationFrame(() => {
                    this.dragPickScheduled = false;
                    const next = this.dragPickPending;
                    this.dragPickPending = null;
                    if (next && live()) this.surfaceDrag(next.x, next.y);
                    else this.settled(index);
                });
            } else {
                this.settled(index);
            }
        }, () => {
            this.dragPickBusy = false;
            this.dragPickPending = null;
            this.settled(index);
        });
    }

    private rayPlaneHit(clientX: number, clientY: number): Vec3 | null {
        const { app, camera } = this.global;
        const appCanvas = app.graphicsDevice.canvas as HTMLCanvasElement;
        const rect = appCanvas.getBoundingClientRect();

        const pixelX = (clientX - rect.left) * (appCanvas.width / rect.width);
        const pixelY = (clientY - rect.top) * (appCanvas.height / rect.height);

        const nearPoint = new Vec3();
        const farPoint = new Vec3();
        camera.camera.screenToWorld(pixelX, pixelY, camera.camera.nearClip, nearPoint);
        camera.camera.screenToWorld(pixelX, pixelY, camera.camera.farClip, farPoint);

        const rayDir = new Vec3().sub2(farPoint, nearPoint).normalize();

        const denom = rayDir.dot(this.dragPlaneNormal);
        if (Math.abs(denom) < 1e-6) return null;

        const t = new Vec3().sub2(this.dragPlanePoint, nearPoint).dot(this.dragPlaneNormal) / denom;
        if (t < 0) return null;

        return new Vec3().add2(nearPoint, new Vec3().copy(rayDir).mulScalar(t));
    }

    private stopDrag() {
        const index = this.dragIndex;
        this.dragIndex = -1;
        this.activeAxis = null;
        this.dragAlongPlane = false;
        this.aim.hideHover();
        // Le pointage de l'endroit où l'on a lâché n'est pas encore revenu :
        // il pose le point, puis le geste s'empile.
        if (index >= 0 && (this.dragPickBusy || this.dragPickScheduled || this.dragPickPending)) {
            this.settleIndex = index;
            return;
        }
        this.dragPickPending = null;
        this.finishDragHistory();
    }

    // Fin d'un glisser sur la surface, une fois le dernier pointage revenu.
    private settled(index: number) {
        if (this.settleIndex !== index) return;
        this.settleIndex = -1;
        this.aim.hideHover();
        this.finishDragHistory();
    }

    // Un point déplacé s'empile au relâchement, un seul geste par glisser.
    private finishDragHistory() {
        if (this.dragBefore === null) return;
        const before = this.dragBefore;
        this.dragBefore = null;
        const { owner, snapshot, restore } = this.callbacks;
        const ctx = getToolContext();
        const after = ctx.capture(() => snapshot());
        if (JSON.stringify(before) !== JSON.stringify(after)) {
            ctx.history.push({
                label: ctx.say('history.point-moved'),
                owner,
                undo: () => ctx.reinstate(restore, before),
                redo: () => ctx.reinstate(restore, after)
            });
        }
    }
}

export { ToolPointerHandler };
