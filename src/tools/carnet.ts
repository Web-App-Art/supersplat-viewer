import { getToolContext } from './context';
import type { ToolContext } from './context';
import { copierLien, detail, exporterCsv, exporterDxf, exporterFichier, importerFichier, rapportPdf } from './releves-export';
import type { Releve } from './releves-model';
import { ouvrirReleve } from './releves-router';
import type { Groupe } from './releves-store';
import { natureCle, valeurTexte } from './releves-ui';
import { addNote, addSectionTitle, el } from './shell-dom';
import { PdfDialog } from '../section-pdf';
import { createSegmented } from '../tool-panel';
import type { Global } from '../types';

// ARTLIGHT (outils v2, lot C) : le panneau « Relevés ». Tous les relevés de
// la visite, quel que soit l'outil : filtre par nature, groupes par origine
// (préparés par Artlight, reçus par lien, les vôtres), œil pour masquer,
// renommer, dupliquer, effacer, et les sorties (rapport PDF, lien, CSV, DXF,
// fichier de relevés). Un clic sur un relevé y va ; un relevé de l'appareil
// se rouvre dans son outil. Voir docs/outils-v2.md, §4.

const OWNER = 'carnet';

type Filtre = 'tous' | 'mesure' | 'zone' | 'coupe' | 'point';

const FILTRES: Filtre[] = ['tous', 'mesure', 'zone', 'coupe', 'point'];

const GROUPES: Groupe[] = ['artlight', 'lien', 'vous'];

const ICON_EYE = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/></svg>';
const ICON_EYE_OFF = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2 2l12 12M6.6 6.6a2 2 0 0 0 2.8 2.8M4.2 4.5C2.5 5.7 1.5 8 1.5 8s2.4 4.5 6.5 4.5c1.4 0 2.6-.5 3.6-1.1M7 3.6c.3 0 .7-.1 1-.1 4.1 0 6.5 4.5 6.5 4.5s-.5 1-1.5 2.1"/></svg>';
const ICON_EDIT = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10.5 2.5l3 3L6 13H3v-3z"/></svg>';
const ICON_COPY = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><rect x="5" y="5" width="8.5" height="8.5" rx="1.5"/><path d="M11 3V2.5A1 1 0 0 0 10 1.5H3A1.5 1.5 0 0 0 1.5 3v7a1 1 0 0 0 1 1H3"/></svg>';
const ICON_CROSS = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

const iconButton = (icon: string, title: string, onClick: () => void, className = '') => {
    const button = el('button', `tool-icon-btn ${className}`.trim());
    button.innerHTML = icon;
    button.title = title;
    button.setAttribute('aria-label', title);
    button.addEventListener('click', (event) => {
        event.stopPropagation();
        onClick();
    });
    return button;
};

class Carnet {
    private ctx: ToolContext;

    private global: Global;

    private filtre: Filtre = 'tous';

    private renaming: string | null = null;

    private message: { text: string; warn: boolean } | null = null;

    private pdfDialog: PdfDialog | null = null;

    private fileInput: HTMLInputElement;

    constructor(global: Global) {
        this.global = global;
        this.ctx = getToolContext();
        this.fileInput = document.createElement('input');
        this.fileInput.type = 'file';
        this.fileInput.accept = '.json,application/json';
        this.fileInput.style.display = 'none';
        this.fileInput.addEventListener('change', () => this.importer());
        document.body.appendChild(this.fileInput);

        global.events.on('relevesMode:changed', (open: boolean) => {
            if (open) {
                this.message = null;
                this.render();
            } else {
                this.renaming = null;
                this.ctx.shell.close(OWNER);
            }
        });
        this.ctx.releves.on(() => {
            if (global.state.relevesMode) this.render();
        });
        // Longueurs et repère : les valeurs se réécrivent.
        global.events.on('coords:changed', () => {
            if (global.state.relevesMode) this.render();
        });
    }

    private get say() {
        return this.ctx.say;
    }

    // Relevés que les sorties reprennent : ceux affichés (œil ouvert), du
    // filtre choisi.
    private sortie(): Releve[] {
        return this.ctx.releves.all().filter(r => r.visible && this.passe(r));
    }

    private passe(r: Releve) {
        return this.filtre === 'tous' || r.type === this.filtre;
    }

