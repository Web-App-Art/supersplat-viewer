import { Vec3 } from 'playcanvas';
import type { Entity } from 'playcanvas';

import { TAP_EPSILON } from './input/shared';
import { Picker } from './picker';
import { closeTools, findPointNear } from './tool-utils';
import { getToolContext } from './tools/context';
import type { ToolMode } from './tools/context';
import { TranslateGizmo } from './translate-gizmo';
import type { GizmoAxis } from './translate-gizmo';
import type { Global } from './types';

// ARTLIGHT (outils v2, lot A) : un outil dit s'il a un tracé en cours (clic
// droit court : retirer son dernier point ; Échap : l'abandonner), et donne
// une photographie de son état pour l'historique commun (Ctrl+Z).
export interface ToolPointerCallbacks {
    owner: ToolMode;
    onCanvasClick(pos: Vec3, clientX: number, clientY: number): void;
    getDraggablePoints(): Vec3[];
    isTracing(): boolean;
    removeLastPoint(): void;
    abandonTracing(): void;
    snapshot(): unknown;
    restore(state: unknown): void;
    // Nom du geste d'un clic dans la scène (« Point posé » par défaut).
    clickLabel?(): string;
}

// Fenêtre pendant laquelle un Échap est attribué à la sortie de capture souris.
const ESCAPE_AFTER_LOCK_EXIT_MS = 300;

// ARTLIGHT (TKT-242) : un menu ou un panneau de l'interface ouvert prend
// l'Échap (ui.ts le referme) ; l'outil ignore cet appui-là.
const uiPopupOpen = () => !!document.querySelector(
    '#buttonsContainer .subBar:not(.hidden), #settingsPanel:not(.hidden), #infoPanel:not(.hidden)'
);

// Interface posée sur la scène : un clic dessus n'est pas un clic dans la
// scène. La barre est visée par ses groupes de boutons et ses menus, pas en
// entier : son espace vide laisse encore poser un point.
const UI_SELECTOR = [
    '#controlsWrap .buttonGroup', '#controlsWrap .subBar', '#timelineContainer',
    '#minimap', '#equipementsPanel', '.tool-panel', '.tool-hint', '#toolShell', '#toolToast',
    '#phoneTop', '#sectionPanel', '#sectionFolder',
    '#volumePanel', '#measurePanel', '#pointPanel', '#settingsPanel', '#infoPanelContent'
].join(', ');

// Prise d'un sommet ou d'une poignée : 20 px à la souris, 22 px au doigt
// (rayons au carré).
const GRAB_RADIUS_SQ_MOUSE = 400;
const GRAB_RADIUS_SQ_TOUCH = 484;

