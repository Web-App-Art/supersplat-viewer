import { Vec3 } from 'playcanvas';
import type { Entity } from 'playcanvas';

import type { ToolContext, ToolMode } from './context';
import type { ToolPointerHandler } from '../tool-pointer-handler';
import { demanderContour } from './zone-partagee';
import { worldToScreen, drawEdgeLabel, ACCENT_COLOR, accentRgba } from '../tool-utils';

// ARTLIGHT (outils v2, lot D) : ce que Surface, Planéité et Cubature ont en
// commun autour d'une zone : les onglets qui passent de l'une à l'autre, le
// dessin du contour (côtés cotés, ouvertures, aperçu du côté suivant) et la
// fermeture d'un tracé. Voir docs/outils-v2.md, §5.1.

const ZONE_TABS: { mode: ToolMode; key: string }[] = [
    { mode: 'areaMeasureMode', key: 'zone.tab.surface' },
    { mode: 'flatnessMeasureMode', key: 'zone.tab.planeite' },
    { mode: 'volumeMeasureMode', key: 'zone.tab.cubature' }
];

// Les trois onglets en tête du panneau ; changer d'onglet garde la hauteur
// de la feuille et le tracé.
const ongletsZone = (ctx: ToolContext, owner: ToolMode) => {
    ctx.shell.setTabs(owner, ZONE_TABS.map(t => ({
        label: ctx.say(t.key),
        id: t.mode,
        active: t.mode === owner,
        onClick: () => {
            ctx.shell.keepHeightOnce();
            if (t.mode === 'volumeMeasureMode') demanderContour();
            ctx.openTool(t.mode);
        }
    })));
};

// Sommets d'un contour qu'on ferme : un dernier sommet posé sur le
// précédent ou sur le premier (clic de trop avant Entrée) est retiré.
const DOUBLON = 0.02;

const fermerContour = (points: Vec3[]): Vec3[] => {
    const out = points.slice();
    while (out.length > 3) {
        const last = out[out.length - 1];
        if (last.distance(out[out.length - 2]) < DOUBLON || last.distance(out[0]) < DOUBLON) out.pop();
        else break;
    }
    return out;
};

// Le canevas de dessin à la taille de la fenêtre, vidé, en pixels CSS.
const preparerCanevas = (canvas: HTMLCanvasElement): CanvasRenderingContext2D => {
    const dpr = window.devicePixelRatio || 1;
    const width = window.innerWidth;
    const height = window.innerHeight;
    if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
        canvas.width = width * dpr;
        canvas.height = height * dpr;
        canvas.style.width = `${width}px`;
        canvas.style.height = `${height}px`;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return ctx;
};

const dessinerEtiquette = (ctx: CanvasRenderingContext2D, text: string, x: number, y: number, size = 14) => {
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
};

type DessinZone = {
    points: Vec3[];
    ferme: boolean;
    // Tracé en cours : un trait tiré jusqu'au pointeur.
    enCours: boolean;
    souris: { x: number; y: number };
    selection: number;
    handler?: ToolPointerHandler;
    ouvertures?: Vec3[][];
    // Ouverture en cours de tracé (même règle que le contour).
    ouverture?: Vec3[];
    etiquette?: string;
    // Flèche de la pente : du centre vers l'aval, dans le monde.
    pente?: { de: Vec3; vers: Vec3 };
};

const pinceau = (ctx: CanvasRenderingContext2D, pts: { x: number; y: number }[], ferme: boolean) => {
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    if (ferme) ctx.closePath();
};

const dessinerPoints = (ctx: CanvasRenderingContext2D, pts: { x: number; y: number }[], selection: number, couleur = ACCENT_COLOR) => {
    pts.forEach((sp, i) => {
        const sel = i === selection;
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, sel ? 8 : 6, 0, Math.PI * 2);
        ctx.fillStyle = sel ? '#FFFFFF' : couleur;
        ctx.fill();
        ctx.strokeStyle = sel ? couleur : '#FFFFFF';
        ctx.lineWidth = 2;
        ctx.stroke();
    });
};

const fleche = (ctx: CanvasRenderingContext2D, a: { x: number; y: number }, b: { x: number; y: number }) => {
    const dx = b.x - a.x, dy = b.y - a.y;
    const l = Math.hypot(dx, dy);
    if (l < 12) return;
    const ux = dx / l, uy = dy / l;
    ctx.strokeStyle = '#FFFFFF';
    ctx.fillStyle = '#FFFFFF';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x - ux * 8, b.y - uy * 8);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(b.x - ux * 12 - uy * 6, b.y - uy * 12 + ux * 6);
    ctx.lineTo(b.x - ux * 12 + uy * 6, b.y - uy * 12 - ux * 6);
    ctx.closePath();
    ctx.fill();
};