    private render() {
        const { shell, releves } = this.ctx;
        const say = this.say;
        const body = shell.open(OWNER, say('releves.panel.title'));
        body.textContent = '';
        const tous = releves.all();
        shell.setSummary(OWNER, tous.length ? say('releves.panel.summary', { n: tous.length }) : '');

        if (releves.storageWarning) addNote(body, say(`releves.storage.${releves.storageWarning}`), true);

        // Filtre
        const filtre = el('div', 'shell-field shell-field-wide');
        filtre.appendChild(createSegmented<Filtre>(FILTRES.map(f => ({
            value: f,
            label: say(`releves.filter.${f}`),
            title: f === 'tous' ? undefined : say('releves.filter.count', { n: tous.filter(r => r.type === f).length })
        })), this.filtre, (f) => {
            this.filtre = f;
            this.render();
        }));
        body.appendChild(filtre);

        if (!tous.length) {
            addNote(body, say('releves.panel.empty'));
        } else {
            const groupes = GROUPES.map(g => ({ g, list: tous.filter(r => releves.groupOf(r) === g) })).filter(x => x.list.length);
            const titres = groupes.length > 1 || groupes[0]?.g !== 'vous';
            let rien = true;
            for (const { g, list } of groupes) {
                const visibles = list.filter(r => this.passe(r));
                if (!visibles.length && g !== 'lien') continue;
                rien = false;
                if (titres) addSectionTitle(body, say(`releves.group.${g}`, { n: list.length }));
                if (g === 'lien') {
                    const row = el('div', 'carnet-group-actions');
                    const adopt = el('button', 'tool-btn', say('releves.link.adopt'));
                    adopt.addEventListener('click', () => this.adopter());
                    row.appendChild(adopt);
                    body.appendChild(row);
                }
                const listEl = el('div', 'shell-list carnet-list');
                for (const r of visibles) listEl.appendChild(this.row(r, g === 'vous'));
                body.appendChild(listEl);
            }
            if (rien) addNote(body, say('releves.panel.none-in-filter'));
        }

        // Sorties secondaires
        addSectionTitle(body, say('releves.panel.outputs'));
        const sorties = el('div', 'carnet-outputs');
        const n = this.sortie().length;
        const out = (label: string, title: string, onClick: () => void, needs = true) => {
            const button = el('button', 'tool-btn', label);
            button.title = title;
            button.disabled = needs && n === 0;
            button.addEventListener('click', onClick);
            sorties.appendChild(button);
        };
        out(say('releves.export.csv'), say('releves.export.csv-title'), () => exporterCsv(this.global, this.sortie()));
        out(say('releves.export.dxf'), say('releves.export.dxf-title'), () => exporterDxf(this.global, this.sortie()));
        out(say('releves.export.file'), say('releves.export.file-title'), () => exporterFichier(this.global, this.sortie()));
        out(say('releves.import.button'), say('releves.import.title'), () => this.fileInput.click(), false);
        body.appendChild(sorties);
        addNote(body, say('releves.panel.outputs-note'));
        if (this.message) addNote(body, this.message.text, this.message.warn);

        shell.setActions(OWNER, [
            { label: say('releves.pdf.button'), primary: true, disabled: n === 0, onClick: () => this.openPdf() },
            { label: say('releves.link.button'), disabled: n === 0, title: say('releves.link.title'), onClick: () => this.lien() }
        ]);
    }

