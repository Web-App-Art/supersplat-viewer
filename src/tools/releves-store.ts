// ARTLIGHT (outils v2, lot C) : le carnet de relevés de la visite.
//
// Trois groupes, dans l'ordre du carnet :
// - « Préparés par Artlight » : fichier `releves` de la scène dans le
//   project.json (lecture seule : on les masque, on les duplique) ;
// - « Reçus par lien » : relevés d'une adresse `#releves=` (lecture seule,
//   « Ajouter à mes relevés » les copie chez soi) ;
// - « Les vôtres » : relevés faits sur cet appareil, gardés dans
//   localStorage['artlight.releves.v1:<clé de scène>'], écrits 300 ms après
//   le dernier changement. Stockage refusé ou plein : le carnet vaut pour
//   la visite, et le visiteur en est averti une fois.
//
// Les outils y écrivent leur relevé terminé (upsert) ; overlay.ts, la
// mini-carte et le panneau « Relevés » le lisent. Voir docs/outils-v2.md, §4.

import { fusionnerCarnets } from './releves-fusion';
import {
    cleDe, compteursAuMoins, copieReleve, ecrireCarnet, lireCarnetTexte, nouvelId, refSuivante
} from './releves-model';
import type { CarnetFichier, Compteurs, Origine, Releve, Supprime, Vue } from './releves-model';

const STORAGE_PREFIX = 'artlight.releves.v1:';
const WRITE_DELAY = 300;
const TOMBSTONE_DAYS = 30;

type Groupe = 'artlight' | 'lien' | 'vous';

// Ce qu'un outil donne pour créer ou mettre à jour un relevé : tout sauf
// l'identité, posée par le carnet.
type Identite = 'id' | 'ref' | 'nom' | 'visible' | 'cree' | 'modifie' | 'origine';
type ReleveNeuf = (Releve extends infer R ? R extends Releve ? Omit<R, Identite> : never : never) & {
    id?: string;
    nom?: string;
};

// Photographie de « Les vôtres » pour l'historique (sans la visibilité, qui
// n'est pas un geste qu'on annule).
type StoreSnapshot = { releves: Releve[]; compteurs: Compteurs; supprimes: Supprime[] };

type Change = { kind: 'load' | 'change' | 'visibility' | 'select'; id?: string };

const groupeDe = (origine: Origine): Groupe => (origine === 'artlight' ? 'artlight' : origine === 'lien' ? 'lien' : 'vous');

// Contenu comparé pour savoir si un relevé a vraiment changé (date de
// modification).
const contenu = (r: Releve) => {
    const c = copieReleve(r) as Partial<Releve>;
    delete c.visible;
    delete c.modifie;
    return JSON.stringify(c);
};

// Ce qui reste d'un relevé une fois son identité retirée : de quoi en faire
// un neuf (copie, adoption, import).
const sansIdentite = (r: Releve): ReleveNeuf => {
    const c = copieReleve(r) as Partial<Releve>;
    delete c.id;
    delete c.ref;
    delete c.visible;
    delete c.cree;
    delete c.modifie;
    delete c.origine;
    return { ...c, nom: r.nom } as ReleveNeuf;
};

class RelevesStore {
    private vous: Releve[] = [];

    private recus: Releve[] = [];

    private prepares: Releve[] = [];

    private compteurs: Compteurs = {};

    private supprimes: Supprime[] = [];

    // Visibilité des relevés en lecture seule (préparés, reçus), gardée sur
    // l'appareil avec le reste.
    private masques = new Set<string>();

    private key: string | null = null;

    private timer: ReturnType<typeof setTimeout> | null = null;

    private listeners = new Set<(change: Change) => void>();

    // Stockage indisponible : le carnet ne vaut que pour la visite.
    persistent = true;

    // Raison de la dernière lecture ratée du stockage (pour le dire une fois).
    storageWarning: 'indisponible' | 'plein' | 'illisible' | null = null;

    // Vue courante transmise par le lien d'arrivée.
    linkView: Vue | null = null;

    // Relevé choisi dans le carnet (mis en avant dans la scène et la carte).
    selectedId: string | null = null;

    // ── Lecture ──

    all(): Releve[] {
        return [...this.prepares, ...this.recus, ...this.vous];
    }

    mine(): Releve[] {
        return this.vous;
    }

    received(): Releve[] {
        return this.recus;
    }

    prepared(): Releve[] {
        return this.prepares;
    }

    get(id: string | null | undefined): Releve | null {
        if (!id) return null;
        return this.all().find(r => r.id === id) ?? null;
    }

    isMine(id: string): boolean {
        return this.vous.some(r => r.id === id);
    }

