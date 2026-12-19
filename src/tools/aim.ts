// ARTLIGHT (outils v2, lot B) : viser juste.
//
// Un point visé se résout dans cet ordre, le premier qui tient à moins de
// 12 px du curseur (22 au doigt) gagne : un point déjà posé, un angle (trois
// plans), une arête (deux plans), la surface. Maj contraint le point par
// rapport au point précédent (d'aplomb ou à plat), Alt pose sans accrocher.
// La loupe grossit quatre fois ce qui est sous le curseur, à côté de lui.
// Voir docs/outils-v2.md, §3.1 à §3.3.

import { Mat4, Vec3 } from 'playcanvas';

import type { Picker } from '../picker';
import { getSplatCenters, screenToRay, verticalAxis, worldToScreen } from '../tool-utils';
import type { SplatCenters } from '../tool-utils';
import type { Global } from '../types';
import { closestOnLineToRay, distance, rayPlane } from './geometry';
import type { P3 } from './geometry';
import { centersInSphere, centerTolerance, seenReach, visibleOnly } from './near-centers';
import { detectSnapFeatures, SNAP_DEFAULTS, snapTolerance } from './snap-detect';
import { accrocheMaquette } from '../maquette/accroche';

type SnapKind = 'point' | 'corner' | 'edge' | 'surface';
type Constraint = 'plumb' | 'level' | 'perpendicular';

interface AimResult {
    position: Vec3;
    raw: Vec3;
    normal: Vec3 | null;
    snap: SnapKind | null;
    constraint: Constraint | null;
    // Indice du point déjà posé retenu (snap === 'point').
    pointIndex?: number;
}

interface AimRequest {
    clientX: number;
    clientY: number;
    touch: boolean;
    // Sommets déjà posés auxquels s'accrocher (relevé et tracé en cours).
    snapPoints: Vec3[];
    // Point précédent, pour Maj (d'aplomb, à plat).
    anchor: Vec3 | null;
    shift: boolean;
    alt: boolean;
    // Seulement la surface et sa normale (outil Angle) : ni angle ni arête.
    surfaceOnly?: boolean;
    // Sommet en cours de glisser : il ne s'accroche pas à lui-même.
    excludeIndex?: number;
}

const SNAP_PX_MOUSE = 12;
const SNAP_PX_TOUCH = 22;
const REST_MS = 60;

const LOUPE_SIZE = 132;
const LOUPE_ZOOM = 4;
const LOUPE_OFFSET_MOUSE = 90;
const LOUPE_OFFSET_TOUCH = 110;

const LOUPE_KEY = 'artlight.aim.loupe';
const SNAP_KEY = 'artlight.aim.snap';

// ── Réglages, gardés d'une visite à l'autre ──

const readFlag = (key: string, fallback: boolean) => {
    try {
        const v = localStorage.getItem(key);
        return v === null ? fallback : v === '1';
    } catch {
        return fallback;
    }
};

const aimSettings = {
    loupe: readFlag(LOUPE_KEY, true),
    snapping: readFlag(SNAP_KEY, true),
    // Contrainte choisie par un bouton (téléphone) : vaut Maj maintenu.
    forced: null as 'plumb' | 'level' | null
};

const listeners = new Set<() => void>();
const notify = () => listeners.forEach(fn => fn());

const onAimSettingsChange = (fn: () => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
};

const store = (key: string, on: boolean) => {
    try {
        localStorage.setItem(key, on ? '1' : '0');
    } catch {
        // stockage refusé : le réglage vaut pour la visite
    }
};

const setLoupe = (on: boolean) => {
    aimSettings.loupe = on;
    store(LOUPE_KEY, on);
    notify();
};

const setSnapping = (on: boolean) => {
    aimSettings.snapping = on;
    store(SNAP_KEY, on);
    notify();
};

const setForcedConstraint = (c: 'plumb' | 'level' | null) => {
    aimSettings.forced = c;
    notify();
};

const toP3 = (v: Vec3): P3 => [v.x, v.y, v.z];
const toVec = (p: P3) => new Vec3(p[0], p[1], p[2]);

// ── Loupe et repères à l'écran (une seule instance pour tous les outils) ──

type Marker = { kind: SnapKind, x: number, y: number } | null;

