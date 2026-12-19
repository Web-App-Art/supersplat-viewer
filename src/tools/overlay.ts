import { worldToScreen } from '../tool-utils';
import type { Global } from '../types';
import { titreDe } from './releves-model';
import type { Releve, Triple } from './releves-model';
import type { RelevesStore } from './releves-store';
import { toVec3, valeurTexte } from './releves-ui';
import { onLengthUnitChange } from './unit-setting';

// ARTLIGHT (outils v2, lot C) : le calque des relevés gardés. Tous les
// relevés visibles du carnet sont dessinés, quel que soit l'outil ouvert
// (aucun aussi), avec leur référence et leur valeur. Le relevé qu'un outil
// est en train de corriger n'y est pas : l'outil le dessine lui-même.
// Un relevé masqué n'est plus dessiné. Voir docs/outils-v2.md, §4.2.

const MINE = { line: 'rgba(190, 242, 100, 0.85)', fill: 'rgba(190, 242, 100, 0.10)' };
const OTHER = { line: 'rgba(45, 212, 191, 0.9)', fill: 'rgba(45, 212, 191, 0.10)' };
const SELECTED = { line: '#ffffff', fill: 'rgba(255, 255, 255, 0.12)' };

type Screen = { x: number; y: number; behind: boolean };

// « M3 · Façade sud » ramené à une étiquette courte.
const titreCourt = (r: Releve) => {
    const t = titreDe(r);
    return t.length > 30 ? `${t.slice(0, 29)}…` : t;
};

const anchor = (s: { x: number; y: number }[]) => {
    if (s.length === 1) return s[0];
    const i = Math.floor((s.length - 1) / 2);
    return { x: (s[i].x + s[i + 1].x) / 2, y: (s[i].y + s[i + 1].y) / 2 };
};

const centroid = (s: { x: number; y: number }[]) => {
    let x = 0;
    let y = 0;
    for (const p of s) {
        x += p.x / s.length;
        y += p.y / s.length;
    }
    return { x, y };
};

const drawTag = (ctx: CanvasRenderingContext2D, text: string, x: number, y: number) => {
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
};

const drawLetter = (ctx: CanvasRenderingContext2D, letter: string, p: { x: number; y: number }, color: string) => {
    ctx.font = 'bold 13px Arial';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const w = Math.max(ctx.measureText(letter).width + 10, 20);
    ctx.fillStyle = 'rgba(9, 9, 11, 0.85)';
    ctx.beginPath();
    ctx.roundRect(p.x - w / 2, p.y - 10, w, 20, 10);
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.fillText(letter, p.x, p.y);
};

class RelevesOverlay {
    private global: Global;

    private store: RelevesStore;

    private canvas: HTMLCanvasElement;

    private editing = new Map<string, string[]>();

    private dirty = true;

    private lastKey = '';

    constructor(global: Global, store: RelevesStore) {
        this.global = global;
        this.store = store;
        this.canvas = document.createElement('canvas');
        this.canvas.id = 'relevesOverlay';
        this.canvas.style.cssText = 'position:fixed;top:0;left:0;pointer-events:none;';
        const ui = document.getElementById('ui') ?? document.body;
        ui.insertBefore(this.canvas, ui.firstChild);

        const invalidate = () => {
            this.dirty = true;
            global.app.renderNextFrame = true;
        };
        store.on(invalidate);
        onLengthUnitChange(invalidate);
        global.events.on('xrMode:changed', invalidate);
        global.app.on('update', () => this.render());
    }

    // L'outil qui corrige un relevé le retire du calque le temps de le faire
    // (l'outil Point dessine tous les vôtres, avec leurs coordonnées).
    setEditing(owner: string, ids: string | string[] | null | undefined) {
        const list = (Array.isArray(ids) ? ids : ids ? [ids] : []).slice().sort();
        const next = list.join('|');
        if ((this.editing.get(owner) ?? []).join('|') === next) return;
        if (list.length) this.editing.set(owner, list);
        else this.editing.delete(owner);
        this.dirty = true;
    }