    groupOf(r: Releve): Groupe {
        return groupeDe(r.origine);
    }

    get counters(): Compteurs {
        return { ...this.compteurs };
    }

    on(listener: (change: Change) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private emit(change: Change) {
        for (const listener of [...this.listeners]) {
            try {
                listener(change);
            } catch (err) {
                console.error(err);
            }
        }
    }

    // ── Écriture (« Les vôtres ») ──

    // Crée ou met à jour un relevé de l'appareil. Rend le relevé tel qu'il
    // est gardé. Un relevé neuf reçoit sa référence (M1, S1…) ; une mise à
    // jour garde référence, nom, visibilité et date de création.
    upsert(data: ReleveNeuf): Releve {
        const now = new Date().toISOString();
        const index = data.id ? this.vous.findIndex(r => r.id === data.id) : -1;
        if (index >= 0) {
            const old = this.vous[index];
            const next = { ...data, id: old.id, ref: old.ref, nom: data.nom ?? old.nom, visible: old.visible, cree: old.cree, modifie: old.modifie, origine: old.origine } as Releve;
            if (contenu(next) === contenu(old)) return old;
            next.modifie = now;
            this.vous[index] = next;
            this.changed({ kind: 'change', id: old.id });
            return next;
        }
        const { ref, compteurs } = refSuivante(this.compteurs, cleDe(data as Releve));
        this.compteurs = compteurs;
        const r = { ...data, id: data.id ?? nouvelId(), ref, nom: data.nom ?? '', visible: true, cree: now, modifie: now, origine: 'visiteur' } as Releve;
        this.vous.push(r);
        this.changed({ kind: 'change', id: r.id });
        return r;
    }

    remove(id: string): boolean {
        const index = this.vous.findIndex(r => r.id === id);
        if (index < 0) return false;
        this.vous.splice(index, 1);
        this.supprimes.push({ id, le: new Date().toISOString() });
        if (this.selectedId === id) this.selectedId = null;
        this.changed({ kind: 'change', id });
        return true;
    }

    rename(id: string, nom: string): boolean {
        const r = this.vous.find(x => x.id === id);
        const clean = nom.replace(/\s+/g, ' ').trim().slice(0, 80);
        if (!r || r.nom === clean) return false;
        r.nom = clean;
        r.modifie = new Date().toISOString();
        this.changed({ kind: 'change', id });
        return true;
    }

    // Copie modifiable d'un relevé (de n'importe quel groupe) : nouvelle
    // référence, même nom.
    duplicate(id: string): Releve | null {
        const source = this.get(id);
        if (!source) return null;
        return this.upsert(sansIdentite(source));
    }

    setVisible(id: string, visible: boolean) {
        const mine = this.vous.find(r => r.id === id);
        if (mine) {
            if (mine.visible === visible) return;
            mine.visible = visible;
        } else {
            const other = this.get(id);
            if (!other || other.visible === visible) return;
            other.visible = visible;
            if (visible) this.masques.delete(id);
            else this.masques.add(id);
        }
        this.scheduleWrite();
        this.emit({ kind: 'visibility', id });
    }

    select(id: string | null) {
        if (this.selectedId === id) return;
        this.selectedId = id;
        this.emit({ kind: 'select', id: id ?? undefined });
    }

    // ── Historique ──

    snapshot(): StoreSnapshot {
        return {
            releves: this.vous.map(r => ({ ...copieReleve(r), visible: true })),
            compteurs: { ...this.compteurs },
            supprimes: this.supprimes.slice()
        };
    }

    restore(s: StoreSnapshot) {
        const visibility = new Map(this.vous.map(r => [r.id, r.visible]));
        this.vous = s.releves.map(r => ({ ...copieReleve(r), visible: visibility.get(r.id) ?? true }));
        this.compteurs = { ...s.compteurs };
        this.supprimes = s.supprimes.slice();
        if (this.selectedId && !this.get(this.selectedId)) this.selectedId = null;
        this.changed({ kind: 'change' });
    }

    // ── Groupes en lecture seule ──

    setPrepared(releves: Releve[]) {
        this.prepares = releves.map(r => ({ ...r, origine: 'artlight' as const, visible: r.visible && !this.masques.has(r.id) }));
        this.compteurs = compteursAuMoins(this.compteurs, this.prepares);
        this.emit({ kind: 'load' });
    }

    setReceived(carnet: CarnetFichier) {
        this.recus = carnet.releves.map(r => ({ ...r, origine: 'lien' as const }));
        this.linkView = carnet.vue ?? null;
        this.emit({ kind: 'load' });
    }

    // « Ajouter à mes relevés » : les relevés reçus deviennent les vôtres,
    // renumérotés à la suite des vôtres (une référence reçue peut déjà être
    // prise ici).
    adoptReceived(): number {
        const list = this.recus;
        if (!list.length) return 0;
        for (const r of list) {
            this.upsert(sansIdentite(r));
        }
        this.recus = [];
        this.changed({ kind: 'load' });
        return list.length;
    }

    // Fichier importé : ses relevés rejoignent les vôtres (nouveaux
    // identifiants et références). Rend le nombre ajouté.
    importFile(carnet: CarnetFichier): number {
        let n = 0;
        for (const r of carnet.releves) {
            if (this.vous.length >= 500) break;
            this.upsert(sansIdentite(r));
            n++;
        }
        return n;
    }

    // Fichier de relevés des vôtres (exports, lien).
    toFile(releves: Releve[] = this.vous, vue?: Vue): CarnetFichier {
        return ecrireCarnet(releves, this.compteurs, { cree: new Date().toISOString(), vue });
    }

    // ── Compte du client (lot F) ──

    // Réunit le carnet du compte à celui de l'appareil (relevés « compte »).
    mergeAccount(carnet: CarnetFichier) {
        const fusion = fusionnerCarnets(
            { releves: this.vous, compteurs: this.compteurs, supprimes: this.supprimes },
            { releves: carnet.releves, compteurs: carnet.compteurs, supprimes: carnet.supprimes ?? [] }
        );
        this.vous = fusion.releves.map(r => ({ ...r, origine: 'compte' as const }));
        this.compteurs = fusion.compteurs;
        this.supprimes = fusion.supprimes;
        if (this.selectedId && !this.get(this.selectedId)) this.selectedId = null;
        this.changed({ kind: 'load' });
    }

    // Ce qui part au compte : les vôtres, compteurs et effacements récents.
    accountFile(): CarnetFichier {
        return ecrireCarnet(this.vous, this.compteurs, { supprimes: this.supprimes });
    }

    // ── Stockage sur l'appareil ──

    load(sceneKey: string) {
        this.key = STORAGE_PREFIX + sceneKey;
        let text: string | null = null;
        try {
            text = localStorage.getItem(this.key);
        } catch {
            this.persistent = false;
            this.storageWarning = 'indisponible';
        }
        if (text) {
            const lu = lireCarnetTexte(text);
            if (lu.ok) {
                const now = Date.now();
                this.vous = lu.carnet.releves.filter(r => r.origine === 'visiteur' || r.origine === 'compte');
                this.compteurs = lu.carnet.compteurs;
                this.supprimes = (lu.carnet.supprimes ?? []).filter(s => now - Date.parse(s.le) < TOMBSTONE_DAYS * 86400e3);
                const raw = (() => {
                    try {
                        return JSON.parse(text) as { masques?: unknown };
                    } catch {
                        return {};
                    }
                })();
                if (Array.isArray(raw.masques)) {
                    for (const id of raw.masques.slice(0, 1000)) if (typeof id === 'string') this.masques.add(id);
                }
            } else {
                // Carnet abîmé : on ne l'écrase pas tant que rien ne change,
                // et on le dit.
                this.storageWarning = 'illisible';
            }
        }
        this.emit({ kind: 'load' });
    }

    private changed(change: Change) {
        this.scheduleWrite();
        this.emit(change);
    }

    private scheduleWrite() {
        if (!this.key) return;
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => this.write(), WRITE_DELAY);
    }

    // Écrit tout de suite (fermeture de la page).
    flush() {
        if (!this.timer) return;
        clearTimeout(this.timer);
        this.write();
    }

    private write() {
        this.timer = null;
        if (!this.key || !this.persistent) return;
        const file = ecrireCarnet(this.vous, this.compteurs, { supprimes: this.supprimes });
        const data = { ...file, masques: [...this.masques].slice(0, 1000) };
        try {
            if (!this.vous.length && !this.masques.size && !this.supprimes.length) localStorage.removeItem(this.key);
            else localStorage.setItem(this.key, JSON.stringify(data));
        } catch (err) {
            this.persistent = false;
            this.storageWarning = (err as { name?: string })?.name === 'QuotaExceededError' ? 'plein' : 'indisponible';
            this.emit({ kind: 'load' });
        }
    }
}

let store: RelevesStore | null = null;

const getRelevesStore = (): RelevesStore => {
    if (!store) store = new RelevesStore();
    return store;
};

export { RelevesStore, getRelevesStore, groupeDe };

export type { Groupe, ReleveNeuf, StoreSnapshot, Change };