const drawSymbol = (ctx: CanvasRenderingContext2D, kind: SnapKind, x: number, y: number, s: number) => {
    ctx.save();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#000';
    ctx.fillStyle = kind === 'point' ? 'rgba(132, 204, 22, 0.35)' : 'rgba(20, 184, 166, 0.35)';
    const color = kind === 'point' ? '#84CC16' : '#14B8A6';
    const path = () => {
        ctx.beginPath();
        if (kind === 'corner') {
            ctx.rect(x - s, y - s, 2 * s, 2 * s);
        } else if (kind === 'edge') {
            ctx.moveTo(x, y - s * 1.3);
            ctx.lineTo(x + s * 1.3, y);
            ctx.lineTo(x, y + s * 1.3);
            ctx.lineTo(x - s * 1.3, y);
            ctx.closePath();
        } else {
            ctx.arc(x, y, s, 0, Math.PI * 2);
        }
    };
    path();
    ctx.lineWidth = 4;
    ctx.stroke();
    path();
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = color;
    ctx.stroke();
    if (kind === 'point') {
        ctx.beginPath();
        ctx.arc(x, y, s * 0.35, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
    }
    ctx.restore();
};

class Loupe {
    private canvas: HTMLCanvasElement | null = null;

    private marker: HTMLCanvasElement | null = null;

    private tag: HTMLDivElement | null = null;

    private app: Global['app'] | null = null;

    private visible = false;

    private rendered = false;

    // Point grossi et centre de la loupe (pixels CSS).
    private target = { x: 0, y: 0 };

    private center = { x: 0, y: 0 };

    private snap: Marker = null;

    attach(global: Global) {
        if (this.app) return;
        this.app = global.app;
        const app = global.app;
        app.on('framerender', () => {
            this.rendered = app.autoRender || app.renderNextFrame;
        });
        app.on('frameend', () => {
            if (this.visible && this.rendered) this.draw();
        });
    }

    private ensure() {
        if (this.canvas) return;
        const ui = document.getElementById('ui') ?? document.body;
        this.canvas = document.createElement('canvas');
        this.canvas.id = 'toolLoupe';
        this.canvas.className = 'tool-loupe hidden';
        this.canvas.setAttribute('aria-hidden', 'true');
        ui.appendChild(this.canvas);

        this.marker = document.createElement('canvas');
        this.marker.id = 'toolSnap';
        this.marker.className = 'tool-snap hidden';
        this.marker.width = 36;
        this.marker.height = 36;
        this.marker.setAttribute('aria-hidden', 'true');
        ui.appendChild(this.marker);

        this.tag = document.createElement('div');
        this.tag.id = 'toolConstraint';
        this.tag.className = 'tool-constraint hidden';
        ui.appendChild(this.tag);
    }

    // Loupe sur (x, y). `touch` : au-dessus du doigt ; sinon décalée en haut
    // à droite du curseur, de l'autre côté si elle sortirait de l'écran.
    show(x: number, y: number, touch: boolean) {
        if (!aimSettings.loupe) {
            this.hideLoupe();
            return;
        }
        this.ensure();
        this.target = { x, y };
        const r = LOUPE_SIZE / 2;
        const w = window.innerWidth, h = window.innerHeight;
        let cx: number, cy: number;
        if (touch) {
            cx = x;
            cy = y - LOUPE_OFFSET_TOUCH;
            if (cy - r < 4) {
                cy = y;
                cx = x + LOUPE_OFFSET_TOUCH * (x + LOUPE_OFFSET_TOUCH + r > w ? -1 : 1);
            }
        } else {
            cx = x + LOUPE_OFFSET_MOUSE;
            cy = y - LOUPE_OFFSET_MOUSE;
            if (cx + r > w - 4) cx = x - LOUPE_OFFSET_MOUSE;
            if (cy - r < 4) cy = y + LOUPE_OFFSET_MOUSE;
        }
        cx = Math.min(w - r - 2, Math.max(r + 2, cx));
        cy = Math.min(h - r - 2, Math.max(r + 2, cy));
        this.center = { x: cx, y: cy };
        const c = this.canvas;
        const dpr = window.devicePixelRatio || 1;
        const px = Math.round(LOUPE_SIZE * dpr);
        if (c.width !== px) {
            c.width = px;
            c.height = px;
        }
        c.style.left = `${cx - r}px`;
        c.style.top = `${cy - r}px`;
        c.classList.remove('hidden');
        this.visible = true;
        if (this.app) this.app.renderNextFrame = true;
    }

    hideLoupe() {
        this.visible = false;
        this.canvas?.classList.add('hidden');
    }

    setMarker(marker: Marker) {
        this.snap = marker;
        this.ensure();
        const m = this.marker;
        if (!marker || marker.kind === 'surface') {
            m.classList.add('hidden');
        } else {
            const ctx = m.getContext('2d');
            ctx.clearRect(0, 0, m.width, m.height);
            drawSymbol(ctx, marker.kind, 18, 18, 7);
            m.style.left = `${marker.x - 18}px`;
            m.style.top = `${marker.y - 18}px`;
            m.classList.remove('hidden');
        }
        if (this.visible && this.app) this.app.renderNextFrame = true;
    }

    setConstraint(text: string | null, x = 0, y = 0) {
        this.ensure();
        if (!text) {
            this.tag.classList.add('hidden');
            return;
        }
        this.tag.textContent = text;
        this.tag.style.left = `${x + 16}px`;
        this.tag.style.top = `${y + 16}px`;
        this.tag.classList.remove('hidden');
    }

    hide() {
        this.hideLoupe();
        this.setMarker(null);
        this.setConstraint(null);
    }

    // Copie de l'image qui vient d'être rendue, grossie, puis réticule et
    // repère d'accrochage.
    private draw() {
        const c = this.canvas;
        const src = this.app?.graphicsDevice.canvas as HTMLCanvasElement | undefined;
        if (!c || !src) return;
        const ctx = c.getContext('2d');
        const rect = src.getBoundingClientRect();
        const kx = src.width / rect.width;
        const ky = src.height / rect.height;
        const size = LOUPE_SIZE / LOUPE_ZOOM;
        const sx = (this.target.x - rect.left - size / 2) * kx;
        const sy = (this.target.y - rect.top - size / 2) * ky;
        ctx.save();
        ctx.fillStyle = '#09090b';
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.imageSmoothingEnabled = false;
        try {
            ctx.drawImage(src, sx, sy, size * kx, size * ky, 0, 0, c.width, c.height);
        } catch {
            // canvas indisponible : la loupe reste noire
        }
        const k = c.width / LOUPE_SIZE;
        ctx.scale(k, k);
        const m = LOUPE_SIZE / 2;
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.7)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(m - 16, m); ctx.lineTo(m - 5, m);
        ctx.moveTo(m + 5, m); ctx.lineTo(m + 16, m);
        ctx.moveTo(m, m - 16); ctx.lineTo(m, m - 5);
        ctx.moveTo(m, m + 5); ctx.lineTo(m, m + 16);
        ctx.stroke();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        if (this.snap && this.snap.kind !== 'surface') {
            const x = m + (this.snap.x - this.target.x) * LOUPE_ZOOM;
            const y = m + (this.snap.y - this.target.y) * LOUPE_ZOOM;
            drawSymbol(ctx, this.snap.kind, x, y, 9);
        }
        ctx.restore();
    }
}

