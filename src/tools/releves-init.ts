import { Vec3 } from 'playcanvas';

import { initCarnet } from './carnet';
import { getToolContext } from './context';
import { initHote } from './hote';
import { initRelevesOverlay } from './overlay';
import { initRelevesCompte } from './releves-compte';
import { decoderLien, lireCarnetTexte } from './releves-model';
import type { Vue } from './releves-model';
import { resolveScene } from '../project';
import type { ProjectContext } from '../project';
import type { Global } from '../types';

// ARTLIGHT (lot C) : mise en route du carnet de relevés. Carnet de
// l'appareil pour cette scène, calque commun, relevés reçus par lien
// (#releves=…) et relevés préparés par Artlight (champ `releves` du
// project.json).

const LIEN_RE = /(?:^#|&)releves=([^&]+)/;

// Clé du carnet : le project.json et la scène quand la visite en a un
// (comme les équipements), sinon l'adresse de la scène.
const cleDeScene = (sceneKey?: string): string => {
    const context = (window as any).sse?.project as ProjectContext | undefined;
    if (context?.project?.scenes) {
        const scene = resolveScene(context.project, context.sceneId);
        if (scene) return `${new URL(context.projectParam, location.href).pathname}#${scene.id}`;
    }
    return sceneKey ?? location.pathname;
};

const aller = (global: Global, vue: Vue) => {
    global.events.fire('equipement:goto', new Vec3(...vue.position), new Vec3(...vue.cible));
};

const chargerPrepares = async () => {
    const context = (window as any).sse?.project as ProjectContext | undefined;
    if (!context?.project?.scenes) return;
    const scene = resolveScene(context.project, context.sceneId);
    if (typeof scene?.releves !== 'string') return;
    const url = new URL(scene.releves, new URL(context.projectParam, location.href));
    try {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`${response.status}`);
        const lecture = lireCarnetTexte(await response.text(), 'artlight');
        if ('raison' in lecture) throw new Error(lecture.raison);
        getToolContext().releves.setPrepared(lecture.carnet.releves);
    } catch (err) {
        console.warn('Relevés préparés : fichier illisible', url.href, err);
    }
};

const initReleves = (global: Global, sceneKey?: string) => {
    const ctx = getToolContext();
    const store = ctx.releves;
    store.load(cleDeScene(sceneKey));
    initRelevesOverlay(global, store);
    initCarnet(global);

    // Écriture différée : rien ne se perd en fermant la page juste après un
    // geste.
    const flush = () => store.flush();
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flush();
    });

    if (store.storageWarning) ctx.toast.show(ctx.say(`releves.storage.${store.storageWarning}`));

    // La vue d'un lien s'applique une fois la scène affichée : avant, la vue
    // de départ de la scène la remplacerait.
    let affichee = false;
    let enAttente: Vue | null = null;
    global.events.once('firstFrame', () => {
        affichee = true;
        if (enAttente) aller(global, enAttente);
        enAttente = null;
    });

    const lien = LIEN_RE.exec(location.hash);
    if (lien) {
        decoderLien(decodeURIComponent(lien[1])).then((lecture) => {
            if (!lecture.ok) {
                ctx.toast.show(ctx.say('releves.link.unreadable'));
                return;
            }
            store.setReceived(lecture.carnet);
            ctx.toast.show(ctx.say('releves.link.received', { n: lecture.carnet.releves.length }), {
                label: ctx.say('releves.panel.open'),
                onClick: () => ctx.openCarnet()
            });
            const vue = lecture.carnet.vue;
            if (!vue) return;
            if (affichee) aller(global, vue);
            else enAttente = vue;
        }).catch(() => {
            ctx.toast.show(ctx.say('releves.link.unreadable'));
        });
    }

    chargerPrepares();
    // lot F : réglages de la page qui contient la visite, relevés du compte
    initHote();
    initRelevesCompte();
};

export { initReleves, cleDeScene };
