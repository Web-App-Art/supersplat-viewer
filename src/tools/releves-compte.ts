// ARTLIGHT (outils v2, lot F, D5 quatrième temps) : les relevés gardés dans
// le compte du client.
//
// Une visite ouverte depuis l'espace client porte `relevesApi=<adresse>`
// (hôtes de l'espace client seulement). Au chargement, le visualisateur lit
// les relevés du compte (GET, avec le cookie de session de l'espace) et les
// réunit à ceux de l'appareil ; puis il réécrit le carnet 2 s après chaque
// changement (PUT). Sans session, en aperçu ou hors ligne : rien ne change,
// le carnet de l'appareil reste. Voir docs/outils-v2.md, §6.3.

import { getToolContext } from './context';
import { lireCarnet } from './releves-model';

const DELAI_ECRITURE = 2000;

// Hôtes de l'espace client : production, préprod, développement.
const HOTES = new Set(['clients.artlight.fr', 'clients.preprod.artlight.fr', 'localhost', '127.0.0.1']);

const adresseApi = (): URL | null => {
    const valeur = new URL(location.href).searchParams.get('relevesApi');
    if (!valeur) return null;
    try {
        const url = new URL(valeur);
        const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
        if (!HOTES.has(url.hostname)) return null;
        if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return null;
        return url;
    } catch {
        return null;
    }
};

const initRelevesCompte = async () => {
    const url = adresseApi();
    if (!url) return;
    const ctx = getToolContext();
    const store = ctx.releves;

    let data: { lectureSeule?: unknown; carnet?: unknown } | null = null;
    try {
        const reponse = await fetch(url, { credentials: 'include', headers: { accept: 'application/json' } });
        if (!reponse.ok) return;
        data = await reponse.json();
    } catch {
        return;
    }
    if (!data || typeof data !== 'object') return;

    if (data.carnet) {
        const lu = lireCarnet(data.carnet, 'compte');
        if (lu.ok) store.mergeAccount(lu.carnet);
    }
    if (data.lectureSeule === true) return;

    let dernier = '';
    let timer: ReturnType<typeof setTimeout> | null = null;
    let avertiTrop = false;
    const envoyer = (fermeture = false) => {
        timer = null;
        const corps = JSON.stringify(store.accountFile());
        if (corps === dernier) return;
        fetch(url, {
            method: 'PUT',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: corps,
            keepalive: fermeture && corps.length < 60000
        }).then((reponse) => {
            if (reponse.ok) dernier = corps;
            else if (reponse.status === 413 && !avertiTrop) {
                avertiTrop = true;
                ctx.toast.show(ctx.say('releves.account.too-large'));
            }
        }).catch((): void => undefined);
    };
    const planifier = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => envoyer(), DELAI_ECRITURE);
    };
    store.on((change) => {
        if (change.kind === 'change' || change.kind === 'load') planifier();
    });
    window.addEventListener('pagehide', () => {
        if (!timer) return;
        clearTimeout(timer);
        envoyer(true);
    });
    // le compte reçoit aussi ce que l'appareil avait de plus
    planifier();
    ctx.toast.show(ctx.say('releves.account.linked'));
};

export { initRelevesCompte, adresseApi };