    private render() {
        const dpr = window.devicePixelRatio || 1;
        const width = window.innerWidth;
        const height = window.innerHeight;
        const m = this.global.camera.getWorldTransform().data;
        let key = `${width}x${height}@${dpr}`;
        for (let i = 0; i < 16; i++) key += `,${m[i].toFixed(5)}`;
        if (!this.dirty && key === this.lastKey) return;
        this.dirty = false;
        this.lastKey = key;

        const canvas = this.canvas;
        if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
            canvas.width = width * dpr;
            canvas.height = height * dpr;
            canvas.style.width = `${width}px`;
            canvas.style.height = `${height}px`;
        }
        const ctx = canvas.getContext('2d');
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        if (this.global.state.xrMode) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        const skip = new Set([...this.editing.values()].flat());
        const selected = this.store.selectedId;
        // Le relevé choisi en dernier, par-dessus les autres.
        const list = this.store.all().filter(r => r.visible && !skip.has(r.id));
        list.sort((a, b) => Number(a.id === selected) - Number(b.id === selected));
        for (const r of list) {
            const colors = r.id === selected ? SELECTED : r.origine === 'artlight' || r.origine === 'lien' ? OTHER : MINE;
            this.drawReleve(ctx, r, colors);
        }
    }

    private project(points: Triple[]): Screen[] {
        return points.map(p => worldToScreen(this.global.camera, toVec3(p)));
    }

    private drawReleve(ctx: CanvasRenderingContext2D, r: Releve, colors: { line: string; fill: string }) {
        const value = valeurTexte(r);
        const tag = value ? `${titreCourt(r)} · ${value}` : titreCourt(r);
        switch (r.type) {
            case 'point': {
                const [s] = this.project([r.position]);
                if (s.behind) return;
                ctx.beginPath();
                ctx.arc(s.x, s.y, 5, 0, Math.PI * 2);
                ctx.fillStyle = colors.line;
                ctx.fill();
                ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';
                ctx.lineWidth = 1.5;
                ctx.stroke();
                drawTag(ctx, tag, s.x, s.y - 16);
                return;
            }
            case 'mesure': {
                const s = this.project(r.points);
                if (s.some(p => p.behind)) return;
                this.polyline(ctx, s, colors.line, false, r.mode === 'angle' ? [3, 4] : [6, 4]);
                this.dots(ctx, s, colors.line);
                const a = anchor(s);
                drawTag(ctx, tag, a.x, a.y);
                return;
            }
            case 'zone': {
                const s = this.project(r.points);
                if (s.length < 2 || s.some(p => p.behind)) return;
                this.polyline(ctx, s, colors.line, true, [], colors.fill);
                for (const hole of r.ouvertures) {
                    const h = this.project(hole);
                    if (!h.some(p => p.behind)) this.polyline(ctx, h, colors.line, true, [4, 3]);
                }
                const c = centroid(s);
                drawTag(ctx, tag, c.x, c.y);
                return;
            }
            default: {
                if (r.mode === 'horizontale') {
                    const s = this.project(r.trace);
                    if (s.length < 2 || s.some(p => p.behind)) return;
                    this.polyline(ctx, s, colors.line, true, [8, 4, 2, 4], colors.fill);
                    const c = centroid(s);
                    drawTag(ctx, tag, c.x, c.y);
                    return;
                }
                const pts = r.mode === 'points' && r.extremites.length >= 2 ? r.extremites : r.trace;
                const s = this.project(pts);
                if (s.length < 2 || s.some(p => p.behind)) return;
                this.polyline(ctx, s, colors.line, false, [10, 4, 2, 4]);
                if (r.mode === 'verticale') {
                    // Les deux lettres aux bouts du trait, comme sur un plan.
                    const letter = r.ref.split('-')[0];
                    drawLetter(ctx, letter, s[0], colors.line);
                    drawLetter(ctx, letter, s[s.length - 1], colors.line);
                    const a = anchor(s);
                    if (r.nom || value) drawTag(ctx, value ? `${r.nom ? r.nom.slice(0, 24) : r.ref} · ${value}` : r.nom.slice(0, 24), a.x, a.y);
                } else {
                    this.dots(ctx, s, colors.line);
                    const a = anchor(s);
                    drawTag(ctx, tag, a.x, a.y);
                }
            }
        }
    }

    private polyline(ctx: CanvasRenderingContext2D, s: Screen[], color: string, closed: boolean, dash: number[], fill?: string) {
        ctx.beginPath();
        s.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
        if (closed) ctx.closePath();
        if (fill) {
            ctx.fillStyle = fill;
            ctx.fill('evenodd');
        }
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.setLineDash(dash);
        ctx.stroke();
        ctx.setLineDash([]);
    }

    private dots(ctx: CanvasRenderingContext2D, s: Screen[], color: string) {
        for (const p of s) {
            ctx.beginPath();
            ctx.arc(p.x, p.y, 3.5, 0, Math.PI * 2);
            ctx.fillStyle = color;
            ctx.fill();
        }
    }
}

let overlay: RelevesOverlay | null = null;

const initRelevesOverlay = (global: Global, store: RelevesStore) => {
    overlay ??= new RelevesOverlay(global, store);
    return overlay;
};

// L'outil signale le relevé qu'il corrige (null quand il le lâche).
const setEditingReleve = (owner: string, ids: string | string[] | null | undefined) => {
    overlay?.setEditing(owner, ids);
};

export { initRelevesOverlay, setEditingReleve, RelevesOverlay };
