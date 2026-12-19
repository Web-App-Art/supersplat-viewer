import { Vec3 } from 'playcanvas';

import { ToolPointerHandler } from './tool-pointer-handler';
import { verticalAxis } from './tool-utils';
import { getToolContext } from './tools/context';
import type { ToolContext } from './tools/context';
import { setEditingReleve } from './tools/overlay';
import type { ReleveZone } from './tools/releves-model';
import { enregistrerOuverture } from './tools/releves-router';
import { allerAuReleve, toTriple, toVec3, valeurTexte, vueCourante } from './tools/releves-ui';
import { addDetails, addList, addNote, addRow, addSectionTitle, addUnitField, el } from './tools/shell-dom';
import { area as fmtArea, angle as fmtAngle, count, len, onLengthUnitChange, slope as fmtSlope } from './tools/unit-setting';
import { dessinerZone, fermerContour, ongletsZone, preparerCanevas, presDuPremier, versTriple, versVec3 } from './tools/zone-dessin';
import { aire, aireNette, aireOuverture, aireVueDessus, centroide, longueursCotes, penteZone, perimetre, planZone } from './tools/zone-math';
import { oublierZone, publierZone, zoneAReprendre } from './tools/zone-partagee';
import type { LienZone } from './tools/zone-partagee';
import type { Global } from './types';

// ARTLIGHT (outils v2, lots A et D) : la surface d'une zone.
//
// - On clique les coins ; on ferme par un double-clic, Entrée, ou un clic
//   sur le premier coin.
// - Clic droit court : retire le dernier coin ; Échap : abandonne le tracé.
// - Zone fermée : les coins se glissent ; un clic à côté commence la
//   suivante. La zone est un relevé du carnet (S1, S2…), et elle se lit
//   aussi en Planéité et en Cubature sans la retracer (zone partagée).
// - Lot D : surface sur le plan moyen, nette des ouvertures retirées,
//   surface vue de dessus, pente et son sens, longueur de chaque côté.

type AreaMeasureState = 'idle' | 'placing' | 'closed';

type V3 = [number, number, number];

type Snapshot = {
    state: AreaMeasureState;
    points: V3[];
    ouvertures: V3[][];
    ouverture: V3[] | null;
    id: string | null;
};

const OWNER = 'areaMeasureMode';

const toArr = (v: Vec3): V3 => [v.x, v.y, v.z];

type Lecture = {
    brute: number;
    nette: number;
    perimetre: number;
    dessus: number;
    cotes: number[];
    pente: ReturnType<typeof penteZone>;
    centre: V3;
};

class AreaMeasureTool {
    private global: Global;

    private pointerHandler: ToolPointerHandler;

    private state: AreaMeasureState = 'idle';

    private currentPoints: Vec3[] = [];

    // Ouvertures retirées de la surface (trémie, puits de jour…).
    private ouvertures: Vec3[][] = [];

    // Ouverture en cours de tracé, dans une zone fermée.
    private ouverture: Vec3[] | null = null;

    // Relevé du carnet qui porte la zone fermée.
    private releveId: string | null = null;

    // Zone partagée avec Planéité et Cubature.
    private lien: LienZone | null = null;

    private overlay: HTMLDivElement | null = null;

    private drawCanvas: HTMLCanvasElement | null = null;

    private updateHandler: ((dt: number) => void) | null = null;

    private active = false;

    private detail: HTMLDivElement | null = null;

    private lastKey = '';

    private sidesOpen = false;

    private offUnit: (() => void) | null = null;

