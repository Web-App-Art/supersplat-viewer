// ARTLIGHT (outils v2, lot F, D5 troisième temps) : la page qui contient le
// visualisateur (site, espace client, CRM) peut lui passer des réglages.
//
// Dans une iframe, le visualisateur annonce `{ type: 'artlight:pret', v: 1 }`
// à sa fenêtre parente ; la page répond `{ type: 'artlight:config',
// relevesPrepares }` (fichier `artlight.releves/1` déposé dans le CRM). Seules
// les pages d'Artlight sont écoutées. L'annonce ne porte rien : n'importe quel
// parent peut la lire.

import { getToolContext } from './context';
import { lireCarnet } from './releves-model';

const ORIGINE_RE = /^https:\/\/(?:(?:www|clients|crm)\.)?(?:preprod\.)?artlight\.fr$/;
const LOCALE_RE = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/;

const origineAcceptee = (origine: string) => ORIGINE_RE.test(origine) || LOCALE_RE.test(origine);

const initHote = () => {
    if (window.parent === window) return;
    window.addEventListener('message', (event) => {
        if (event.source !== window.parent || !origineAcceptee(event.origin)) return;
        const data = event.data as { type?: unknown; relevesPrepares?: unknown } | null;
        if (!data || data.type !== 'artlight:config') return;
        if (data.relevesPrepares) {
            const lu = lireCarnet(data.relevesPrepares, 'artlight');
            if ('carnet' in lu) getToolContext().releves.setPrepared(lu.carnet.releves);
            else console.warn('Relevés préparés de la page : illisibles', lu.raison);
        }
    });
    window.parent.postMessage({ type: 'artlight:pret', v: 1 }, '*');
};

export { initHote, origineAcceptee };
