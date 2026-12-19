// ARTLIGHT (outils v2, lot F, D5 troisième temps) : la page qui contient le
// visualisateur (site, espace client, CRM) peut lui passer des réglages.
//
// Dans une iframe, le visualisateur annonce `{ type: 'artlight:pret', v: 1 }`
// à sa fenêtre parente ; la page répond `{ type: 'artlight:config',
// relevesPrepares }` (fichier `artlight.releves/1` déposé dans le CRM). Seules
// les pages d'Artlight sont écoutées. L'annonce ne porte rien : n'importe quel
// parent peut la lire.
//
// Depuis la maquette sur le relevé (TKT-468), `artlight:config` porte aussi
// `maquettes` (forme `artlight.maquettes/1`), et la page et la visite
// s'échangent des messages `artlight:maquette-*` (docs/maquette-sur-releve.md, §3).

import { getToolContext } from './context';
import { lireCarnet } from './releves-model';

const ORIGINE_RE = /^https:\/\/(?:(?:www|clients|crm)\.)?(?:preprod\.)?artlight\.fr$/;
const LOCALE_RE = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/;

const origineAcceptee = (origine: string) => ORIGINE_RE.test(origine) || LOCALE_RE.test(origine);

// Maquette sur le relevé (TKT-468) : d'autres modules écoutent les messages
// de la page (`artlight:config`, `artlight:maquette-*`) et lui répondent.
// La réponse ne part qu'à l'origine qui a parlé la première, jamais à « * » :
// elle porte une pose et des identifiants de la maquette.
type Ecouteur = (data: Record<string, unknown>) => void;
const ecouteurs = new Map<string, Ecouteur[]>();
let origineHote: string | null = null;
// La configuration arrive parfois avant qu'un module l'écoute : elle est
// gardée et rejouée à qui s'inscrit ensuite.
let derniereConfig: Record<string, unknown> | null = null;

const surMessageHote = (type: string, ecouteur: Ecouteur) => {
    ecouteurs.set(type, [...(ecouteurs.get(type) ?? []), ecouteur]);
    if (type === 'artlight:config' && derniereConfig) ecouteur(derniereConfig);
};

// Vrai si le message est parti (visite dans un cadre d'une page d'Artlight
// qui s'est déjà fait connaître).
const envoyerHote = (message: Record<string, unknown>): boolean => {
    if (window.parent === window || !origineHote) return false;
    window.parent.postMessage(message, origineHote);
    return true;
};

const hoteConnu = () => origineHote !== null;

const initHote = () => {
    if (window.parent === window) return;
    window.addEventListener('message', (event) => {
        if (event.source !== window.parent || !origineAcceptee(event.origin)) return;
        const data = event.data as { type?: unknown; relevesPrepares?: unknown } | null;
        if (!data || typeof data.type !== 'string' || !data.type.startsWith('artlight:')) return;
        origineHote ??= event.origin;
        if (event.origin !== origineHote) return;
        if (data.type === 'artlight:config') derniereConfig = data as Record<string, unknown>;
        for (const ecouteur of ecouteurs.get(data.type) ?? []) ecouteur(data as Record<string, unknown>);
        if (data.type !== 'artlight:config') return;
        if (data.relevesPrepares) {
            const lu = lireCarnet(data.relevesPrepares, 'artlight');
            if ('carnet' in lu) getToolContext().releves.setPrepared(lu.carnet.releves);
            else console.warn('Relevés préparés de la page : illisibles', lu.raison);
        }
    });
    window.parent.postMessage({ type: 'artlight:pret', v: 1 }, '*');
};

export { envoyerHote, hoteConnu, initHote, origineAcceptee, surMessageHote };