const loupe = new Loupe();
onAimSettingsChange(() => {
    if (!aimSettings.loupe) loupe.hideLoupe();
});

// ── Résolution d'un point visé ──

class Aim {
    private global: Global;

    private picker: Picker;

    private restTimer: ReturnType<typeof setTimeout> | null = null;

    private hoverToken = 0;

    // Dernier résultat au repos du pointeur : l'aperçu du tracé le suit.
    preview: AimResult | null = null;

    constructor(global: Global, picker: Picker) {
        this.global = global;
        this.picker = picker;
        loupe.attach(global);
    }

    private toClient(p: Vec3) {
        const s = worldToScreen(this.global.camera, p);
        return s.behind ? null : s;
    }

    private canvasRect() {
        return (this.global.app.graphicsDevice.canvas as HTMLCanvasElement).getBoundingClientRect();
    }

    // Point déjà posé le plus proche du curseur, à l'écran (immédiat).
    nearestPoint(req: AimRequest): number {
        const radius = req.touch ? SNAP_PX_TOUCH : SNAP_PX_MOUSE;
        let best = -1;
        let bestD = radius * radius;
        req.snapPoints.forEach((p, i) => {
            if (i === req.excludeIndex) return;
            const s = this.toClient(p);
            if (!s) return;
            const d = (s.x - req.clientX) ** 2 + (s.y - req.clientY) ** 2;
            if (d <= bestD) {
                bestD = d;
                best = i;
            }
        });
        return best;
    }

    // Rayon du curseur, dans le monde.
    private rayAt(req: AimRequest): { origin: P3, dir: P3 } | null {
        const rect = this.canvasRect();
        const r = screenToRay(this.global.camera, req.clientX - rect.left, req.clientY - rect.top);
        return r ? { origin: toP3(r.origin), dir: toP3(r.dir.clone().normalize()) } : null;
    }

    // Centres du modèle affiché : relus au plus une fois par seconde (sur un
    // modèle LOD, ils se rassemblent depuis les morceaux chargés).
    private centersCache: { at: number, info: SplatCenters, inverse: Float32Array } | null = null;