    constructor(global: Global) {
        enregistrerOuverture(OWNER, r => r.type === 'zone' && this.openReleve(r));
        this.global = global;
        this.pointerHandler = new ToolPointerHandler(global, {
            owner: OWNER,
            onCanvasClick: (pos, clientX, clientY) => this.handleClick(pos, clientX, clientY),
            getDraggablePoints: () => (this.state === 'closed' && !this.ouverture ? this.currentPoints : []),
            getSnapPoints: () => (this.ouverture ? [...this.currentPoints, ...this.ouverture] : this.currentPoints),
            getAnchor: () => this.anchor(),
            dragOnSurface: () => true,
            isTracing: () => this.state === 'placing' || !!this.ouverture,
            removeLastPoint: () => this.removeLastPoint(),
            abandonTracing: () => this.abandonTracing(),
            closeTracing: () => this.closeTracing(),
            closeLabel: () => this.ctx.say(this.ouverture ? 'history.opening-added' : 'history.area-closed'),
            snapshot: () => this.snapshot(),
            restore: s => this.restore(s as Snapshot),
            clickLabel: () => this.ctx.say(this.clickWillClose() ? (this.ouverture ? 'history.opening-added' : 'history.area-closed') : 'history.point-added')
        });
    }

    private get ctx(): ToolContext {
        return getToolContext();
    }