// Appui long du doigt : au bout de 250 ms sans bouger, un réticule apparaît
// au-dessus du doigt (jamais dessous, où le doigt le cacherait) ; on glisse
// pour viser, on relâche pour poser. La loupe du lot B le remplacera.
const AIM_DELAY_MS = 250;
const AIM_OFFSET_PX = 110;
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
    private dragBefore: unknown = null;

    // Appui long du doigt (voir AIM_DELAY_MS).
    private aimTimer: ReturnType<typeof setTimeout> | null = null;

    private aiming = false;

    private aimPointerId = -1;

    private aimX = 0;

    private aimY = 0;

    private touches = new Set<number>();

    private reticle: HTMLDivElement | null = null;

    private _onAimMove: ((e: PointerEvent) => void) | null = null;

    private _onPointerCancel: ((e: PointerEvent) => void) | null = null;

    private _onDocumentPointerDown: ((e: PointerEvent) => void) | null = null;

    private _onDocumentPointerMove: ((e: PointerEvent) => void) | null = null;

    private _onDocumentPointerUp: ((e: PointerEvent) => void) | null = null;

    private _onCanvasContextMenu: ((e: Event) => void) | null = null;

    private _keyHandler: ((e: KeyboardEvent) => void) | null = null;

    private _onPointerLockChange: (() => void) | null = null;

    private _pointerLockExitTime = -Infinity;

    // Change à chaque fermeture de l'outil : le picking est asynchrone, et sa
    // réponse peut arriver une fois l'outil fermé.
    private session = 0;

    private _savedCursor = '';

    constructor(global: Global, callbacks: ToolPointerCallbacks) {
        this.global = global;
        this.picker = new Picker(global.app, global.camera);
        this.callbacks = callbacks;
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
            if (event.key !== 'Escape' || this.escapeUsedByNavigation() || uiPopupOpen()) return;
            const target = event.target as HTMLElement | null;
            if (target?.closest?.('input, textarea, select, [contenteditable]')) return;
            if (this.callbacks.isTracing()) {
                this.track(getToolContext().say('history.tracing-abandoned'), () => this.callbacks.abandonTracing());
            } else {
                closeTools(this.global.state);
            }
        };
        document.addEventListener('keydown', this._keyHandler);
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
        this.touches.clear();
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

    private pickAt(clientX: number, clientY: number) {
        const appCanvas = this.global.app.graphicsDevice.canvas as HTMLCanvasElement;
        const rect = appCanvas.getBoundingClientRect();
        const x = (clientX - rect.left) / rect.width;
        const y = (clientY - rect.top) / rect.height;

        const session = this.session;
        this.picker.pick(x, y).then((pos) => {
            if (!pos || session !== this.session) return;
            const label = this.callbacks.clickLabel?.() ?? getToolContext().say('history.point-added');
            this.track(label, () => this.callbacks.onCanvasClick(pos, clientX, clientY));
        });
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

    private moveAim(fingerX: number, fingerY: number) {
        this.aimX = fingerX;
        this.aimY = Math.max(12, fingerY - AIM_OFFSET_PX);
        if (!this.reticle) {
            this.reticle = document.createElement('div');
            this.reticle.className = 'tool-aim';
            document.getElementById('ui')?.appendChild(this.reticle);
        }
        this.reticle.style.left = `${this.aimX}px`;
        this.reticle.style.top = `${this.aimY}px`;
    }

    private cancelAim() {
        if (this.aimTimer) clearTimeout(this.aimTimer);
        this.aimTimer = null;
        this.aiming = false;
        this.aimPointerId = -1;
        this.reticle?.remove();
        this.reticle = null;
    }

    private startDrag(points: Vec3[], index: number, clientX: number, clientY: number) {
        this.dragBefore = this.callbacks.snapshot();
        this.dragIndex = index;
        this.selectedIndex = index;
        this.activeAxis = null;
        this.dragOrigin.copy(points[index]);

        const camera = this.global.camera;
        this.dragPlaneNormal.copy(camera.forward);
        this.dragPlanePoint.copy(points[index]);

        // Compute grab offset so the point doesn't jump on first move
        this.dragGrabOffset.set(0, 0, 0);
        const hitPos = this.rayPlaneHit(clientX, clientY);
        if (hitPos) {
            this.dragGrabOffset.sub2(hitPos, this.dragOrigin);
        }
    }

    private startAxisDrag(points: Vec3[], index: number, axis: GizmoAxis, clientX: number, clientY: number) {
        this.dragBefore = this.callbacks.snapshot();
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
        this.dragIndex = -1;
        this.activeAxis = null;
        this.finishDragHistory();
    }

    // Un point déplacé s'empile au relâchement, un seul geste par glisser.
    private finishDragHistory() {
        if (this.dragBefore === null) return;
        const before = this.dragBefore;
        this.dragBefore = null;
        const { owner, snapshot, restore } = this.callbacks;
        const after = snapshot();
        if (JSON.stringify(before) !== JSON.stringify(after)) {
            getToolContext().history.push({
                label: getToolContext().say('history.point-moved'),
                owner,
                undo: () => restore(before),
                redo: () => restore(after)
            });
        }
    }
}

export { ToolPointerHandler };