    private centersNear(raw: Vec3, seen: P3[], camDist: number): P3[] {
        const now = performance.now();
        if (!this.centersCache || now - this.centersCache.at > 1000) {
            const info = getSplatCenters(this.global);
            if (!info) {
                this.centersCache = null;
                return [];
            }
            const inverse = new Mat4();
            inverse.set(Array.from(info.worldMatrix)).invert();
            this.centersCache = { at: now, info, inverse: new Float32Array(inverse.data) };
        }
        const { info, inverse } = this.centersCache;
        let radius = 0;
        const c = toP3(raw);
        for (const p of seen) radius = Math.max(radius, distance(p, c));
        const reach = seenReach(camDist);
        const near = centersInSphere(info.centers, info.worldMatrix, inverse, c, radius + reach);
        return visibleOnly(near, seen, reach);
    }

    private within(p: P3, req: AimRequest) {
        const s = this.toClient(toVec(p));
        if (!s) return false;
        const radius = req.touch ? SNAP_PX_TOUCH : SNAP_PX_MOUSE;
        return (s.x - req.clientX) ** 2 + (s.y - req.clientY) ** 2 <= radius * radius;
    }

    // Point visé complet : accrochage puis contrainte. null si rien sous le
    // curseur (et pas de contrainte qui donne un point).
    async resolve(req: AimRequest): Promise<AimResult | null> {
        const rect = this.canvasRect();
        const x = (req.clientX - rect.left) / rect.width;
        const y = (req.clientY - rect.top) / rect.height;
        const snapping = aimSettings.snapping && !req.alt;

        let result: AimResult | null = null;
        const idx = snapping ? this.nearestPoint(req) : -1;
        if (idx >= 0) {
            const p = req.snapPoints[idx];
            result = { position: p.clone(), raw: p.clone(), normal: null, snap: 'point', constraint: null, pointIndex: idx };
        } else {
            const patch = await this.picker.pickPatch(x, y);
            if (patch) {
                const raw = patch.center;
                const camDist = raw.distance(patch.cameraPosition);
                const seen = patch.points.map(toP3);
                const ray = this.rayAt(req);

                // Les faces se cherchent dans les centres des splats vus,
                // sans le biais du sélecteur (near-centers.ts) ; à défaut de
                // centres, dans les points du sélecteur.
                const centers = this.centersNear(raw, seen, camDist);
                const useCenters = centers.length >= SNAP_DEFAULTS.minPoints;
                const features = detectSnapFeatures(useCenters ? centers : seen, toP3(raw), {
                    tolerance: useCenters ? centerTolerance(camDist) : snapTolerance(camDist)
                });

                const toCamera = new Vec3().sub2(patch.cameraPosition, raw).normalize();
                const normalOf = (n: P3) => {
                    const v = toVec(n);
                    return v.dot(toCamera) < 0 ? v.mulScalar(-1) : v;
                };
                const surfaceNormal = features.surface ? normalOf(features.surface.n) : null;

                // Sur la face : là où le rayon du curseur la perce.
                let position = raw.clone();
                if (features.surface && ray) {
                    const onFace = rayPlane(ray.origin, ray.dir, features.surface);
                    if (onFace && distance(onFace, toP3(raw)) < 0.25) position = toVec(onFace);
                }
                result = { position, raw: raw.clone(), normal: surfaceNormal, snap: features.surface ? 'surface' : null, constraint: null };

                if (!req.surfaceOnly && snapping) {
                    const edgePoint = features.edge && ray ?
                        closestOnLineToRay(features.edge.line, ray.origin, ray.dir) ?? features.edge.point :
                        features.edge?.point;
                    if (features.corner && this.within(features.corner.point, req)) {
                        result.position = toVec(features.corner.point);
                        result.snap = 'corner';
                    } else if (edgePoint && this.within(edgePoint, req)) {
                        result.position = toVec(edgePoint);
                        result.snap = 'edge';
                    }
                }
            }
        }
        if (!result) {
            const pos = await this.picker.pick(x, y);
            if (pos) result = { position: pos.clone(), raw: pos.clone(), normal: null, snap: null, constraint: null };
        }

        // ARTLIGHT (TKT-468) : la maquette affichée prête ses sommets, puis ses
        // arêtes, avant les angles et arêtes lus dans les splats.
        if (snapping && !req.surfaceOnly && result?.snap !== 'point') {
            const ray = this.rayAt(req);
            const m = ray ? accrocheMaquette(ray.origin, ray.dir) : null;
            if (m && this.within(m.point, req) && (m.sorte === 'sommet' || result?.snap !== 'corner')) {
                const p = toVec(m.point);
                result = { position: p, raw: result?.raw ?? p.clone(), normal: result?.normal ?? null, snap: m.sorte === 'sommet' ? 'corner' : 'edge', constraint: null };
            }
        }

        return this.constrain(result, req);
    }