// Le contour, ses côtés cotés, ses ouvertures (en creux) et l'étiquette de
// la valeur au centre.
const dessinerZone = (ctx: CanvasRenderingContext2D, camera: Entity, d: DessinZone) => {
    const pts = d.points;
    if (!pts.length) return;
    const sp = pts.map(p => worldToScreen(camera, p));
    if (sp.some(s => s.behind)) return;

    const ouvertures = (d.ouvertures ?? []).map(o => o.map(p => worldToScreen(camera, p))).filter(o => o.length >= 3 && o.every(s => !s.behind));

    if (d.ferme && sp.length >= 3) {
        // Remplissage pair-impair : les ouvertures restent vides.
        ctx.beginPath();
        sp.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
        ctx.closePath();
        for (const o of ouvertures) {
            o.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
            ctx.closePath();
        }
        ctx.fillStyle = accentRgba(0.2);
        ctx.fill('evenodd');
    }

    ctx.strokeStyle = ACCENT_COLOR;
    ctx.lineWidth = 2;
    pinceau(ctx, sp, d.ferme && sp.length >= 3);
    ctx.stroke();

    if (d.enCours && !d.ouverture) {
        const last = sp[sp.length - 1];
        ctx.beginPath();
        ctx.moveTo(last.x, last.y);
        ctx.lineTo(d.souris.x, d.souris.y);
        ctx.setLineDash([6, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
    }

    // Ouvertures : contour blanc tireté.
    ctx.strokeStyle = '#FFFFFF';
    ctx.setLineDash([5, 4]);
    for (const o of ouvertures) {
        pinceau(ctx, o, true);
        ctx.stroke();
    }
    ctx.setLineDash([]);

    if (d.ouverture?.length) {
        const o = d.ouverture.map(p => worldToScreen(camera, p));
        if (o.every(s => !s.behind)) {
            ctx.strokeStyle = '#FFFFFF';
            ctx.lineWidth = 2;
            pinceau(ctx, o, false);
            ctx.stroke();
            const last = o[o.length - 1];
            ctx.beginPath();
            ctx.moveTo(last.x, last.y);
            ctx.lineTo(d.souris.x, d.souris.y);
            ctx.setLineDash([6, 4]);
            ctx.stroke();
            ctx.setLineDash([]);
            dessinerPoints(ctx, o, -1, '#FFFFFF');
            for (let i = 0; i < o.length - 1; i++) drawEdgeLabel(ctx, d.ouverture[i], d.ouverture[i + 1], o[i], o[i + 1]);
        }
    }

    dessinerPoints(ctx, sp, d.ferme ? d.selection : -1);
    if (d.ferme && d.selection >= 0 && d.selection < pts.length && d.handler) {
        d.handler.renderGizmo(ctx, camera, pts[d.selection]);
    }

    for (let i = 0; i < sp.length - 1; i++) drawEdgeLabel(ctx, pts[i], pts[i + 1], sp[i], sp[i + 1]);
    if (d.ferme && sp.length >= 3) drawEdgeLabel(ctx, pts[pts.length - 1], pts[0], sp[sp.length - 1], sp[0]);

    if (d.ferme && sp.length >= 3) {
        const c = sp.reduce((a, p) => ({ x: a.x + p.x / sp.length, y: a.y + p.y / sp.length }), { x: 0, y: 0 });
        if (d.pente) {
            const a = worldToScreen(camera, d.pente.de);
            const b = worldToScreen(camera, d.pente.vers);
            if (!a.behind && !b.behind) fleche(ctx, { x: a.x, y: a.y + 16 }, { x: b.x, y: b.y + 16 });
        }
        if (d.etiquette) dessinerEtiquette(ctx, d.etiquette, c.x, c.y, 14);
    }
};

// Le prochain clic fermerait-il le contour (près du premier sommet) ?
const RAYON_FERMETURE_SOURIS = 400;
const RAYON_FERMETURE_DOIGT = 484;

const presDuPremier = (camera: Entity, points: Vec3[], x: number, y: number, touch: boolean) => {
    if (points.length < 3) return false;
    const first = worldToScreen(camera, points[0]);
    if (first.behind) return false;
    const dx = x - first.x, dy = y - first.y;
    return dx * dx + dy * dy < (touch ? RAYON_FERMETURE_DOIGT : RAYON_FERMETURE_SOURIS);
};

const versTriple = (v: Vec3): [number, number, number] => [v.x, v.y, v.z];
const versVec3 = (a: ArrayLike<number>) => new Vec3(a[0], a[1], a[2]);

export { ongletsZone, fermerContour, preparerCanevas, dessinerEtiquette, dessinerZone, presDuPremier, versTriple, versVec3 };
export type { DessinZone };