    private row(r: Releve, mine: boolean) {
        const { releves } = this.ctx;
        const say = this.say;
        const row = el('div', releves.selectedId === r.id ? 'shell-list-row carnet-row selected' : 'shell-list-row carnet-row');
        if (!r.visible) row.classList.add('hidden-releve');
        row.dataset.releve = r.id;

        row.appendChild(iconButton(r.visible ? ICON_EYE : ICON_EYE_OFF, say(r.visible ? 'releves.row.hide' : 'releves.row.show'), () => {
            releves.setVisible(r.id, !r.visible);
        }, 'carnet-eye'));

        const main = el('button', 'carnet-main');
        main.title = say(mine ? 'releves.row.open' : 'releves.row.go');
        main.addEventListener('click', () => ouvrirReleve(r));
        if (this.renaming === r.id) {
            const input = el('input', 'carnet-rename');
            input.value = r.nom;
            input.placeholder = say('releves.row.name-placeholder');
            input.maxLength = 80;
            const finish = (keep: boolean) => {
                if (this.renaming !== r.id) return;
                this.renaming = null;
                if (keep && input.value.trim() !== r.nom) {
                    this.ctx.track(OWNER, say('history.releve-renamed', { ref: r.ref }), () => 0, () => {}, () => {
                        releves.rename(r.id, input.value);
                    });
                }
                this.render();
            };
            input.addEventListener('keydown', (event) => {
                event.stopPropagation();
                if (event.key === 'Enter') finish(true);
                else if (event.key === 'Escape') finish(false);
            });
            input.addEventListener('blur', () => finish(true));
            const head = el('span', 'carnet-ref', r.ref);
            row.append(head, input);
            setTimeout(() => {
                input.focus();
                input.select();
            });
        } else {
            const head = el('span', 'carnet-head');
            head.append(el('span', 'carnet-ref', r.ref), el('span', 'carnet-name', r.nom || say(`releves.nature.${natureCle(r)}`)));
            const value = el('span', 'carnet-value', valeurTexte(r) || (r.type === 'point' ? detail(this.global, r) : ''));
            main.append(head, value);
            main.addEventListener('dblclick', () => {
                if (!mine) return;
                this.renaming = r.id;
                this.render();
            });
            row.appendChild(main);
        }

        if (mine) {
            row.appendChild(iconButton(ICON_EDIT, say('releves.row.rename'), () => {
                this.renaming = r.id;
                this.render();
            }));
        }
        row.appendChild(iconButton(ICON_COPY, say('releves.row.duplicate'), () => this.dupliquer(r)));
        if (mine) row.appendChild(iconButton(ICON_CROSS, say('releves.row.delete', { ref: r.ref }), () => this.effacer(r)));
        return row;
    }

    private dupliquer(r: Releve) {
        let copie: Releve | null = null;
        this.ctx.track(OWNER, this.say('history.releve-duplicated', { ref: r.ref }), () => 0, () => {}, () => {
            copie = this.ctx.releves.duplicate(r.id);
        });
        if (copie) {
            this.ctx.releves.select(copie.id);
            this.ctx.toast.show(this.say('releves.row.duplicated', { ref: r.ref, copy: copie.ref }));
        }
    }

    private effacer(r: Releve) {
        const label = this.say('history.releve-deleted', { ref: r.ref });
        const done = this.ctx.track(OWNER, label, () => 0, () => {}, () => {
            this.ctx.releves.remove(r.id);
        });
        if (done) this.ctx.toast.show(this.say('releves.row.deleted', { ref: r.ref }), { label: this.say('history.undo'), onClick: () => this.ctx.undo() });
    }

    private adopter() {
        let n = 0;
        this.ctx.track(OWNER, this.say('history.releves-adopted'), () => 0, () => {}, () => {
            n = this.ctx.releves.adoptReceived();
        });
        this.message = { text: this.say('releves.link.adopted', { n }), warn: false };
        this.render();
    }

    private async importer() {
        const file = this.fileInput.files?.[0];
        this.fileInput.value = '';
        if (!file) return;
        const text = await importerFichier(file).catch(() => this.say('releves.import.illisible'));
        this.message = { text, warn: false };
        this.render();
    }

    private async lien() {
        const text = await copierLien(this.global, this.sortie()).catch(() => this.say('releves.link.copy-failed'));
        this.ctx.toast.show(text);
    }

    private openPdf() {
        if (this.pdfDialog) return;
        const releves = this.sortie();
        if (!releves.length) return;
        const parent = document.getElementById('ui') ?? document.body;
        this.pdfDialog = new PdfDialog(parent, {
            title: this.say('releves.pdf.dialog'),
            intro: this.say('releves.pdf.intro', { n: releves.length }),
            onCreate: settings => rapportPdf(this.global, releves, settings),
            onClose: () => {
                this.pdfDialog = null;
            }
        });
    }
}

let carnet: Carnet | null = null;

const initCarnet = (global: Global) => {
    if (!carnet) carnet = new Carnet(global);
    return carnet;
};

export { initCarnet };