    // Maj (ou un bouton du téléphone) : d'aplomb ou à plat par rapport au
    // point précédent.
    private constrain(result: AimResult | null, req: AimRequest): AimResult | null {
        const forced = aimSettings.forced;
        if (!req.anchor || (!req.shift && !forced) || result?.snap === 'point') return result;
        const up = verticalAxis(this.global);
        const anchor = req.anchor;
        let kind: 'plumb' | 'level';
        if (forced) {
            kind = forced;
        } else if (result) {
            const d = new Vec3().sub2(result.position, anchor);
            const v = Math.abs(d.dot(up));
            const hz = new Vec3().copy(d).sub(up.clone().mulScalar(d.dot(up))).length();
            kind = v > hz ? 'plumb' : 'level';
        } else {
            kind = 'plumb';
        }

        if (kind === 'plumb') {
            // Un angle ou une arête accrochés donnent la hauteur exacte ;
            // sinon, le point de la verticale le plus proche du rayon visé.
            if (result && (result.snap === 'corner' || result.snap === 'edge')) {
                const h = new Vec3().sub2(result.position, anchor).dot(up);
                return { ...result, position: anchor.clone().add(up.clone().mulScalar(h)), constraint: 'plumb' };
            }
            const ray = screenToRay(this.global.camera, req.clientX - this.canvasRect().left, req.clientY - this.canvasRect().top);
            if (!ray) return result;
            const p = closestOnLineToRay({ p: toP3(anchor), dir: toP3(up) }, toP3(ray.origin), toP3(ray.dir));
            if (!p) return result;
            const raw = result?.raw ?? toVec(p);
            return { position: toVec(p), raw, normal: result?.normal ?? null, snap: result?.snap ?? null, constraint: 'plumb' };
        }
        if (!result) return null;
        const d = new Vec3().sub2(result.position, anchor).dot(up);
        const position = result.position.clone().sub(up.clone().mulScalar(d));
        return { ...result, position, constraint: 'level' };
    }

    // ── Survol ──

    // Pointeur qui bouge sans bouton (ou doigt qui vise) : loupe et repère
    // d'un point déjà posé tout de suite ; angle, arête et contrainte au
    // repos (60 ms).
    hover(req: AimRequest, say: (key: string) => string) {
        loupe.show(req.clientX, req.clientY, req.touch);
        const token = ++this.hoverToken;
        if (this.restTimer) clearTimeout(this.restTimer);
        const idx = aimSettings.snapping && !req.alt ? this.nearestPoint(req) : -1;
        if (idx >= 0) {
            const s = this.toClient(req.snapPoints[idx]);
            loupe.setMarker(s ? { kind: 'point', x: s.x, y: s.y } : null);
            loupe.setConstraint(null);
            this.preview = { position: req.snapPoints[idx].clone(), raw: req.snapPoints[idx].clone(), normal: null, snap: 'point', constraint: null, pointIndex: idx };
            return;
        }
        loupe.setMarker(null);
        this.preview = null;
        this.restTimer = setTimeout(() => {
            this.restTimer = null;
            this.resolve(req).then((r) => {
                if (token !== this.hoverToken) return;
                this.preview = r;
                const s = r && r.snap && r.snap !== 'surface' ? this.toClient(r.position) : null;
                loupe.setMarker(s ? { kind: r.snap, x: s.x, y: s.y } : null);
                loupe.setConstraint(r?.constraint ? say(`aim.${r.constraint}`) : null, req.clientX, req.clientY);
                this.global.app.renderNextFrame = true;
            });
        }, REST_MS);
    }

    // Repère du point retenu, pendant un glisser.
    showResult(r: AimResult | null, req: AimRequest, say: (key: string) => string) {
        loupe.show(req.clientX, req.clientY, req.touch);
        const s = r && r.snap && r.snap !== 'surface' ? this.toClient(r.position) : null;
        loupe.setMarker(s ? { kind: r.snap, x: s.x, y: s.y } : null);
        loupe.setConstraint(r?.constraint ? say(`aim.${r.constraint}`) : null, req.clientX, req.clientY);
    }

    hideHover() {
        this.hoverToken++;
        if (this.restTimer) clearTimeout(this.restTimer);
        this.restTimer = null;
        this.preview = null;
        loupe.hide();
    }
}

export { Aim, aimSettings, onAimSettingsChange, setLoupe, setSnapping, setForcedConstraint, drawSymbol };

export type { AimResult, AimRequest, SnapKind, Constraint };