    private get up(): V3 {
        return toArr(verticalAxis(this.global));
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

        this.adoptSharedZone();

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

        // Une ouverture à moitié tracée ne survit pas à la fermeture.
        this.ouverture = null;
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

    // ── Zone partagée ──

    // À l'ouverture : la zone fermée ou corrigée entre-temps dans Planéité ou
    // Cubature remplace celle qu'on montrait. Une autre zone commence un
    // autre relevé ; celui d'avant reste au carnet.
    private adoptSharedZone() {
        if (this.state === 'placing') return;
        const z = zoneAReprendre(this.lien);
        if (!z) return;
        if (!this.lien || this.lien.id !== z.id) {
            this.sync();
            this.releveId = null;
            this.ouvertures = [];
        }
        this.lien = { id: z.id, version: z.version };
        this.currentPoints = z.points.map(versVec3);
        this.state = 'closed';
        this.pointerHandler.reset();
    }

    private publish() {
        if (this.state !== 'closed' || this.currentPoints.length < 3) return;
        this.lien = publierZone(this.lien, this.currentPoints.map(versTriple));
    }

    // ── Gestes ──

    private anchor(): Vec3 | null {
        if (this.ouverture?.length) return this.ouverture[this.ouverture.length - 1];
        if (this.state === 'placing' && this.currentPoints.length) return this.currentPoints[this.currentPoints.length - 1];
        return null;
    }

    // Le prochain clic fermerait-il le tracé (près de son premier sommet) ?
    private clickWillClose() {
        const touch = this.ctx.isTouch();
        const { mouseX, mouseY } = this.pointerHandler;
        if (this.ouverture) return presDuPremier(this.global.camera, this.ouverture, mouseX, mouseY, touch);
        if (this.state !== 'placing') return false;
        return presDuPremier(this.global.camera, this.currentPoints, mouseX, mouseY, touch);
    }

    private handleClick(pos: Vec3, clientX: number, clientY: number) {
        const touch = this.ctx.isTouch();
        if (this.ouverture) {
            if (presDuPremier(this.global.camera, this.ouverture, clientX, clientY, touch)) {
                this.closeOpening();
                return;
            }
            this.ouverture.push(pos.clone());
        } else if (this.state === 'idle') {
            this.currentPoints = [pos.clone()];
            this.ouvertures = [];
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
            this.lien = null;
            this.currentPoints = [pos.clone()];
            this.ouvertures = [];
            this.state = 'placing';
        } else if (this.state === 'placing') {
            if (presDuPremier(this.global.camera, this.currentPoints, clientX, clientY, touch)) {
                this.closeZone();
                return;
            }
            this.currentPoints.push(pos.clone());
        }
        this.refresh();
    }

    // Entrée, double-clic ou bouton de la consigne.
    private closeTracing() {
        if (this.ouverture) this.closeOpening();
        else this.closeZone();
    }

    private closeZone() {
        if (this.state !== 'placing') return;
        const pts = fermerContour(this.currentPoints);
        if (pts.length < 3) return;
        this.currentPoints = pts;
        this.state = 'closed';
        this.lien = null;
        this.publish();
        this.refresh();
    }

    private closeOpening() {
        if (!this.ouverture) return;
        const pts = fermerContour(this.ouverture);
        if (pts.length < 3) return;
        this.ouvertures.push(pts);
        this.ouverture = null;
        this.refresh();
    }

    private closeFromButton() {
        this.pointerHandler.track(this.ctx.say(this.ouverture ? 'history.opening-added' : 'history.area-closed'), () => this.closeTracing());
    }

    private removeLastPoint() {
        if (this.ouverture) {
            this.ouverture.pop();
            if (!this.ouverture.length) this.ouverture = null;
        } else {
            this.currentPoints.pop();
            if (this.currentPoints.length === 0) this.state = 'idle';
        }
        this.refresh();
    }

    private abandonTracing() {
        if (this.ouverture) {
            this.ouverture = null;
            this.refresh();
            return;
        }
        this.abandon();
    }

    private startOpening() {
        if (this.state !== 'closed' || this.ouverture) return;
        this.pointerHandler.track(this.ctx.say('history.opening-started'), () => {
            this.ouverture = [];
            this.pointerHandler.selectedIndex = -1;
            this.refresh();
        });
    }

    private removeOpening(i: number) {
        this.pointerHandler.track(this.ctx.say('history.opening-removed'), () => {
            this.ouvertures.splice(i, 1);
            this.refresh();
        });
    }

    // ── Lecture ──

    private lecture(): Lecture | null {
        if (this.state !== 'closed' || this.currentPoints.length < 3) return null;
        const pts = this.currentPoints.map(toArr);
        const ouv = this.ouvertures.map(o => o.map(toArr));
        const up = this.up;
        const brute = aire(pts);
        const dessus = Math.max(0, aireVueDessus(pts, up) - ouv.reduce((s, o) => s + aireVueDessus(o, up), 0));
        return {
            brute,
            nette: ouv.length ? aireNette(pts, ouv, up) : brute,
            perimetre: perimetre(pts, true),
            dessus,
            cotes: longueursCotes(pts, true),
            pente: penteZone(pts, up),
            centre: centroide(pts)
        };
    }

    // ── Carnet ──

    // Écrit la zone fermée dans le carnet (ou l'y met à jour). Une zone
    // dont le relevé a été effacé ailleurs est lâchée.
    private sync() {
        const store = this.ctx.releves;
        if (this.releveId && !store.isMine(this.releveId)) {
            this.releveId = null;
            this.currentPoints = [];
            this.ouvertures = [];
            this.ouverture = null;
            this.state = 'idle';
            this.pointerHandler.reset();
            return;
        }
        const l = this.lecture();
        if (!l) return;
        const points = this.currentPoints.map(toTriple);
        const old = store.get(this.releveId);
        const resultats: Record<string, number> = {
            aire: l.nette,
            perimetre: l.perimetre,
            aireDessus: l.dessus
        };
        if (this.ouvertures.length) resultats.aireBrute = l.brute;
        if (l.pente) resultats.pente = l.pente.ratio;
        const r = store.upsert({
            id: this.releveId ?? undefined,
            type: 'zone',
            lecture: 'surface',
            points,
            ouvertures: this.ouvertures.map(o => o.map(toTriple)),
            resultats,
            vue: old?.vue ?? vueCourante(this.global, l.centre)
        });
        this.releveId = r.id;
        this.publish();
    }

    // Rouvre une surface du carnet pour la corriger.
    openReleve(r: ReleveZone) {
        this.sync();
        this.releveId = r.id;
        this.currentPoints = r.points.map(toVec3);
        this.ouvertures = (r.ouvertures ?? []).map(o => o.map(toVec3));
        this.ouverture = null;
        this.state = 'closed';
        this.lien = null;
        this.publish();
        this.pointerHandler.reset();
        this.refresh();
    }

    // Abandonne le tracé ; une surface fermée (« Effacer ») quitte le
    // carnet.
    private abandon() {
        if (this.releveId) this.ctx.releves.remove(this.releveId);
        oublierZone(this.lien);
        this.releveId = null;
        this.lien = null;
        this.currentPoints = [];
        this.ouvertures = [];
        this.ouverture = null;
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
            if (id === this.releveId) {
                this.abandon();
            } else {
                this.ctx.releves.remove(id);
                this.refresh();
            }
        });
        if (done) this.offerUndo();
    }

    private offerUndo() {
        const ctx = this.ctx;
        ctx.toast.show(ctx.say('area.cleared'), { label: ctx.say('history.undo'), onClick: () => ctx.undo() });
    }

    private copyCurrent() {
        const l = this.lecture();
        if (!l) return;
        const text = fmtArea(l.nette);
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
            ouvertures: this.ouvertures.map(o => o.map(toArr)),
            ouverture: this.ouverture ? this.ouverture.map(toArr) : null,
            id: this.releveId
        };
    }

    private restore(s: Snapshot) {
        this.state = s.state;
        this.currentPoints = s.points.map(versVec3);
        this.ouvertures = s.ouvertures.map(o => o.map(versVec3));
        this.ouverture = s.ouverture ? s.ouverture.map(versVec3) : null;
        this.releveId = s.id;
        this.pointerHandler.reset();
        this.publish();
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

    private closeButton(label: string) {
        const close = document.createElement('button');
        close.className = 'tool-btn primary';
        close.textContent = label;
        close.addEventListener('click', () => this.closeFromButton());
        return close;
    }

    private updateHint() {
        const ctx = this.ctx;
        const keys = [
            { key: ctx.say('keys.right-click'), label: ctx.say('keys.remove-point') },
            { key: ctx.say('keys.esc'), label: ctx.say('keys.abandon') }
        ];
        const closeKeys = [{ key: ctx.say('keys.enter'), label: ctx.say('keys.close-zone') }, ...keys];
        const n = this.currentPoints.length;
        if (this.ouverture) {
            const m = this.ouverture.length;
            ctx.hint.set(OWNER, m < 3 ?
                { text: ctx.say('area.hint.opening'), keys: [{ key: ctx.say('keys.esc'), label: ctx.say('keys.abandon-opening') }] } :
                { text: ctx.say('area.hint.opening-close'), keys: closeKeys, extra: [this.closeButton(ctx.say('area.opening-close'))] });
        } else if (this.state === 'idle') {
            ctx.hint.set(OWNER, { step: 1, of: 3, text: ctx.say('area.hint.first') });
        } else if (this.state === 'placing' && n < 3) {
            ctx.hint.set(OWNER, { step: 2, of: 3, text: ctx.say('area.hint.next'), keys });
        } else if (this.state === 'placing') {
            ctx.hint.set(OWNER, { step: 3, of: 3, text: ctx.say('area.hint.close'), keys: closeKeys, extra: [this.closeButton(ctx.say('area.close'))] });
        } else {
            ctx.hint.set(OWNER, { text: ctx.say('area.hint.done'), keys: [{ key: 'Ctrl Z', label: ctx.say('keys.undo') }] });
        }
    }

    private buildPanel() {
        const ctx = this.ctx;
        const body = ctx.shell.open(OWNER, ctx.say('area.title'));
        ongletsZone(ctx, OWNER);
        body.textContent = '';

        this.detail = document.createElement('div');
        this.detail.className = 'shell-detail';
        body.appendChild(this.detail);
        this.lastKey = '';
        this.updateDetail();

        if (this.state === 'closed') {
            addSectionTitle(body, ctx.say('area.openings', { n: this.ouvertures.length }));
            if (this.ouvertures.length) {
                const plan = planZone(this.currentPoints.map(toArr), this.up);
                addList(body, this.ouvertures.map((o, i) => ({
                    name: ctx.say('area.opening', { n: i + 1 }),
                    value: fmtArea(plan ? aireOuverture(o.map(toArr), plan.n) : aire(o.map(toArr))),
                    onDelete: () => this.removeOpening(i)
                })));
            }
            const add = el('button', 'tool-btn', ctx.say(this.ouverture ? 'area.opening-tracing' : 'area.opening-add'));
            add.dataset.action = 'ouverture';
            add.disabled = !!this.ouverture;
            add.addEventListener('click', () => this.startOpening());
            body.appendChild(add);
            addNote(body, ctx.say('area.openings-note'));
        }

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

    // Surface en grand, puis le reste ; refait pendant un glisser
    // (seulement si les coins ont bougé).
    private updateDetail() {
        const ctx = this.ctx;
        const host = this.detail;
        if (!host) return;
        const key = `${this.state}|${this.currentPoints.map(p => `${p.x},${p.y},${p.z}`).join(';')}|${this.ouvertures.length}`;
        if (key === this.lastKey) return;
        this.lastKey = key;
        host.textContent = '';

        const pts = this.currentPoints;
        const l = this.lecture();
        if (!l) {
            ctx.shell.setSummary(OWNER, '');
            addNote(host, ctx.say(this.state === 'idle' ? 'area.empty' : 'area.waiting', { n: pts.length }));
            if (pts.length >= 2) addRow(host, ctx.say('area.traced'), len(perimetre(pts.map(toArr), false)));
            return;
        }

        ctx.shell.setSummary(OWNER, fmtArea(l.nette));
        if (this.ouvertures.length) {
            addRow(host, ctx.say('area.gross'), fmtArea(l.brute));
        }
        addRow(host, ctx.say('area.perimeter'), len(l.perimetre));
        addRow(host, ctx.say('area.top-view'), fmtArea(l.dessus), ctx.say('area.top-view-title'));
        if (l.pente) {
            addRow(host, ctx.say('area.slope'), `${fmtSlope(l.pente.ratio)} · ${fmtAngle(l.pente.angle * 180 / Math.PI)}`, ctx.say('area.slope-title'));
        } else {
            addRow(host, ctx.say('area.slope'), ctx.say('area.slope-steep'));
        }
        const sides = addDetails(host, ctx.say('area.sides', { n: count(l.cotes.length) }), this.sidesOpen, (open) => {
            this.sidesOpen = open;
        });
        l.cotes.forEach((c, i) => addRow(sides, ctx.say('area.side', { n: i + 1 }), len(c)));
        addNote(host, ctx.say('area.plane-note'));
    }

    // ── Rendu ──

    private render() {
        if (!this.drawCanvas) return;
        const ctx2d = preparerCanevas(this.drawCanvas);

        // Les surfaces gardées sont dessinées par le calque des relevés ;
        // celle qu'on corrige ici, par l'outil.
        setEditingReleve(OWNER, this.releveId);

        if (!this.currentPoints.length) return;
        const closed = this.state === 'closed';
        const l = closed ? this.lecture() : null;
        let pente: { de: Vec3; vers: Vec3 } | undefined;
        if (l?.pente?.sens && l.pente.ratio > 0.002) {
            const de = versVec3(l.centre);
            const s = l.pente.sens;
            const portee = Math.min(1, Math.sqrt(l.brute) / 4);
            pente = { de, vers: new Vec3(de.x + s[0] * portee, de.y + s[1] * portee, de.z + s[2] * portee) };
        }
        dessinerZone(ctx2d, this.global.camera, {
            points: this.currentPoints,
            ferme: closed,
            enCours: this.state === 'placing',
            souris: { x: this.pointerHandler.mouseX, y: this.pointerHandler.mouseY },
            selection: this.pointerHandler.selectedIndex,
            handler: this.pointerHandler,
            ouvertures: this.ouvertures,
            ouverture: this.ouverture ?? undefined,
            etiquette: l ? fmtArea(l.nette) : undefined,
            pente
        });
    }
}

export { AreaMeasureTool };
