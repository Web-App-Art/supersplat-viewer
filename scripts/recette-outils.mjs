// ARTLIGHT (outils v2) : recette à l'écran des six outils, sur la scène
// d'essai fabriquée (scripts/scene-essai.mjs), en rendu logiciel.
//
//   node scripts/scene-essai.mjs          # une fois : public/essai/maison
//   npm run build && npm run serve        # dans un autre terminal
//   node scripts/recette-outils.mjs [dossier des captures]
//
// Trois tailles : ordinateur 1440 × 900, téléphone 390 × 844 et 844 × 390
// (au doigt). Ce qu'il vérifie, et qui est la vérité de terrain de la scène :
// la façade sud mesurée entre deux points distants de 8 m lit « 8,00 m »,
// puis « 800 cm » en centimètres ; un clic droit retire un point ; Ctrl+Z et
// Ctrl+Maj+Z ; « Effacer » propose « Annuler » ; aucun mot français en
// anglais ; aucun « Cliquez » ni « Échap » au doigt. Les captures restent à
// regarder : elles disent si la scène reste visible.
//
// Lot B (visée) : loupe et réglages, Maj d'aplomb jusqu'à l'égout (2,60 m),
// hauteur sous plafond (2,50 m), mur à mur (3,46 et 6,00 m), angle des murs
// (90,0°), sommet glissé resté sur le mur, appui long au doigt, et
// l'accrochage aux angles (angle sud-est → tableau de la porte, 3,75 m, dix
// visées sur cinq vues). RECETTE=socle ou RECETTE=visee pour n'en jouer
// qu'une moitié.
//
// Maquette sur le relevé (TKT-468, RECETTE=maquette ; MAQUETTE_PARTIE=hote
// pour la seule page hôte) : trois affichages et rideau, fiche du mur sud,
// Mesure accrochée aux coins de la maquette (8,50 m hors tout), section de
// la maquette dans la Coupe et son DXF (calque COUPE_MAQUETTE), calage par
// trois points d'une pose décalée de 30 cm et 2° (moins de 5 cm et 0,3°),
// liste des maquettes, élément demandé et remarque par la page hôte.
// Voir docs/maquette-sur-releve.md.
//
// Voir docs/outils-v2.md, §2.8 et §3.6.

import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = process.env.RECETTE_URL ?? 'http://localhost:4001/';
const SCENE = 'essai/maison';
const OUT = process.argv[2] ?? 'recette-captures';
mkdirSync(OUT, { recursive: true });

const readSettings = name => JSON.parse(readFileSync(new URL(`../public/${SCENE}/${name}`, import.meta.url), 'utf8'));
const settings = readSettings('settings.json');
// Caméra de départ de la page ouverte (open() la change avec la vue).
let cam = settings.cameras[0].initial;

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'OK  ' : 'ÉCHEC'} ${name}${detail ? ` : ${detail}` : ''}`);
};

// Projection d'un point du monde sur l'écran, depuis la caméra de départ.
// Le champ est horizontal quand l'écran est plus large que haut (viewer.ts),
// vertical sinon ; sa valeur est celle du réglage (fovRange), pas forcément
// celle du settings.json.
let fovDeg = cam.fov;
const project = ([x, y, z], vw, vh) => {
    const [px, py, pz] = cam.position;
    const [tx, ty, tz] = cam.target;
    const f = norm([tx - px, ty - py, tz - pz]);
    const r = norm(cross(f, [0, 1, 0]));
    const u = cross(r, f);
    const d = [x - px, y - py, z - pz];
    const cx = dot(d, r), cy = dot(d, u), cz = dot(d, f);
    const t = Math.tan((fovDeg * Math.PI / 180) / 2);
    const aspect = vw / vh;
    const [tx2, ty2] = vw > vh ? [t, t / aspect] : [t * aspect, t];
    const ndcX = cx / (cz * tx2);
    const ndcY = cy / (cz * ty2);
    return [Math.round((ndcX + 1) / 2 * vw), Math.round((1 - ndcY) / 2 * vh)];
};
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(...a); return a.map(v => v / l); };

// Points de la façade sud (face extérieure z = 3,25), à 0,50 m du sol : sous
// la fenêtre, hors de la porte. On garde les deux plus éloignés qui tombent
// dans la zone libre de l'écran (8,00 m sur ordinateur) ; la distance
// attendue est leur écart.
const FACADE_X = [-4, -3.5, -3, -2.5, -2, -1.5, -1, -0.5, 0, 2, 2.5, 3, 3.5, 4];
const facade = (vw, vh, zone) => {
    const inside = FACADE_X.filter((x) => {
        const [sx, sy] = project([x, 0.5, 3.25], vw, vh);
        return sx > zone.x0 && sx < zone.x1 && sy > zone.y0 && sy < zone.y1;
    });
    const xa = Math.min(...inside), xb = Math.max(...inside);
    return {
        a: project([xa, 0.5, 3.25], vw, vh),
        b: project([xb, 0.5, 3.25], vw, vh),
        metres: xb - xa
    };
};
const fr2 = v => v.toFixed(2).replace('.', ',');

// Lit « 7,98 m » ou « 798 cm » dans le texte du panneau : la valeur en
// mètres, ou null si l'écriture n'est pas celle attendue (virgule, deux
// décimales en mètres, entier en centimètres). La visée elle-même (lot B)
// laisse quelques centimètres d'écart sur une scène fabriquée : on admet 3 cm.
const readLength = (txt, unit) => {
    const t = txt.replace(/\u202f|\u00a0/g, ' ');
    const m = unit === 'm' ? t.match(/(\d+),(\d{2}) m\b/) : t.match(/(\d+) cm\b/);
    if (!m) return null;
    return unit === 'm' ? Number(`${m[1]}.${m[2]}`) : Number(m[1]) / 100;
};
const near = (txt, unit, metres) => {
    const v = readLength(txt, unit);
    return v !== null && Math.abs(v - metres) < 0.035;
};

const ARGS = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];

const open = async (browser, { width, height, touch, lang = 'fr', view = 'settings.json', projet = false }) => {
    cam = readSettings(view).cameras[0].initial;
    const ctx = await browser.newContext({
        viewport: { width, height },
        locale: lang === 'fr' ? 'fr-FR' : 'en-GB',
        hasTouch: touch,
        isMobile: touch,
        deviceScaleFactor: 1
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    // projet : la scène par son project.json, avec la mini-carte (lot C)
    const url = projet ?
        `${BASE}?project=./${SCENE}/project.json&webgl&nointro&lang=${lang}` :
        `${BASE}?content=./${SCENE}/scene.ply&settings=./${SCENE}/${view}&webgl&nointro&lang=${lang}`;
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForFunction(() => !document.querySelector('#controlsWrap')?.classList.contains('hidden'), null, { timeout: 120000 });
    await page.waitForTimeout(5000);
    fovDeg = Number(await page.evaluate(() => document.querySelector('#fovRange')?.value)) || cam.fov;
    return { ctx, page, errors };
};

const text = (page, sel) => page.evaluate(s => document.querySelector(s)?.innerText ?? '', sel);
const visible = (page, sel) => page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
}, sel);
const rect = (page, sel) => page.evaluate((s) => {
    const r = document.querySelector(s)?.getBoundingClientRect();
    return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null;
}, sel);

const TOOLS = [
    ['measure', 'measureMode'],
    ['areaMeasure', 'areaMeasureMode'],
    ['flatnessMeasure', 'flatnessMeasureMode'],
    ['section', 'sectionMode'],
    ['volumeMeasure', 'volumeMeasureMode'],
    ['pointXYZ', 'pointMode']
];

// Visible pour la personne : dans la page et non effacé (opacité).
const shown = (page, sel) => page.evaluate((s) => {
    let el = document.querySelector(s);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    for (; el; el = el.parentElement) {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.1) return false;
    }
    return true;
}, sel);

// Réveille l'interface (elle s'efface sans geste), puis appuie sur le bouton.
const press = async (page, touch, id) => {
    if (!(await shown(page, `#${id}`))) {
        // en haut au milieu : le coin gauche porte la mini-carte, qui garde
        // ses gestes pour elle
        const mid = Math.round((page.viewportSize()?.width ?? 800) / 2);
        if (touch) await page.touchscreen.tap(mid, 5);
        else {
            await page.mouse.move(mid, 20);
            await page.mouse.move(mid + 4, 24);
        }
        await page.waitForTimeout(400);
    }
    if (touch) await page.tap(`#${id}`);
    else await page.click(`#${id}`);
    await page.waitForTimeout(500);
};

const shot = (page, name) => page.screenshot({ path: join(OUT, `${name}.png`) });

const tap = async (page, touch, [x, y]) => {
    if (touch) await page.touchscreen.tap(x, y);
    else await page.mouse.click(x, y);
    await page.waitForTimeout(500);
};

const isOn = (page, id) => page.evaluate(i => document.getElementById(i)?.getAttribute('aria-pressed') === 'true', id);
const setTool = async (page, touch, id, on) => {
    if ((await isOn(page, id)) !== on) await press(page, touch, id);
    await page.waitForTimeout(400);
};
const oneLine = t => t.split('\n').join(' · ');

// Mesure entre deux points ; rend le texte du panneau.
const measure = async (page, touch, pts) => {
    await setTool(page, touch, 'measure', true);
    await tap(page, touch, pts.a);
    await tap(page, touch, pts.b);
    await page.waitForTimeout(600);
    return text(page, '#toolShell');
};

const FRENCH = /\b(Cliquez|Touchez|Effacer|Annuler|Mesure|Surface|Planéité|Cubature|Coupe|Fermer|Aide|Réglages|mètres?|Échap|Entrée)\b/;

const desktop = async (browser) => {
    const vw = 1440, vh = 900;
    const { ctx, page, errors } = await open(browser, { width: vw, height: vh, touch: false });
    const pts = facade(vw, vh, { x0: 40, x1: 1080, y0: 80, y1: 800 });
    await shot(page, 'ordi-01-accueil');

    // Six outils visibles, dans l'ordre de la spec.
    const dock = await page.evaluate(() => [...document.querySelectorAll('#toolDock .dockTool:not(.dockAction):not(.dockReleves)')].map(b => b.id));
    check('ordi : six outils dans la barre', dock.join() === 'measure,areaMeasure,flatnessMeasure,section,volumeMeasure,pointXYZ', dock.join());

    // D2 : sans outil ouvert, la barre s'efface après 4 s sans geste ; un
    // outil ouvert la garde.
    await page.mouse.move(10, 10);
    await page.waitForTimeout(5500);
    check('ordi : sans outil, la barre s\'efface après 4 s', !(await shown(page, '#toolDock')));
    await setTool(page, false, 'measure', true);
    await page.mouse.move(12, 12);
    await page.waitForTimeout(5500);
    check('ordi : outil ouvert, la barre reste après 5 s', await shown(page, '#toolDock'));
    await setTool(page, false, 'measure', false);

    // Chaque outil : bouton allumé, consigne, un seul outil à la fois.
    for (const [id] of TOOLS) {
        await setTool(page, false, id, true);
        await page.waitForTimeout(300);
        const on = await page.evaluate(() => [...document.querySelectorAll('#toolDock [aria-pressed="true"]')].map(b => b.id));
        const hint = await text(page, '#toolHint');
        check(`ordi : ${id} seul allumé, consigne`, on.join() === id && hint.length > 5, oneLine(hint).slice(0, 90));
        await shot(page, `ordi-02-${id}`);
        await setTool(page, false, id, false);
    }

    // D3 : un clic droit bref retire le dernier point ; Ctrl+Z le remet,
    // Ctrl+Maj+Z le retire de nouveau.
    await setTool(page, false, 'measure', true);
    await tap(page, false, pts.a);
    const step = async () => (await text(page, '#toolHint .tool-hint-step')) || '';
    // En rendu logiciel, la visée (lecture du voisinage du clic) peut passer
    // la demi-seconde : on attend que le point soit posé.
    await page.waitForFunction(() => document.querySelector('#toolHint .tool-hint-step')?.textContent === '2/2', null, { timeout: 5000 }).catch(() => {});
    const s1 = await step();
    await page.mouse.click(700, 300, { button: 'right' });
    await page.waitForTimeout(500);
    const s2 = await step();
    check('ordi : clic droit retire le point', s1 === '2/2' && s2 === '1/2', `${s1} → ${s2}`);
    await page.keyboard.press('Control+z');
    await page.waitForTimeout(400);
    const s3 = await step();
    await page.keyboard.press('Control+Shift+z');
    await page.waitForTimeout(400);
    const s4 = await step();
    check('ordi : Ctrl+Z puis Ctrl+Maj+Z', s3 === '2/2' && s4 === '1/2', `${s3} puis ${s4}`);
    await setTool(page, false, 'measure', false);

    // Façade sud : 8,00 m dans le panneau et sur l'étiquette.
    const panel = await measure(page, false, pts);
    check(`ordi : façade sud lue ${fr2(pts.metres)} m (± 3 cm)`, near(panel, 'm', pts.metres), oneLine(panel).slice(0, 60));
    await shot(page, 'ordi-03-facade');

    // Unité : centimètres, la mesure en cours se relit.
    await setTool(page, false, 'measure', false);
    await press(page, false, 'settings');
    await shot(page, 'ordi-04-reglages');
    await page.click('#unitsChoices button:nth-child(2)');
    await page.waitForTimeout(300);
    await press(page, false, 'settings');
    let panelCm = '';
    await setTool(page, false, 'measure', true);
    panelCm = await text(page, '#toolShell');
    if (!/\d\s?cm/.test(panelCm)) panelCm = await measure(page, false, pts);
    check(`ordi : façade sud lue ${Math.round(pts.metres * 100)} cm (± 3 cm)`, near(panelCm, 'cm', pts.metres), oneLine(panelCm).slice(0, 80));
    await shot(page, 'ordi-05-cm');

    // « Effacer » propose « Annuler », qui rend la mesure.
    const cleared = await page.evaluate(() => {
        const b = [...document.querySelectorAll('#toolShell button')].find(x => /Effacer/.test(x.innerText));
        b?.click();
        return !!b;
    });
    await page.waitForTimeout(400);
    const toast = await text(page, '#toolToast');
    check('ordi : Effacer propose Annuler', cleared && /Annuler/.test(toast), oneLine(toast));
    await shot(page, 'ordi-06-toast');
    await page.evaluate(() => [...document.querySelectorAll('#toolToast button')].find(x => /Annuler/.test(x.innerText))?.click());
    await page.waitForTimeout(500);
    const restored = await text(page, '#toolShell');
    check('ordi : Annuler rend la mesure', /\d\s?cm/.test(restored), oneLine(restored).slice(0, 60));

    check('ordi : aucune erreur de page', errors.length === 0, errors.join(' | '));
    await ctx.close();
};

const phone = async (browser, vw, vh, tag) => {
    const portrait = vw < vh;
    const { ctx, page, errors } = await open(browser, { width: vw, height: vh, touch: true });
    const pts = facade(vw, vh, portrait ?
        { x0: 30, x1: vw - 30, y0: 140, y1: vh - 280 } :
        { x0: 90, x1: vw * 0.56 - 30, y0: 70, y1: vh - 70 });
    await shot(page, `${tag}-01-accueil`);
    await page.touchscreen.tap(5, vh / 2);
    await page.waitForTimeout(400);
    check(`${tag} : barre d'outils visible au toucher`, await shown(page, '#toolDock'));

    for (const [id] of TOOLS) {
        await setTool(page, true, id, true);
        await page.waitForTimeout(300);
        const hint = await text(page, '#toolHint');
        check(`${tag} : ${id} sans mot de clavier`, hint.length > 5 && !/Cliquez|clic|Échap|Entrée|Maj/.test(hint), oneLine(hint).slice(0, 90));
        await shot(page, `${tag}-02-${id}`);
        await setTool(page, true, id, false);
    }

    // La feuille repliée laisse au moins 70 % de la scène (debout).
    const panel = await measure(page, true, pts);
    check(`${tag} : façade lue ${fr2(pts.metres)} m (± 3 cm)`, near(panel, 'm', pts.metres), oneLine(panel).slice(0, 80));
    if (portrait) {
        const sheet = await rect(page, '#toolShell');
        const hintR = await rect(page, '#toolHint');
        const free = (sheet.y - (hintR ? hintR.y + hintR.h : 0)) / vh;
        check(`${tag} : scène libre ≥ 70 % (feuille repliée)`, free >= 0.7, `${Math.round(free * 100)} %`);
    }
    await shot(page, `${tag}-03-mesure`);

    // La poignée : moitié puis plein écran.
    const handle = await rect(page, '#toolShell .tool-shell-handle');
    if (handle && handle.w) await tap(page, true, [handle.x + handle.w / 2, handle.y + handle.h / 2]);
    const half = await rect(page, '#toolShell');
    if (portrait) check(`${tag} : la poignée ouvre la feuille`, half && half.h > vh * 0.3, `${Math.round((half?.h ?? 0) / vh * 100)} % de l'écran`);
    await shot(page, `${tag}-04-feuille`);
    await setTool(page, true, 'measure', false);

    // Menu du téléphone (debout) : réglages, aide.
    if (portrait) {
        await press(page, true, 'phoneMenu');
        await page.waitForTimeout(400);
        check(`${tag} : le menu montre les réglages`, await shown(page, '#settings'));
        await shot(page, `${tag}-05-menu`);
        await press(page, true, 'phoneMenu');
    }
    check(`${tag} : aucune erreur de page`, errors.length === 0, errors.join(' | '));
    await ctx.close();
};

const english = async (browser) => {
    const vw = 1440, vh = 900;
    const { ctx, page } = await open(browser, { width: vw, height: vh, touch: false, lang: 'en' });
    const pts = facade(vw, vh, { x0: 40, x1: 1080, y0: 80, y1: 800 });
    const found = [];
    for (const [id] of TOOLS) {
        if (id === 'measure') await measure(page, false, pts);
        else await setTool(page, false, id, true);
        const all = await page.evaluate(() => document.querySelector('#ui')?.innerText ?? document.body.innerText);
        const m = all.match(FRENCH);
        if (m) found.push(`${id} : ${m[0]}`);
        if (id === 'measure') await shot(page, 'en-01-measure');
        await setTool(page, false, id, false);
    }
    check('anglais : aucun mot français', found.length === 0, found.join(' | '));
    await ctx.close();
};

// ── Lot B : viser juste (docs/outils-v2.md, §3.6) ──

// Rayon de l'écran vers la scène (inverse de project) : origine et direction.
const unproject = ([sx, sy], vw, vh) => {
    const [px, py, pz] = cam.position;
    const [tx, ty, tz] = cam.target;
    const f = norm([tx - px, ty - py, tz - pz]);
    const r = norm(cross(f, [0, 1, 0]));
    const u = cross(r, f);
    const t = Math.tan((fovDeg * Math.PI / 180) / 2);
    const aspect = vw / vh;
    const [tx2, ty2] = vw > vh ? [t, t / aspect] : [t * aspect, t];
    const nx = (sx / vw) * 2 - 1, ny = 1 - (sy / vh) * 2;
    return { o: cam.position, d: norm([0, 1, 2].map(k => f[k] + nx * tx2 * r[k] + ny * ty2 * u[k])) };
};
const hitZ = ({ o, d }, z) => {
    const k = (z - o[2]) / d[2];
    return [o[0] + k * d[0], o[1] + k * d[1], z];
};
const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

// Valeur lue en tête du panneau (le résumé), en mètres ou en degrés.
const summary = page => text(page, '#toolShell .tool-shell-summary');
const readMetres = (t) => {
    const m = t.replace(/\u202f|\u00a0/g, ' ').match(/(\d+),(\d{2}) m\b/);
    return m ? Number(`${m[1]}.${m[2]}`) : null;
};
const readDegrees = (t) => {
    const m = t.match(/(\d+),(\d)°/);
    return m ? Number(`${m[1]}.${m[2]}`) : null;
};
const fmt = v => (v === null ? '—' : fr2(v));

// Attend qu'une mesure soit lue (mesure par sonde : asynchrone).
const waitSummary = async (page, re, timeout = 15000) => {
    await page.waitForFunction(r => new RegExp(r).test(document.querySelector('#toolShell .tool-shell-summary')?.textContent ?? ''),
        re.source, { timeout }).catch(() => {});
    return summary(page);
};
const setMode = async (page, mode) => {
    await page.click(`#toolShell [data-mode="${mode}"]`);
    await page.waitForTimeout(300);
};
const clearMeasure = async (page) => {
    await page.evaluate(() => [...document.querySelectorAll('#toolShell button')].find(x => /Effacer/.test(x.innerText))?.click());
    await page.waitForTimeout(300);
};
const click = async (page, [x, y], shift = false) => {
    await page.mouse.move(x - 8, y - 8);
    await page.mouse.move(x, y, { steps: 3 });
    await page.waitForTimeout(250);
    if (shift) await page.keyboard.down('Shift');
    await page.mouse.click(x, y);
    if (shift) await page.keyboard.up('Shift');
    await page.waitForTimeout(400);
};
const off = ([x, y], dx, dy) => [x + dx, y + dy];

// Vues de l'angle sud-est, pour l'accrochage aux angles : un angle est la
// rencontre de trois faces VUES (façade, pignon, trottoir ou toit).
// Vues de trois quarts face, où le tableau de la porte (25 cm) se voit.
const VUES_SE = [
    { position: [9.5, 5.5, 11.5], target: [2.5, 0.8, 3] },
    { position: [7, 2.5, 12], target: [2.5, 0.8, 3] },
    { position: [8, 4, 12.5], target: [2.5, 0.8, 3] },
    { position: [5.5, 1.6, 11], target: [2.5, 0.8, 3] },
    { position: [7, 3, 10], target: [2.5, 0.8, 3] }
];
const writeView = (name, camera) => {
    const v = structuredClone(settings);
    v.cameras = [{ initial: { ...camera, fov: 55 } }];
    writeFileSync(new URL(`../public/${SCENE}/${name}`, import.meta.url), JSON.stringify(v));
};

const viseeAngles = async (browser) => {
    const vw = 1440, vh = 900;
    const lus = [];
    for (let i = 0; i < VUES_SE.length; i++) {
        const name = `vue-se-${i + 1}.json`;
        writeView(name, VUES_SE[i]);
        const { ctx, page, errors } = await open(browser, { width: vw, height: vh, touch: false, view: name });
        await setTool(page, false, 'measure', true);
        await setMode(page, 'line');
        // Pied de l'angle sud-est, pied du tableau de la porte (x = 0,5) :
        // deux rencontres de trois faces, 3,75 m l'une de l'autre.
        const angle = project([4.25, 0, 3.25], vw, vh);
        const porte = project([0.5, 0, 3.25], vw, vh);
        for (const [dx, dy] of [[5, -4], [-4, 5]]) {
            await click(page, off(angle, dx, dy));
            await click(page, off(porte, -dx, dy));
            const v = readMetres(await waitSummary(page, /\d,\d{2} m/));
            lus.push(v);
            if (i === 0 && dx === 5) await shot(page, 'visee-01-angle');
            await clearMeasure(page);
        }
        if (errors.length) check(`visée : vue ${i + 1} sans erreur de page`, false, errors.join(' | '));
        await ctx.close();
        rmSync(new URL(`../public/${SCENE}/${name}`, import.meta.url), { force: true });
    }
    const bons = lus.filter(v => v !== null && Math.abs(v - 3.75) <= 0.0101).length;
    check(`visée : accrochage aux angles, angle sud-est → porte 3,75 m (± 1 cm), ${lus.length} visées sur ${VUES_SE.length} vues`,
        bons === lus.length, lus.map(fmt).join(' · '));
};

const viseeDehors = async (browser) => {
    const vw = 1440, vh = 900;
    const { ctx, page, errors } = await open(browser, { width: vw, height: vh, touch: false });
    await setTool(page, false, 'measure', true);
    await setMode(page, 'line');

    // Loupe : au survol, visible, jamais sur la cible.
    const cible = project([-2.5, 0.5, 3.25], vw, vh);
    await page.mouse.move(cible[0] - 10, cible[1]);
    await page.mouse.move(cible[0], cible[1], { steps: 4 });
    await page.waitForTimeout(600);
    const loupe = await rect(page, '#toolLoupe');
    const loupeVue = await shown(page, '#toolLoupe');
    const couvre = loupe && cible[0] >= loupe.x && cible[0] <= loupe.x + loupe.w && cible[1] >= loupe.y && cible[1] <= loupe.y + loupe.h;
    check('visée : loupe au survol, à côté de la cible', loupeVue && !couvre, loupe ? `${Math.round(loupe.w)} px` : 'absente');
    await shot(page, 'visee-02-loupe');

    // Réglages : la loupe s'éteint et se rallume.
    await setTool(page, false, 'measure', false);
    await press(page, false, 'settings');
    const ligne = await shown(page, '#loupeRow') && await shown(page, '#snapRow');
    await page.click('#loupeRow');
    await page.waitForTimeout(200);
    await press(page, false, 'settings');
    await setTool(page, false, 'measure', true);
    await page.mouse.move(cible[0] + 20, cible[1]);
    await page.mouse.move(cible[0], cible[1], { steps: 4 });
    await page.waitForTimeout(600);
    const eteinte = !(await shown(page, '#toolLoupe'));
    await setTool(page, false, 'measure', false);
    await press(page, false, 'settings');
    await page.click('#loupeRow');
    await press(page, false, 'settings');
    check('visée : réglages « Loupe » et « Accrochage », la loupe s\'éteint', ligne && eteinte);
    check('visée : aucune erreur de page (dehors)', errors.length === 0, errors.join(' | '));
    await ctx.close();
};

// À hauteur d'homme, face à la façade sud : l'égout (arête façade / toit,
// sous le débord) se voit d'en bas, jamais d'en haut.
const viseeAplomb = async (browser) => {
    const vw = 1440, vh = 900;
    // x = 3,0 : hors de la terrasse du lot D (x de −6 à 0), entre la porte et
    // l'angle est.
    writeView('vue-face.json', { position: [3.0, 1.6, 9], target: [3.0, 1.4, 3] });
    const { ctx, page, errors } = await open(browser, { width: vw, height: vh, touch: false, view: 'vue-face.json' });
    await setTool(page, false, 'measure', true);
    await setMode(page, 'line');

    // Pied de façade (arête façade / trottoir), puis Maj près de l'égout :
    // d'aplomb, l'arête de l'égout donne la hauteur.
    const pied = project([3.0, 0, 3.25], vw, vh);
    const egout = project([3.0, 2.6, 3.25], vw, vh);
    await click(page, off(pied, 2, -3));
    await page.keyboard.down('Shift');
    await page.mouse.move(egout[0] + 6, egout[1] + 5, { steps: 3 });
    await page.waitForTimeout(400);
    await shot(page, 'visee-03-aplomb');
    const repere = await text(page, '.tool-constraint');
    await page.mouse.click(egout[0] + 6, egout[1] + 5);
    await page.keyboard.up('Shift');
    await page.waitForTimeout(400);
    const h = readMetres(await waitSummary(page, /\d,\d{2} m/));
    check('visée : Maj d\'aplomb, pied → égout 2,60 m (± 1 cm)', h !== null && Math.abs(h - 2.6) <= 0.0101, `${fmt(h)} m · ${oneLine(repere)}`);
    await clearMeasure(page);

    check('visée : aucune erreur de page (face)', errors.length === 0, errors.join(' | '));
    await ctx.close();
    rmSync(new URL(`../public/${SCENE}/vue-face.json`, import.meta.url), { force: true });
};

const viseeSejour = async (browser) => {
    const vw = 1440, vh = 900;
    const { ctx, page, errors } = await open(browser, { width: vw, height: vh, touch: false, view: 'sejour.json' });
    await setTool(page, false, 'measure', true);

    // Hauteur sous plafond : un clic au sol.
    await setMode(page, 'height');
    await click(page, project([-2.6, 0, 1.2], vw, vh));
    const h = readMetres(await waitSummary(page, /\d,\d{2} m/));
    check('visée : hauteur sous plafond 2,50 m (± 1 cm)', h !== null && Math.abs(h - 2.5) <= 0.0101, `${fmt(h)} m`);
    await shot(page, 'visee-04-hauteur');
    await clearMeasure(page);

    // Mur à mur : mur ouest → cloison (3,46 m), mur sud → mur nord (6,00 m).
    await setMode(page, 'wall');
    await click(page, project([-4, 1.0, 1.6], vw, vh));
    const w1 = readMetres(await waitSummary(page, /\d,\d{2} m/));
    await shot(page, 'visee-05-mur-a-mur');
    await clearMeasure(page);
    await click(page, project([-2.3, 0.5, 3], vw, vh));
    const w2 = readMetres(await waitSummary(page, /\d,\d{2} m/));
    await clearMeasure(page);
    check('visée : mur à mur 3,46 m et 6,00 m (± 1 cm)',
        w1 !== null && Math.abs(w1 - 3.46) <= 0.0101 && w2 !== null && Math.abs(w2 - 6) <= 0.0101, `${fmt(w1)} m · ${fmt(w2)} m`);

    // Angle : mur ouest puis mur sud, d'équerre.
    await setMode(page, 'angle');
    await click(page, project([-4, 1.2, 1.4], vw, vh));
    await click(page, project([-3.3, 0.5, 3], vw, vh));
    const angle = await waitSummary(page, /\d+,\d°/);
    const a = readDegrees(angle);
    const shell = await text(page, '#toolShell');
    check('visée : angle des murs 90,0°, « d\'équerre »', a !== null && Math.abs(a - 90) <= 0.05 && /équerre/i.test(shell), `${angle} · ${/D'équerre\s*Oui/i.test(shell.replace(/\n/g, ' ')) ? 'd\'équerre' : oneLine(shell).slice(0, 80)}`);
    await shot(page, 'visee-06-angle');
    await clearMeasure(page);

    // Un sommet déplacé reste sur le mur : on le glisse le long du mur sud.
    await setMode(page, 'line');
    const a3 = [-3.5, 0.5, 3], b3 = [-2.4, 0.5, 3];
    await click(page, project(a3, vw, vh));
    await click(page, project(b3, vw, vh));
    const avant = await waitSummary(page, /\d,\d{2} m/);
    const bs = project(b3, vw, vh);
    const drop = [bs[0] + 70, bs[1] - 8];
    await page.mouse.move(bs[0], bs[1]);
    await page.waitForTimeout(200);
    await page.mouse.down();
    await page.mouse.move(drop[0], drop[1], { steps: 12 });
    await page.waitForTimeout(300);
    await page.mouse.up();
    // Le dernier pointage (rendu logiciel : lent) pose le point : on attend
    // que la valeur ne bouge plus.
    let stable = '', prev = null;
    for (let k = 0; k < 20 && stable !== prev; k++) {
        prev = stable;
        await page.waitForTimeout(500);
        stable = await summary(page);
    }
    const attendu = dist3(a3, hitZ(unproject(drop, vw, vh), 3));
    const lu = readMetres(await summary(page));
    check(`visée : sommet glissé, resté sur le mur (${fr2(attendu)} m attendus, ± 2 cm)`, lu !== null && Math.abs(lu - attendu) <= 0.02, `${fmt(lu)} m (avant : ${avant}, 1,10 m attendus)`);
    await shot(page, 'visee-07-glisse');
    check('visée : aucune erreur de page (séjour)', errors.length === 0, errors.join(' | '));
    await ctx.close();
};

const viseeTelephone = async (browser) => {
    const vw = 390, vh = 844;
    const { ctx, page, errors } = await open(browser, { width: vw, height: vh, touch: true });
    await page.touchscreen.tap(5, vh / 2);
    await page.waitForTimeout(400);
    await setTool(page, true, 'measure', true);

    // Appui long : la loupe paraît, au-dessus du doigt.
    const cdp = await ctx.newCDPSession(page);
    const p = project([1.0, 0.5, 3.25], vw, vh);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: p[0], y: p[1] }] });
    await page.waitForTimeout(900);
    const loupe = await rect(page, '#toolLoupe');
    const vue = await shown(page, '#toolLoupe');
    await shot(page, 'visee-08-tel-loupe');
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(800);
    const couvre = loupe && p[0] >= loupe.x && p[0] <= loupe.x + loupe.w && p[1] >= loupe.y && p[1] <= loupe.y + loupe.h;
    check('visée tel : appui long, loupe hors du doigt', vue && !couvre, loupe ? `loupe à ${Math.round(p[1] - (loupe.y + loupe.h))} px au-dessus` : 'absente');

    // Feuille ouverte : « Point suivant » libre, d'aplomb, à plat.
    const handle = await rect(page, '#toolShell .tool-shell-handle');
    if (handle && handle.w) await tap(page, true, [handle.x + handle.w / 2, handle.y + handle.h / 2]);
    const feuille = await text(page, '#toolShell');
    check('visée tel : boutons D\'aplomb et À plat', /D'aplomb/.test(feuille) && /À plat/.test(feuille), oneLine(feuille).slice(0, 120));
    await shot(page, 'visee-09-tel-feuille');
    check('visée tel : aucune erreur de page', errors.length === 0, errors.join(' | '));
    await ctx.close();
};

// RECETTE=socle, visee, ou les parties une à une (dehors, aplomb, sejour,
// telephone, angles), séparées par des virgules.
// ── Lot C : carnet de relevés (docs/outils-v2.md, §4.8) ──

const rows = page => page.evaluate(() => [...document.querySelectorAll('#toolShell .carnet-row')].map(r => ({
    id: r.dataset.releve,
    text: r.innerText.replace(/\s+/g, ' ').trim(),
    hidden: r.classList.contains('hidden-releve')
})));
const openCarnet = async (page, touch = false) => {
    if (!(await isOn(page, 'releves'))) await press(page, touch, 'releves');
    await page.waitForTimeout(400);
};
const download = async (page, action) => {
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), action()]);
    const path = join(OUT, `carnet-${dl.suggestedFilename()}`);
    await dl.saveAs(path);
    return { name: dl.suggestedFilename(), text: readFileSync(path, 'latin1'), path };
};
const clickButton = async (page, label) => {
    await page.evaluate((l) => {
        const b = [...document.querySelectorAll('#toolShell button')].find(x => x.textContent.trim() === l);
        b?.click();
    }, label);
    await page.waitForTimeout(500);
};

const carnet = async (browser) => {
    const vw = 1440, vh = 900;
    const { ctx, page, errors } = await open(browser, { width: vw, height: vh, touch: false, projet: true });
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
    const pts = facade(vw, vh, { x0: 40, x1: 1080, y0: 80, y1: 800 });

    // Une mesure et un point s'inscrivent dans le carnet.
    await measure(page, false, pts);
    await setTool(page, false, 'measure', false);
    await setTool(page, false, 'pointXYZ', true);
    await tap(page, false, project([0, 1.2, 3.25], vw, vh));
    await page.waitForTimeout(600);
    await setTool(page, false, 'pointXYZ', false);
    const badge = await text(page, '#relevesCount');
    check('carnet : le bouton Relevés compte 2 relevés', badge.trim() === '2', badge);
    await openCarnet(page);
    let list = await rows(page);
    check('carnet : M1 et P1 listés', list.length === 2 && /^M1\b/.test(list.find(r => r.text.startsWith('M1'))?.text ?? '') && list.some(r => r.text.startsWith('P1')), list.map(r => r.text).join(' | '));
    const m1 = list.find(r => r.text.startsWith('M1'));
    check(`carnet : M1 lit ${fr2(pts.metres)} m (± 3 cm)`, near(m1?.text ?? '', 'm', pts.metres), m1?.text);
    await shot(page, 'carnet-01-panneau');

    // Rechargement : le carnet reste sur l'appareil.
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => !document.querySelector('#controlsWrap')?.classList.contains('hidden'), null, { timeout: 120000 });
    await page.waitForTimeout(4000);
    await openCarnet(page);
    list = await rows(page);
    check('carnet : relevés retrouvés après rechargement', list.length === 2, list.map(r => r.text).join(' | '));

    // Masquer, renommer, effacer puis annuler.
    await page.click(`#toolShell .carnet-row[data-releve="${m1.id}"] .carnet-eye`);
    await page.waitForTimeout(300);
    list = await rows(page);
    check('carnet : l\'œil masque M1', list.find(r => r.id === m1.id)?.hidden === true);
    await page.click(`#toolShell .carnet-row[data-releve="${m1.id}"] .carnet-eye`);
    const p1 = list.find(r => r.text.startsWith('P1'));
    await page.click(`#toolShell .carnet-row[data-releve="${p1.id}"] button[title="Renommer"]`);
    await page.waitForTimeout(300);
    await page.keyboard.type('Seuil');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    list = await rows(page);
    check('carnet : P1 renommé « Seuil »', /P1 Seuil/.test(list.find(r => r.id === p1.id)?.text ?? ''), list.find(r => r.id === p1.id)?.text);
    await page.click(`#toolShell .carnet-row[data-releve="${p1.id}"] button[title="Effacer P1"]`);
    await page.waitForTimeout(300);
    const toastText = await text(page, '#toolToast');
    list = await rows(page);
    check('carnet : P1 effacé, avec « Annuler »', list.length === 1 && /Annuler/.test(toastText), toastText);
    await page.keyboard.press('Control+z');
    await page.waitForTimeout(500);
    list = await rows(page);
    check('carnet : Ctrl+Z rend P1 et son nom', list.length === 2 && list.some(r => /P1 Seuil/.test(r.text)), list.map(r => r.text).join(' | '));

    // Les sorties.
    const csv = await download(page, () => clickButton(page, 'Tableau (CSV)'));
    check('carnet : CSV avec M1 et P1', /\nM1;/.test(csv.text) && /\nP1;Seuil;/.test(csv.text), csv.name);
    const dxf = await download(page, () => clickButton(page, 'Dessin (DXF)'));
    check('carnet : DXF avec les calques des relevés', dxf.text.includes('RELEVES_MESURES') && dxf.text.includes('RELEVES_POINTS') && dxf.text.includes('AcDb3dPolyline') === false && dxf.text.includes('LINE'), dxf.name);
    const json = await download(page, () => clickButton(page, 'Fichier de relevés'));
    let carnetLu = null;
    try {
        carnetLu = JSON.parse(readFileSync(json.path, 'utf8'));
    } catch { /* illisible */ }
    check('carnet : fichier de relevés lisible (2 relevés)', carnetLu?.format === 'artlight.releves/1' && carnetLu.releves.length === 2, json.name);
    await clickButton(page, 'Rapport PDF');
    const pdf = await download(page, () => page.click('.section-pdf-create'));
    check('carnet : rapport PDF', pdf.text.startsWith('%PDF') && /\/Count 2\b/.test(pdf.text), `${pdf.name}, ${Math.round(pdf.text.length / 1024)} Ko`);

    // Lien : une autre fenêtre (sans le carnet de cet appareil) reçoit les
    // relevés et la vue.
    await clickButton(page, 'Copier le lien');
    await page.waitForTimeout(800);
    const lien = await page.evaluate(() => navigator.clipboard.readText());
    check('carnet : lien copié avec les relevés', /#.*releves=/.test(lien) && lien.length < 6200, `${lien.length} caractères`);
    await shot(page, 'carnet-02-sorties');

    // Rouvrir M1 depuis le carnet : l'outil Mesure s'ouvre sur lui.
    await page.click(`#toolShell .carnet-row[data-releve="${m1.id}"] .carnet-main`);
    await page.waitForTimeout(1500);
    const reopened = await isOn(page, 'measure');
    const sum = await summary(page);
    check('carnet : M1 se rouvre dans Mesure', reopened && near(sum, 'm', pts.metres), oneLine(sum).slice(0, 60));
    await setTool(page, false, 'measure', false);

    // Mini-carte : les relevés s'y dessinent, M1 choisi en blanc.
    await page.click('#minimap .minimap-compact');
    await page.waitForTimeout(800);
    const traits = await page.evaluate(() => {
        const c = document.querySelector('#minimap .minimap-panel canvas');
        if (!c) return { lime: 0, blanc: 0 };
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let lime = 0, blanc = 0;
        for (let i = 0; i < d.length; i += 4) {
            if (d[i] > 160 && d[i] < 215 && d[i + 1] > 225 && d[i + 2] > 70 && d[i + 2] < 130) lime++;
            if (d[i] > 245 && d[i + 1] > 245 && d[i + 2] > 245) blanc++;
        }
        return { lime, blanc };
    });
    await shot(page, 'carnet-05-carte');
    check('carnet : relevés sur la mini-carte', traits.lime > 5 && traits.blanc > 20, `${traits.lime} px verts, ${traits.blanc} px blancs`);
    await page.click('#minimap .minimap-close');
    await page.waitForTimeout(300);
    check('carnet : aucune erreur de page', errors.length === 0, errors.join(' | '));

    const autre = await browser.newContext({ viewport: { width: vw, height: vh }, locale: 'fr-FR', deviceScaleFactor: 1 });
    const page2 = await autre.newPage();
    const errors2 = [];
    page2.on('pageerror', e => errors2.push(e.message));
    await page2.goto(lien, { waitUntil: 'load' });
    await page2.waitForFunction(() => !document.querySelector('#controlsWrap')?.classList.contains('hidden'), null, { timeout: 120000 });
    await page2.waitForTimeout(4000);
    const recu = await text(page2, '#toolToast');
    check('lien : relevés reçus annoncés', /2 relevé\(s\) reçu\(s\)/.test(recu), recu);
    await openCarnet(page2);
    const shell2 = await text(page2, '#toolShell');
    check('lien : groupe « Reçus par lien »', /Reçus par lien \(2\)/i.test(shell2) && /Seuil/.test(shell2), oneLine(shell2).slice(0, 100));
    await shot(page2, 'carnet-03-lien');
    await clickButton(page2, 'Ajouter à mes relevés');
    const shell3 = await text(page2, '#toolShell');
    check('lien : « Ajouter à mes relevés » les fait vôtres', !/Reçus par lien/.test(shell3) && (await rows(page2)).length === 2, oneLine(shell3).slice(0, 100));

    // Import du fichier dans cette autre fenêtre : deux relevés de plus.
    await page2.setInputFiles('input[type=file][accept=".json,application/json"]', json.path);
    await page2.waitForTimeout(800);
    check('import : deux relevés ajoutés', (await rows(page2)).length === 4, (await rows(page2)).map(r => r.text.split(' ')[0]).join(' '));
    check('lien : aucune erreur de page', errors2.length === 0, errors2.join(' | '));
    await autre.close();
    await ctx.close();

    // Téléphone : le bouton Relevés reste dans la barre, le panneau s'ouvre
    // en feuille basse, sans mot de clavier.
    const tel = await open(browser, { width: 390, height: 844, touch: true });
    await tel.page.touchscreen.tap(5, 422);
    await tel.page.waitForTimeout(400);
    check('tel : bouton Relevés visible', await shown(tel.page, '#releves'));
    await openCarnet(tel.page, true);
    const telText = await text(tel.page, '#toolShell');
    check('tel : panneau Relevés sans mot de clavier', /Relevés/i.test(telText) && !/Cliquez|clic|Échap|Entrée|Maj/.test(telText), oneLine(telText).slice(0, 90));
    await shot(tel.page, 'carnet-04-tel');
    await tel.ctx.close();

    // Anglais : aucun mot français dans le panneau.
    const en = await open(browser, { width: vw, height: vh, touch: false, lang: 'en' });
    await openCarnet(en.page);
    const enText = await en.page.evaluate(() => document.querySelector('#ui')?.innerText ?? '');
    const m = enText.match(/\b(Relevés|Mesure|Exporter|Importer|Copier|Rapport|Tous|Coupes?)\b/);
    check('anglais : panneau Relevés sans mot français', !m, m?.[0]);
    await en.ctx.close();
};


// ── Lot D : une zone lue en surface, planéité et cubature ──

// Nombre lu en tête du panneau, dans l'unité donnée (m², m³).
const readUnit = (t, unit) => {
    const m = t.replace(/\u202f|\u00a0/g, ' ').match(new RegExp(`(\\d+(?: \\d{3})*),(\\d+) ${unit}`));
    return m ? Number(`${m[1].replace(/ /g, '')}.${m[2]}`) : null;
};
const sol = (u, v) => -0.05 + 0.03 * u + 0.02 * Math.sin(v * 0.6);
const tab = async (page, mode) => {
    await page.click(`#toolShell .tool-shell-tabs [data-tab="${mode}"]`);
    await page.waitForTimeout(800);
};
const shellRow = (page, label) => page.evaluate((l) => {
    const row = [...document.querySelectorAll('#toolShell .shell-row, #toolShell tr, #toolShell .tool-row')].find(r => r.innerText.startsWith(l));
    return row?.innerText ?? '';
}, label);
const contour = async (page, pts, vw, vh, fin = 'entree') => {
    for (let i = 0; i < pts.length; i++) {
        const xy = project(pts[i], vw, vh);
        if (fin === 'double' && i === pts.length - 1) {
            await page.mouse.move(xy[0] - 8, xy[1] - 8);
            await page.mouse.move(xy[0], xy[1], { steps: 3 });
            await page.waitForTimeout(250);
            await page.mouse.dblclick(xy[0], xy[1]);
            await page.waitForTimeout(600);
        } else {
            await click(page, xy);
        }
    }
    if (fin === 'entree') {
        await page.keyboard.press('Enter');
        await page.waitForTimeout(800);
    }
};

const zones = async (browser) => {
    const vw = 1440, vh = 900;
    const { ctx, page, errors } = await open(browser, { width: vw, height: vh, touch: false, view: 'terrasse.json' });

    // Terrasse : quatre coins, Entrée ferme ; 15,60 m².
    await setTool(page, false, 'areaMeasure', true);
    const D = [[-6, 0.15, 4.25], [0, 0.15, 4.25], [0, 0.15, 6.85], [-6, 0.15, 6.85]];
    await contour(page, D, vw, vh);
    const brute = readUnit(await waitSummary(page, /m²/), 'm²');
    check('zone : terrasse lue 15,60 m² (± 0,10)', brute !== null && Math.abs(brute - 15.6) <= 0.1, fmt(brute));
    const pente = await text(page, '#toolShell');
    check('zone : pente et vue de dessus affichées', /Pente/i.test(pente) && /Vue de dessus/i.test(pente) && /Côtés \(4\)/i.test(pente), oneLine(pente).slice(0, 160));
    await shot(page, 'zone-01-terrasse');

    // Trappe retirée : 14,60 m², brute 15,60.
    await page.click('#toolShell [data-action="ouverture"]');
    await page.waitForTimeout(400);
    const H = [[-3, 0.15, 5], [-2, 0.15, 5], [-2, 0.15, 6], [-3, 0.15, 6]];
    await contour(page, H, vw, vh);
    const nette = readUnit(await summary(page), 'm²');
    const shellTxt = await text(page, '#toolShell');
    check('zone : trappe retirée, 14,60 m² (± 0,10)', nette !== null && Math.abs(nette - 14.6) <= 0.1 && /Ouvertures retirées \(1\)/i.test(shellTxt) && /Surface brute/i.test(shellTxt), `${fmt(nette)} · ${oneLine(shellTxt).slice(0, 120)}`);
    await shot(page, 'zone-02-trappe');

    // Ctrl+Z rend la trappe, Ctrl+Maj+Z la retire de nouveau.
    await page.keyboard.press('Control+z');
    await page.waitForTimeout(500);
    const sansTrappe = readUnit(await summary(page), 'm²');
    await page.keyboard.press('Control+Shift+z');
    await page.waitForTimeout(500);
    const avecTrappe = readUnit(await summary(page), 'm²');
    check('zone : annuler rend la trappe', sansTrappe !== null && Math.abs(sansTrappe - brute) < 0.01 && Math.abs(avecTrappe - nette) < 0.01, `${fmt(sansTrappe)} puis ${fmt(avecTrappe)}`);

    // Onglets : la même zone lue en planéité puis en cubature.
    const tabs = await page.evaluate(() => [...document.querySelectorAll('#toolShell .tool-shell-tabs button')].map(b => b.innerText));
    check('zone : onglets Surface, Planéité, Cubature', tabs.join() === 'Surface,Planéité,Cubature', tabs.join());
    await tab(page, 'flatnessMeasureMode');
    await page.waitForFunction(() => /Écart type|Amplitude/.test(document.querySelector('#toolShell')?.innerText ?? ''), null, { timeout: 30000 }).catch(() => {});
    const plan = await text(page, '#toolShell');
    check('zone : Planéité reprend la zone', await isOn(page, 'flatnessMeasure') && /Écart type|Amplitude/.test(plan), oneLine(plan).slice(0, 120));
    await shot(page, 'zone-03-planeite');
    await tab(page, 'volumeMeasureMode');
    const v = readUnit(await waitSummary(page, /m³/, 30000), 'm³');
    // dessus de la terrasse à 0,15 au-dessus du sol autour : 15,60 × 0,15 ≈ 2,34 m³
    // (le contour est celui de la terrasse, la trappe n'est retirée qu'en surface)
    check('zone : Cubature reprend la zone (≈ 2,3 m³)', await isOn(page, 'volumeMeasure') && v !== null && v > 1.8 && v < 2.8, fmt(v));
    await shot(page, 'zone-04-cubature-terrasse');
    check('zone : aucune erreur de page (terrasse)', errors.length === 0, errors.join(' | '));
    await ctx.close();

    // Tas : contour de dix points sur le sol (en pente), fermé par un
    // double-clic ; 3,78 m³ vrais, à 5 % près, depuis trois vues.
    const tas = [];
    for (const vue of ['tas-1.json', 'tas-2.json', 'tas-3.json']) {
        const t = await open(browser, { width: vw, height: vh, touch: false, view: vue });
        await setTool(t.page, false, 'volumeMeasure', true);
        // la Cubature s'ouvre en Boîte : le tas se mesure au Contour
        await t.page.click('#toolShell .volume-forme button:nth-child(2)');
        await t.page.waitForTimeout(400);
        const pts = Array.from({ length: 10 }, (_, k) => {
            const a = k / 10 * 2 * Math.PI;
            const u = 7.2 + 2.2 * Math.cos(a), w = 6.0 + 2.2 * Math.sin(a);
            return [u, sol(u, w), w];
        });
        await contour(t.page, pts, vw, vh, 'double');
        await t.page.waitForFunction(() => document.querySelector('#toolShell [data-fiabilite]')?.dataset.fiabilite === 'fiable', null, { timeout: 60000 }).catch(() => {});
        const val = readUnit(await waitSummary(t.page, /m³/, 30000), 'm³');
        const fiab = await t.page.evaluate(() => document.querySelector('#toolShell [data-fiabilite]')?.dataset.fiabilite ?? '');
        tas.push(val);
        check(`zone : tas (${vue}) lu 3,78 m³ à 5 % près`, val !== null && Math.abs(val - 3.78) / 3.78 <= 0.05, `${fmt(val)} · ${fiab}`);
        if (vue === 'tas-1.json') {
            const ref = await text(t.page, '#toolShell');
            check('zone : référence « Sol autour » et sa note', /Sol autour/.test(ref) && /Plan ajusté sur/.test(ref), oneLine(ref).slice(0, 160));
            await shot(t.page, 'zone-05-tas');
            // Altitude : le plan horizontal à la hauteur du pied du tas.
            await t.page.click('#toolShell .volume-reference button:nth-child(3)');
            await t.page.waitForTimeout(400);
            await t.page.fill('#toolShell input[data-field="altitude"]', '0.20');
            await t.page.press('#toolShell input[data-field="altitude"]', 'Enter');
            await t.page.waitForTimeout(1500);
            const alt = await text(t.page, '#toolShell');
            check('zone : référence Altitude, remblai et déblai', /Au-dessus/.test(alt) && /En dessous/.test(alt) && /en moyenne à/.test(alt), oneLine(alt).slice(0, 200));
            await shot(t.page, 'zone-06-altitude');
        }
        check(`zone : aucune erreur de page (${vue})`, t.errors.length === 0, t.errors.join(' | '));
        await t.ctx.close();
    }
    const ok = tas.every(x => x !== null);
    const ecart = ok ? (Math.max(...tas) - Math.min(...tas)) / 3.78 : 1;
    check('zone : trois vues du tas à 2 % l\'une de l\'autre', ok && ecart <= 0.02, tas.map(fmt).join(' · '));
};

// Cubature en Boîte (décision du 19/12/2026, §5.2 bis) : la Cubature s'ouvre
// en Boîte, un clic pose une boîte d'un mètre, ses faces se tirent, et le
// volume est celui de la matière dans la boîte au-dessus de son fond.
const dimsBoite = async (page) => {
    const t = (await shellRow(page, 'Dimensions')).replace(/\u202f|\u00a0/g, ' ');
    const m = [...t.matchAll(/(\d+),(\d+) m/g)].map(x => Number(`${x[1]}.${x[2]}`));
    return m.length === 3 ? m : null;
};
const boite = async (browser) => {
    const vw = 1440, vh = 900;
    const { ctx, page, errors } = await open(browser, { width: vw, height: vh, touch: false, view: 'terrasse.json' });
    await setTool(page, false, 'volumeMeasure', true);
    const formes = await page.evaluate(() => [...document.querySelectorAll('#toolShell .volume-forme button')].map(b => `${b.innerText}:${b.getAttribute('aria-pressed')}`));
    check('boîte : la Cubature s\'ouvre en Boîte, Contour au choix', formes.join() === 'Boîte:true,Contour:false', formes.join());
    const consigne = await text(page, '#toolHint');
    check('boîte : la consigne dit de cliquer le sol', /boîte s'y pose/.test(consigne), oneLine(consigne));

    // Sur la terrasse, loin de la trappe : rien au-dessus du fond.
    const P = [-5, 0.15, 5.5];
    await click(page, project(P, vw, vh).map(Math.round));
    const v0 = readUnit(await waitSummary(page, /m³/, 30000), 'm³');
    const d0 = await dimsBoite(page);
    check('boîte : un clic pose une boîte de 1 × 1 × 1 m', d0 && d0.every(x => Math.abs(x - 1) < 0.005), d0?.join(' × ') ?? '—');
    check('boîte : posée sur une surface plate, elle lit ≈ 0 m³', v0 !== null && v0 < 0.05, fmt(v0));
    await page.mouse.move(...project([-5.3, 0.15, 5.2], vw, vh).map(Math.round), { steps: 4 });
    await page.waitForTimeout(500);
    check('boîte : posée, plus de loupe au survol', !(await shown(page, '#toolLoupe')));
    await shot(page, 'boite-01-posee');

    // Le fond (poignée -y) tiré vers le bas : la boîte prend l'épaisseur
    // de la terrasse sous son dessus, soit 1 × 1 × (h − 1).
    const fond = project(P, vw, vh).map(Math.round);
    await page.mouse.move(fond[0], fond[1]);
    await page.mouse.down();
    await page.mouse.move(fond[0], fond[1] + 15, { steps: 4 });
    await page.mouse.move(fond[0], fond[1] + 30, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(400);
    const v1 = readUnit(await waitSummary(page, /m³/, 30000), 'm³');
    await page.waitForTimeout(1500);
    const v1b = readUnit(await summary(page), 'm³');
    const d1 = await dimsBoite(page);
    const attendu = d1 ? d1[0] * d1[1] * (d1[2] - 1) : null;
    check('boîte : fond tiré, le volume suit l\'épaisseur ajoutée', d1 && d1[2] > 1.05 && v1b !== null && Math.abs(v1b - attendu) <= 0.03 + 0.1 * attendu, `${d1?.join(' × ') ?? '—'} · ${fmt(v1)} puis ${fmt(v1b)} pour ${fmt(attendu)}`);
    await shot(page, 'boite-02-fond-tire');

    // Annuler rend la boîte d'un mètre.
    await page.keyboard.press('Control+z');
    await page.waitForTimeout(800);
    const d2 = await dimsBoite(page);
    check('boîte : annuler rend la boîte d\'un mètre', d2 && Math.abs(d2[2] - 1) < 0.005, d2?.join(' × ') ?? '—');

    // Orientation : le curseur tourne la boîte sans changer ses dimensions.
    await page.evaluate(() => {
        const r = document.querySelector('#toolShell input[data-field="rotation"]');
        r.value = '30';
        r.dispatchEvent(new Event('input', { bubbles: true }));
        r.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.waitForTimeout(1500);
    const rot = await text(page, '#toolShell');
    check('boîte : l\'orientation suit le curseur', /30\s*°/.test(rot) && /m³/.test(await summary(page)), oneLine(rot).slice(0, 160));

    // Contour : le tracé et ses onglets.
    await page.click('#toolShell .volume-forme button:nth-child(2)');
    await page.waitForTimeout(600);
    const c = await text(page, '#toolShell');
    const tabs = await page.evaluate(() => [...document.querySelectorAll('#toolShell .tool-shell-tabs button')].map(b => b.innerText));
    check('boîte : « Contour » ouvre le tracé, avec ses onglets', /ficelle/i.test(`${c} ${await text(page, '#toolHint')}`) && tabs.join() === 'Surface,Planéité,Cubature', `${tabs.join()} · ${oneLine(c).slice(0, 120)}`);
    await page.click('#toolShell .volume-forme button:nth-child(1)');
    await page.waitForTimeout(600);
    const d3 = await dimsBoite(page);
    check('boîte : revenir à « Boîte » retrouve la boîte posée', d3 !== null && Math.abs(d3[2] - 1) < 0.005, d3?.join(' × ') ?? '—');
    await shot(page, 'boite-03-tournee');
    check('boîte : aucune erreur de page', errors.length === 0, errors.join(' | '));
    await ctx.close();
};

// Lot D, Coupe « profil d'abord » (R12) : le profil prend la largeur, les
// réglages dans un volet, la vue ne bouge pas à la pose, clic sur le profil
// sans mesure tant que « Mesurer » est éteint, « Voir de face ».
// Part des pixels qui changent entre deux captures, au-dessus d'une ligne.
const changement = (page, a, b, yMax) => page.evaluate(async ([a64, b64, y1]) => {
    const lire = async (b) => {
        const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b}`)).blob());
        const c = new OffscreenCanvas(img.width, img.height);
        const g = c.getContext('2d');
        g.drawImage(img, 0, 0);
        return g.getImageData(0, 0, img.width, Math.min(img.height, y1)).data;
    };
    const [p, q] = [await lire(a64), await lire(b64)];
    let n = 0;
    for (let i = 0; i < p.length; i += 4) {
        if (Math.abs(p[i] - q[i]) + Math.abs(p[i + 1] - q[i + 1]) + Math.abs(p[i + 2] - q[i + 2]) > 40) n++;
    }
    return n / (p.length / 4);
}, [a.toString('base64'), b.toString('base64'), yMax]);

const coupe = async (browser) => {
    const vw = 1440, vh = 900;
    const { ctx, page, errors } = await open(browser, { width: vw, height: vh, touch: false });
    // un point du mur sud, entre la porte et l'angle est
    const cible = project([2.5, 1.2, 3.25], vw, vh).map(Math.round);
    await setTool(page, false, 'section', true);
    await page.mouse.move(vw - 5, 5);
    await page.waitForTimeout(800);
    const avant = await page.screenshot();
    await page.mouse.click(cible[0], cible[1]);
    await page.waitForSelector('#sectionPanel', { timeout: 20000 });
    await page.waitForTimeout(2500);
    await page.mouse.move(vw - 5, 5);
    await page.waitForTimeout(600);
    const apres = await page.screenshot();
    await shot(page, 'coupe-01-posee');
    const panneau = await rect(page, '#sectionPanel');
    const bouge = await changement(page, avant, apres, Math.round(panneau.y - 10));
    check('coupe : la vue ne bouge pas à la pose', bouge < 0.25, `${Math.round(bouge * 100)} % des pixels changent`);

    const profil = await rect(page, '#sectionPanel .section-main');
    check('coupe : le profil prend au moins 80 % de la largeur', profil.w >= 0.8 * panneau.w, `${Math.round(profil.w / panneau.w * 100)} %`);
    const dansLecran = async (sel) => {
        const r = await rect(page, sel);
        return !!r && await shown(page, sel) && r.x >= 0 && r.y >= 0 && r.x + r.w <= vw + 1 && r.y + r.h <= vh + 1;
    };
    const garder = await dansLecran('#sectionPanel .section-keep button');
    const exports = await Promise.all(['dxf', 'pdf', 'png', 'csv'].map(k => dansLecran(`#sectionPanel [data-export="${k}"]`)));
    check('coupe : Garder et les quatre exports visibles sans défiler', garder && exports.every(Boolean), `Garder ${garder}, exports ${exports.join()}`);

    // Un clic sur le profil ne mesure rien tant que « Mesurer » est éteint.
    const lecture = () => text(page, '#sectionPanel .section-readout');
    const dans = (r, fx, fy) => [Math.round(r.x + r.w * fx), Math.round(r.y + r.h * fy)];
    const canvas = await rect(page, '#sectionPanel .section-main canvas');
    await page.mouse.click(...dans(canvas, 0.4, 0.5));
    await page.waitForTimeout(400);
    await page.mouse.move(vw - 5, 5);
    await page.waitForTimeout(300);
    const sansMesure = await lecture();
    await page.click('#sectionPanel .section-measure-toggle');
    await page.waitForTimeout(300);
    const aide = await lecture();
    await page.mouse.click(...dans(canvas, 0.3, 0.5));
    await page.waitForTimeout(300);
    await page.mouse.click(...dans(canvas, 0.7, 0.5));
    await page.waitForTimeout(400);
    await page.mouse.move(vw - 5, 5);
    await page.waitForTimeout(300);
    const avecMesure = await lecture();
    check('coupe : sans « Mesurer », un clic sur le profil ne mesure pas', !/\d,\d{2} m/.test(sansMesure) && !/second point|suivant/i.test(sansMesure), oneLine(sansMesure));
    check('coupe : avec « Mesurer », deux clics mesurent', /\d,\d{2} m/.test(avecMesure) && /premier point/i.test(aide), oneLine(avecMesure).slice(0, 90));
    await shot(page, 'coupe-02-mesure');

    // Volet Réglages.
    await page.click('#sectionPanel .section-settings-toggle');
    await page.waitForTimeout(500);
    const volet = await shown(page, '#sectionPanel .section-side');
    const profil2 = await rect(page, '#sectionPanel .section-main');
    check('coupe : « Réglages » ouvre le volet à côté du profil', volet && profil2.w > 0.5 * panneau.w && profil2.w < profil.w);
    await shot(page, 'coupe-03-reglages');
    await page.click('#sectionPanel .section-settings-toggle');
    await page.waitForTimeout(300);

    // Poignée : on tire le panneau vers le haut.
    const poignee = await rect(page, '#sectionPanel .section-grip');
    const h0 = (await rect(page, '#sectionPanel')).h;
    await page.mouse.move(poignee.x + poignee.w / 2, poignee.y + poignee.h / 2);
    await page.mouse.down();
    await page.mouse.move(poignee.x + poignee.w / 2, poignee.y - 150, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(500);
    const h1 = (await rect(page, '#sectionPanel')).h;
    check('coupe : la poignée agrandit le panneau', h1 > h0 + 100, `${Math.round(h0)} → ${Math.round(h1)} px`);
    // remise à la hauteur d'origine (gardée sur l'appareil)
    await page.mouse.move(poignee.x + poignee.w / 2, poignee.y - 150 + poignee.h / 2);
    await page.mouse.down();
    await page.mouse.move(poignee.x + poignee.w / 2, poignee.y + poignee.h / 2, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(500);

    // « Voir de face » déplace la vue.
    const panneau2 = await rect(page, '#sectionPanel');
    const avantFace = await page.screenshot();
    await page.click('#sectionFace');
    await page.waitForTimeout(3000);
    await page.mouse.move(vw - 5, 5);
    await page.waitForTimeout(500);
    const apresFace = await page.screenshot();
    const face = await changement(page, avantFace, apresFace, Math.round(panneau2.y - 10));
    check('coupe : « Voir de face » place la vue face à la coupe', face > 0.4, `${Math.round(face * 100)} % des pixels changent`);
    await shot(page, 'coupe-04-de-face');
    // Recliquer le bouton de la Coupe la referme sans que le clic, passé à
    // travers la barre, déplace le plan dans la scène (retour du 19/12/2026).
    await setTool(page, false, 'section', false);
    check('coupe : recliquer le bouton la referme', !(await isOn(page, 'section')));
    // Rouvrir puis refermer la Coupe sans la changer ne la garde pas deux fois.
    const coupesAuCarnet = async () => {
        await page.waitForTimeout(600);
        return page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('artlight.releves.v1:'))
            .reduce((n, k) => n + (JSON.parse(localStorage.getItem(k) ?? '{}').releves ?? []).filter(r => r.type === 'coupe').length, 0));
    };
    const coupes1 = await coupesAuCarnet();
    await setTool(page, false, 'section', true);
    await page.waitForTimeout(2500);
    await setTool(page, false, 'section', false);
    const coupes2 = await coupesAuCarnet();
    check('coupe : rouvrir puis refermer ne la garde pas une seconde fois', coupes1 >= 1 && coupes2 === coupes1, `${coupes1} → ${coupes2}`);
    // Un clic sur un bouton de la barre des outils n'est jamais un clic dans
    // la scène : Mesure active, « Aide » ne pose aucun point sous le bouton.
    const histoire = () => page.evaluate(() => document.getElementById('toolUndo')?.title ?? '');
    await setTool(page, false, 'measure', true);
    const avantAide = await histoire();
    await press(page, false, 'info');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    const apresAide = await histoire();
    check('barre : un bouton de la barre ne pose pas de point dans la scène', apresAide === avantAide, `${avantAide} → ${apresAide}`);
    await setTool(page, false, 'measure', false);
    check('coupe : aucune erreur de page', errors.length === 0, errors.join(' | '));
    await ctx.close();

    // Téléphone : Garder et les exports dans la feuille, sans défiler ;
    // « Réglages » prend la place du profil.
    const tel = await open(browser, { width: 390, height: 844, touch: true });
    await setTool(tel.page, true, 'section', true);
    await tel.page.touchscreen.tap(...project([2.5, 1.2, 3.25], 390, 844).map(Math.round));
    await tel.page.waitForSelector('#sectionPanel', { timeout: 20000 });
    await tel.page.waitForTimeout(2500);
    await tel.page.screenshot({ path: join(OUT, 'coupe-05-telephone.png') });
    const dansTel = async (sel) => {
        const r = await rect(tel.page, sel);
        return !!r && await shown(tel.page, sel) && r.x >= 0 && r.y >= 0 && r.x + r.w <= 391 && r.y + r.h <= 845;
    };
    const gT = await dansTel('#sectionPanel .section-keep button');
    const eT = await Promise.all(['dxf', 'pdf', 'png', 'csv'].map(k => dansTel(`#sectionPanel [data-export="${k}"]`)));
    const profilT = await shown(tel.page, '#sectionPanel .section-main canvas');
    check('coupe tel : profil, Garder et exports visibles sans défiler', profilT && gT && eT.every(Boolean), `profil ${profilT}, Garder ${gT}, exports ${eT.join()}`);
    await tel.page.tap('#sectionPanel .section-settings-toggle');
    await tel.page.waitForTimeout(500);
    const reglagesT = await shown(tel.page, '#sectionPanel .section-side') && !(await shown(tel.page, '#sectionPanel .section-main'));
    check('coupe tel : « Réglages » prend la place du profil', reglagesT);
    await tel.page.screenshot({ path: join(OUT, 'coupe-06-telephone-reglages.png') });
    check('coupe tel : aucune erreur de page', tel.errors.length === 0, tel.errors.join(' | '));
    await tel.ctx.close();
};

// Lot F, côté visualisateur : visite « essentiels », relevés préparés passés
// par la page qui contient la visite, relevés du compte du client.
const T_F = '2026-12-19T10:00:00.000Z';
const carnetDe = releves => ({ format: 'artlight.releves/1', releves, compteurs: {} });
const pointF = (id, ref, nom) => ({ id, type: 'point', nom, ref, visible: true, cree: T_F, modifie: T_F, origine: 'visiteur', position: [0, 0.5, 3.25] });

const lotF = async (browser) => {
    // 1. Visite publique réglée sur « essentiels ».
    {
        const { ctx, page, errors } = await open(browser, { width: 1440, height: 900, touch: false });
        await page.goto(page.url() + '&outils=essentiels', { waitUntil: 'load' });
        await page.waitForFunction(() => !document.querySelector('#controlsWrap')?.classList.contains('hidden'), null, { timeout: 120000 });
        await page.waitForTimeout(3000);
        await press(page, false, 'measure');
        await page.waitForTimeout(300);
        const barre = await page.evaluate(() => [...document.querySelectorAll('#toolDock .dockTool')].filter(b => !b.classList.contains('hidden')).map(b => b.id));
        check('essentiels : Mesure, Relevés, Annuler et Aide seuls dans la barre', barre.join() === 'measure,releves,toolUndo,info', barre.join());
        await shot(page, 'lotf-01-essentiels');
        check('essentiels : aucune erreur de page', errors.length === 0, errors.join(' | '));
        await ctx.close();
    }

    // 2. Relevés préparés passés par la page (iframe, postMessage).
    {
        const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, locale: 'fr-FR', deviceScaleFactor: 1 });
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        const viewer = `${BASE}?content=./${SCENE}/scene.ply&settings=./${SCENE}/settings.json&webgl&nointro&lang=fr`;
        const carnet = carnetDe([pointF('00000000-0000-4000-8000-0000000000a1', 'P1', 'Regard EU')]);
        await page.route(`${BASE}hote-essai.html`, route => route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><html><body style="margin:0">
<iframe id="v" src="${viewer}" style="border:0;width:100vw;height:100vh"></iframe>
<script>
window.recu = [];
window.addEventListener('message', (e) => {
  if (e.source !== document.getElementById('v').contentWindow) return;
  window.recu.push(e.data);
  if (e.data && e.data.type === 'artlight:pret') e.source.postMessage({ type: 'artlight:config', relevesPrepares: ${JSON.stringify(carnet)} }, '*');
});
</script></body></html>`
        }));
        await page.goto(`${BASE}hote-essai.html`, { waitUntil: 'load' });
        const frame = page.frames().find(f => f !== page.mainFrame());
        await frame.waitForFunction(() => !document.querySelector('#controlsWrap')?.classList.contains('hidden'), null, { timeout: 120000 });
        await page.waitForTimeout(3000);
        const annonce = await page.evaluate(() => window.recu.some(d => d && d.type === 'artlight:pret' && d.v === 1));
        await frame.evaluate(() => document.getElementById('releves')?.click());
        await page.waitForTimeout(600);
        const carnetTexte = await frame.evaluate(() => document.querySelector('#toolShell')?.innerText ?? '');
        check('hôte : le visualisateur s\'annonce à la page', annonce);
        check('hôte : relevés préparés reçus de la page', /Regard EU/.test(carnetTexte) && /Artlight/i.test(carnetTexte), oneLine(carnetTexte).slice(0, 120));
        await page.screenshot({ path: join(OUT, 'lotf-02-hote.png') });
        check('hôte : aucune erreur de page', errors.length === 0, errors.join(' | '));
        await ctx.close();
    }

    // 3. Relevés du compte : lus, réunis à ceux de l'appareil, réécrits.
    {
        const api = 'http://localhost:3014/api/visites/maison/releves';
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'fr-FR', deviceScaleFactor: 1 });
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        const ecrits = [];
        const cors = { 'access-control-allow-origin': BASE.replace(/\/$/, ''), 'access-control-allow-credentials': 'true', 'access-control-allow-methods': 'GET, PUT', 'access-control-allow-headers': 'content-type' };
        await page.route(api, async (route) => {
            const req = route.request();
            if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
            if (req.method() === 'PUT') {
                ecrits.push(JSON.parse(req.postData() ?? '{}'));
                return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: '{"ok":true}' });
            }
            return route.fulfill({
                status: 200,
                headers: { ...cors, 'content-type': 'application/json' },
                body: JSON.stringify({ lectureSeule: false, carnet: carnetDe([pointF('00000000-0000-4000-8000-0000000000b1', 'P1', 'Compteur gaz')]) })
            });
        });
        const url = `${BASE}?content=./${SCENE}/scene.ply&settings=./${SCENE}/settings.json&webgl&nointro&lang=fr&relevesApi=${encodeURIComponent(api)}`;
        await page.goto(url, { waitUntil: 'load' });
        await page.waitForFunction(() => !document.querySelector('#controlsWrap')?.classList.contains('hidden'), null, { timeout: 120000 });
        await page.waitForTimeout(4000);
        cam = settings.cameras[0].initial;
        const vw = 1440, vh = 900;
        const pts = facade(vw, vh, { x0: 40, x1: 1080, y0: 80, y1: 800 });
        await measure(page, false, pts);
        await setTool(page, false, 'measure', false);
        await page.waitForTimeout(3500);
        await openCarnet(page);
        const liste = await rows(page);
        const dernier = ecrits.at(-1);
        const refs = dernier?.releves?.map(r => r.ref).sort().join() ?? '';
        check('compte : le carnet du compte rejoint celui de l\'appareil', liste.some(r => /Compteur gaz/.test(r.text)) && liste.some(r => /^M1/.test(r.text)), liste.map(r => r.text).join(' | '));
        check('compte : le carnet réuni repart au compte 2 s après', refs === 'M1,P1', `${ecrits.length} écriture(s), ${refs}`);
        await shot(page, 'lotf-03-compte');
        check('compte : aucune erreur de page', errors.length === 0, errors.join(' | '));
        await ctx.close();
    }
};

// Maquette sur le relevé (TKT-468, lot A) : la maquette de la maison
// (public/essai/maison/maquette.glb, posée par node scripts/scene-essai.mjs)
// tombe sur les splats avec la pose identité. Repère source de la scène
// (celui par défaut, coordinates.ts) : moteur (x, y, z) → source (−x, z, y).
const POSE_ID = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
const ROT_DECALE = 2 * Math.PI / 180;
const POSE_DECALEE = [
    Math.cos(ROT_DECALE), -Math.sin(ROT_DECALE), 0, 0.30,
    Math.sin(ROT_DECALE), Math.cos(ROT_DECALE), 0, 0.20,
    0, 0, 1, 0
];
const versMoteur = ([sx, sy, sz]) => [-sx, sz, sy];
const poser = (pose, [x, y, z]) => [
    pose[0] * x + pose[1] * y + pose[2] * z + pose[3],
    pose[4] * x + pose[5] * y + pose[6] * z + pose[7],
    pose[8] * x + pose[9] * y + pose[10] * z + pose[11]
];
const MAQUETTE_URL = `./${SCENE}/maquette.glb`;
const outilMaquette = page => text(page, '#toolShell');
const cliquerTexte = async (page, re) => {
    const ok = await page.evaluate((src) => {
        const r = new RegExp(src);
        const b = [...document.querySelectorAll('#toolShell button, #toolShell [role="switch"]')].find(x => r.test(x.innerText || x.getAttribute('aria-label') || ''));
        b?.click();
        return !!b;
    }, re.source);
    await page.waitForTimeout(500);
    return ok;
};

const maquette = async (browser) => {
    const vw = 1440, vh = 900;
    // 1. Raccourci local : la maquette s'ouvre d'elle-même, posée.
    if (process.env.MAQUETTE_PARTIE !== 'hote') {
        const { ctx, page, errors } = await open(browser, { width: vw, height: vh, touch: false });
        await page.goto(`${page.url()}&maquette=${encodeURIComponent(MAQUETTE_URL)}&maquettePose=${POSE_ID.join(',')}`, { waitUntil: 'load' });
        await page.waitForFunction(() => !document.querySelector('#controlsWrap')?.classList.contains('hidden'), null, { timeout: 120000 });
        await page.waitForFunction(() => /Arêtes/.test(document.querySelector('#toolShell')?.innerText ?? ''), null, { timeout: 60000 });
        await page.waitForTimeout(1500);
        check('maquette : bouton dans la barre et outil ouvert de lui-même', await isOn(page, 'maquette'));
        const t0 = await outilMaquette(page);
        check('maquette : trois affichages et le rideau', /Arêtes/.test(t0) && /Fantôme/.test(t0) && /Pleine/.test(t0) && /Rideau/i.test(t0), oneLine(t0).slice(0, 160));
        check('maquette : pose donnée, à vérifier', /vérifi/i.test(t0), oneLine(t0).slice(0, 120));
        await shot(page, 'maquette-01-aretes');
        for (const [nom, re] of [['fantome', /^Fantôme$/], ['pleine', /^Pleine$/]]) {
            const ok = await cliquerTexte(page, re);
            await page.waitForTimeout(800);
            check(`maquette : affichage ${nom}`, ok);
            await shot(page, `maquette-02-${nom}`);
        }
        await cliquerTexte(page, /^Arêtes$/);
        const rideau = await cliquerTexte(page, /Rideau/i);
        await page.mouse.move(vw / 2 - 150, vh / 2);
        await page.waitForTimeout(900);
        check('maquette : rideau', rideau);
        // Le rideau passe sous la barre d'outils (retour de Maxime, essai JNM du 20/12/2026).
        const sousLaBarre = await page.evaluate(() => {
            const ligne = document.getElementById('maquetteRideau');
            const barre = document.getElementById('controlsWrap');
            return !!ligne && !!barre && getComputedStyle(ligne).zIndex === 'auto' &&
                !!(ligne.compareDocumentPosition(barre) & Node.DOCUMENT_POSITION_FOLLOWING);
        });
        check('maquette : rideau sous la barre d\'outils', sousLaBarre);
        await shot(page, 'maquette-03-rideau');
        await cliquerTexte(page, /Rideau/i);

        // Fiche d'un élément : le mur sud, sous la fenêtre.
        const mur = project([-3.7, 0.35, 3.25], vw, vh);
        await page.mouse.click(mur[0], mur[1]);
        await page.waitForTimeout(900);
        const fiche = await outilMaquette(page);
        check('maquette : un clic sur le mur sud ouvre sa fiche', /Mur sud/i.test(fiche) && /M1/.test(fiche), oneLine(fiche).slice(0, 160));
        await shot(page, 'maquette-04-fiche');

        // Mesure : accrochée aux coins de la maquette (8,50 m hors tout).
        await setTool(page, false, 'maquette', false);
        await press(page, false, 'measure');
        for (const pt of [[4.22, 1.0, 3.25], [-4.22, 1.0, 3.25]].map(q => project(q, vw, vh))) {
            await page.mouse.move(pt[0] - 10, pt[1]);
            await page.mouse.move(pt[0], pt[1], { steps: 3 });
            await page.waitForTimeout(700);
            await page.mouse.click(pt[0], pt[1]);
            await page.waitForTimeout(900);
        }
        await page.waitForTimeout(1200);
        const mesure = await text(page, '#toolShell');
        check('maquette : la mesure s\'accroche aux coins de la maquette (8,50 m)', /8,50\s*m/.test(mesure), oneLine(mesure).slice(0, 120));
        await shot(page, 'maquette-05-mesure');

        // Coupe : la section de la maquette sur le profil et dans le DXF.
        await setTool(page, false, 'measure', false);
        await press(page, false, 'section');
        const c = project([2.5, 1.2, 3.25], vw, vh);
        await page.mouse.move(vw - 5, 5);
        await page.waitForTimeout(500);
        await page.mouse.click(c[0], c[1]);
        await page.waitForSelector('#sectionPanel', { timeout: 30000 });
        await page.waitForTimeout(4000);
        await shot(page, 'maquette-06-coupe');
        const dxf = (await download(page, () => page.getByRole('button', { name: /Dessin DXF/ }).first().click()).catch(() => null))?.text;
        check('maquette : la coupe exporte la section de la maquette (calque COUPE_MAQUETTE)', !!dxf && /COUPE_MAQUETTE/.test(dxf) && /\bLWPOLYLINE\b|\bLINE\b/.test(dxf), dxf ? `${(dxf.match(/COUPE_MAQUETTE/g) ?? []).length} mentions` : 'pas de DXF');
        check('maquette : aucune erreur de page', errors.length === 0, errors.join(' | '));
        await ctx.close();

        // Visite réglée sur « essentiels » : la maquette reste proposée.
        const e = await open(browser, { width: vw, height: vh, touch: false });
        await e.page.goto(`${e.page.url()}&outils=essentiels&maquette=${encodeURIComponent(MAQUETTE_URL)}&maquettePose=${POSE_ID.join(',')}`, { waitUntil: 'load' });
        await e.page.waitForFunction(() => /Arêtes/.test(document.querySelector('#toolShell')?.innerText ?? ''), null, { timeout: 120000 });
        await press(e.page, false, 'maquette');
        const barre = await e.page.evaluate(() => [...document.querySelectorAll('#toolDock .dockTool')].filter(b => !b.classList.contains('hidden')).map(b => b.id));
        check('maquette : « essentiels » garde Mesure et Maquette seules parmi les outils', barre.join() === 'measure,maquette,releves,toolUndo,info', barre.join());
        await e.ctx.close();

        // Vue de la visionneuse : une vue d'ensemble (80 m de recul) n'est pas
        // reprise d'office, « Aller à la vue de la maquette » l'attend ; une
        // vue rapprochée (5 m) est reprise, sans bouton.
        const vue = async (vueIfc) => {
            const v = await open(browser, { width: vw, height: vh, touch: false });
            await v.page.goto(`${v.page.url()}&maquette=${encodeURIComponent(MAQUETTE_URL)}&maquettePose=${POSE_ID.join(',')}&vueIfc=${vueIfc}`, { waitUntil: 'load' });
            await v.page.waitForFunction(() => /Arêtes/.test(document.querySelector('#toolShell')?.innerText ?? ''), null, { timeout: 120000 });
            await v.page.waitForTimeout(2500);
            return v;
        };
        const loin = await vue('60,-60,45;4,3,1');
        const avant = await loin.page.screenshot();
        check('maquette : vue d\'ensemble de la visionneuse non reprise, bouton proposé', /Aller à la vue de la maquette/.test(await outilMaquette(loin.page)), oneLine(await outilMaquette(loin.page)).slice(-120));
        await cliquerTexte(loin.page, /Aller à la vue de la maquette/);
        await loin.page.waitForTimeout(2500);
        const apres = await loin.page.screenshot();
        check('maquette : le bouton mène à la vue et disparaît', !avant.equals(apres) && !/Aller à la vue de la maquette/.test(await outilMaquette(loin.page)));
        check('maquette : aucune erreur de page (vue de la visionneuse)', loin.errors.length === 0, loin.errors.join(' | '));
        await loin.ctx.close();
        const pres = await vue('4,-2,1.6;4,3,1');
        check('maquette : vue rapprochée de la visionneuse reprise, sans bouton', !/Aller à la vue de la maquette/.test(await outilMaquette(pres.page)));
        await pres.ctx.close();
    }

    // 2. Page hôte : liste des maquettes, calage par trois points d'une pose
    // décalée de 30 cm et 2°, fiche partie vers la page, élément demandé.
    {
        const ctx = await browser.newContext({ viewport: { width: vw, height: vh }, locale: 'fr-FR', deviceScaleFactor: 1 });
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        const viewer = `${BASE}?content=./${SCENE}/scene.ply&settings=./${SCENE}/settings.json&webgl&nointro&lang=fr`;
        const liste = {
            format: 'artlight.maquettes/1',
            maquettes: [{
                id: 'm1',
                titre: 'Maison (essai)',
                url: new URL(MAQUETTE_URL, BASE).href,
                pose: POSE_DECALEE,
                poseValidee: false,
                lienMaquette: 'http://localhost:3008/affaires/a/maquette/m1',
                ecarts: null,
                droits: { caler: true, relire: true }
            }]
        };
        await page.route(`${BASE}hote-essai.html`, route => route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><html><body style="margin:0">
<iframe id="v" src="${viewer}" style="border:0;width:100vw;height:100vh"></iframe>
<script>
window.recu = [];
window.addEventListener('message', (e) => {
  if (e.source !== document.getElementById('v').contentWindow) return;
  window.recu.push(e.data && e.data.image ? { ...e.data, image: e.data.image.slice(0, 30) } : e.data);
  if (e.data && e.data.type === 'artlight:pret') e.source.postMessage({ type: 'artlight:config', maquettes: ${JSON.stringify(liste)}, ouvrirMaquette: 'm1' }, '*');
});
window.envoyer = d => document.getElementById('v').contentWindow.postMessage(d, '*');
</script></body></html>`
        }));
        await page.goto(`${BASE}hote-essai.html`, { waitUntil: 'load' });
        const frame = page.frames().find(f => f !== page.mainFrame());
        await frame.waitForFunction(() => /Recaler/.test(document.querySelector('#toolShell')?.innerText ?? ''), null, { timeout: 120000 });
        await page.waitForTimeout(1500);
        check('hôte : la maquette de la liste s\'ouvre, pose à vérifier', /vérifi/i.test(await frame.evaluate(() => document.querySelector('#toolShell')?.innerText ?? '')));
        await page.screenshot({ path: join(OUT, 'maquette-07-hote-decalee.png') });

        // Calage : coin de la maquette (là où la pose décalée l'affiche),
        // puis le même coin sur le relevé. Trois coins au pied des murs.
        await frame.evaluate(() => [...document.querySelectorAll('#toolShell button')].find(b => /Recaler/.test(b.innerText))?.click());
        await page.waitForTimeout(600);
        // panneau replié : le troisième coin est derrière lui
        await frame.click('#toolShell .tool-shell-collapse');
        await page.waitForTimeout(500);
        // repère IFC : pieds des coins sud-est, sud-ouest de la façade vue de
        // face, et du bout du pignon (moteur (4,25 ; 0 ; −3,25))
        const coins = [[-4.25, 3.25, 0], [4.25, 3.25, 0], [-4.25, -3.25, 0]];
        // un peu au-dessus du pied et vers l'intérieur de la façade, pour
        // toucher le mur et laisser l'accroche trouver le coin
        const dedans = [[0.06, 0, 0.06], [-0.06, 0, 0.06], [0, 0.06, 0.06]];
        const etapes = [];
        const consigne = () => frame.evaluate(() => document.querySelector('.tool-hint')?.innerText.split('\n').join(' ') ?? '');
        for (let i = 0; i < 3; i++) {
            const vise = coins[i].map((v, k) => v + dedans[i][k]);
            const m = project(versMoteur(poser(POSE_DECALEE, vise)), vw, vh);
            // chaque clic attend que la consigne passe à l'étape suivante :
            // le point du relevé est cherché de façon asynchrone
            const attendre = async (re) => {
                await frame.waitForFunction(src => new RegExp(src).test(document.querySelector('.tool-hint')?.innerText ?? ''), re.source, { timeout: 15000 }).catch(() => undefined);
                await page.waitForTimeout(300);
            };
            await page.mouse.click(m[0], m[1]);
            await attendre(new RegExp(`relevé \\(point ${i + 1}\\)`));
            etapes.push(`M${i + 1} ${m.join(',')} ${await consigne()}`);
            const r = project(versMoteur(vise), vw, vh);
            await page.mouse.move(r[0] - 8, r[1]);
            await page.mouse.move(r[0], r[1], { steps: 3 });
            await page.waitForTimeout(700);
            await page.mouse.click(r[0], r[1]);
            if (i < 2) await attendre(new RegExp(`maquette \\(point ${i + 2}\\)`));
            else await page.waitForTimeout(3000);
            etapes.push(`R${i + 1} ${r.join(',')} ${await consigne()}`);
        }
        await page.waitForTimeout(1200);
        const poses = await page.evaluate(() => window.recu.filter(d => d && d.type === 'artlight:maquette-pose'));
        const pose = poses.at(-1)?.pose;
        const dt = pose ? Math.hypot(pose[3], pose[7], pose[11]) : null;
        const rot = pose ? Math.atan2(pose[4], pose[0]) * 180 / Math.PI : null;
        check('hôte : le calage par trois points ramène la pose sur le relevé (moins de 5 cm, 0,3°)',
            pose && poses.at(-1).provenance === 'TROIS_POINTS' && dt < 0.05 && Math.abs(rot) < 0.3,
            pose ? `décalage ${fr2(dt * 100)} cm, rotation ${rot.toFixed(3)}°, contrôle ${JSON.stringify(poses.at(-1).controle)}` : `${poses.length} pose(s) reçue(s) ; ${etapes.join(' / ')}`);
        await page.screenshot({ path: join(OUT, 'maquette-08-hote-calee.png') });

        await frame.click('#toolShell .tool-shell-collapse');
        await page.waitForTimeout(500);
        // Élément demandé par la page, puis remarque partie vers la page.
        await page.evaluate(() => window.envoyer({ type: 'artlight:maquette-aller', maquetteId: 'm1', globalId: '20000000000000000000Fo' }));
        await page.waitForTimeout(2500);
        const fiche = await frame.evaluate(() => document.querySelector('#toolShell')?.innerText ?? '');
        check('hôte : un élément demandé par la page ouvre sa fiche (mur nord)', /Mur nord/i.test(fiche), oneLine(fiche).slice(0, 120));
        await frame.evaluate(() => [...document.querySelectorAll('#toolShell button')].find(b => /Ajouter une remarque/.test(b.innerText))?.click());
        await page.waitForTimeout(2500);
        const element = await page.evaluate(() => window.recu.find(d => d && d.type === 'artlight:maquette-element'));
        check('hôte : « Ajouter une remarque » envoie l\'élément et une capture à la page',
            element?.globalId === '20000000000000000000Fo' && /^data:image\//.test(element?.image ?? ''), JSON.stringify(element ?? null).slice(0, 140));
        await page.screenshot({ path: join(OUT, 'maquette-09-hote-element.png') });
        check('hôte : aucune erreur de page', errors.length === 0, errors.join(' | '));
        await ctx.close();
    }
};

// Lot B (TKT-469, RECETTE=ecarts) : la maison et ses écarts au relevé
// (public/essai/maison/ecarts.json, fabriqué : mur est décalé de 5 cm, une
// face en avant et l'autre en retrait). « Par écart » colore la maquette,
// liste les faces hors tolérance, la tolérance se change, un clic sur une
// face ouvre la fiche avec ses écarts ; la page hôte peut demander l'affichage.
const ECARTS_URL = `./${SCENE}/ecarts.json`;
const ecarts = async (browser) => {
    const vw = 1440, vh = 900;
    {
        const { ctx, page, errors } = await open(browser, { width: vw, height: vh, touch: false });
        await page.goto(`${page.url()}&maquette=${encodeURIComponent(MAQUETTE_URL)}&maquettePose=${POSE_ID.join(',')}&maquetteEcarts=${encodeURIComponent(ECARTS_URL)}`, { waitUntil: 'load' });
        await page.waitForFunction(() => /Par écart/.test(document.querySelector('#toolShell')?.innerText ?? ''), null, { timeout: 120000 });
        await page.waitForTimeout(1500);
        check('écarts : « Par écart » proposé quand les écarts sont lus', true);
        await cliquerTexte(page, /^Par écart$/);
        await page.waitForTimeout(900);
        const t = await outilMaquette(page);
        check('écarts : synthèse et légende', /des surfaces relevées à moins de 2\s*cm/.test(t) && /Maquette en avant du relevé/.test(t) && /Pas contrôlé/.test(t), oneLine(t).slice(-300));
        check('écarts : deux faces du mur est hors tolérance à 2 cm', /Hors tolérance \(2\)/i.test(t) && /Mur est/i.test(t) && /5\s*cm en avant/.test(t) && /5\s*cm en retrait/.test(t), oneLine(t).slice(-300));
        await shot(page, 'ecarts-01-par-ecart');
        await cliquerTexte(page, /^1\s*cm$/);
        const t1 = await outilMaquette(page);
        check('écarts : à 1 cm, cinq faces hors tolérance', /Hors tolérance \(5\)/i.test(t1), oneLine(t1).slice(-200));
        await cliquerTexte(page, /^5\s*cm$/);
        const t5 = await outilMaquette(page);
        check('écarts : à 5 cm, aucune face hors tolérance', /Aucune face hors tolérance à 5\s*cm/i.test(t5), oneLine(t5).slice(-200));
        await cliquerTexte(page, /^2\s*cm$/);
        const ok = await page.evaluate(() => {
            const b = document.querySelector('#toolShell button.maquette-ecart');
            b?.click();
            return !!b;
        });
        await page.waitForTimeout(1200);
        const fiche = await outilMaquette(page);
        check('écarts : un clic sur la face ouvre la fiche du mur est avec ses écarts', ok && /Mur est/.test(fiche) && /95 % des points à moins de/.test(fiche), oneLine(fiche).slice(0, 240));
        await shot(page, 'ecarts-02-fiche');
        check('écarts : aucune erreur de page', errors.length === 0, errors.join(' | '));
        await ctx.close();
    }
    {
        // Page hôte : la liste porte l'adresse des écarts, la page demande « Par écart ».
        const { ctx, page, errors } = await open(browser, { width: vw, height: vh, touch: false });
        const viewer = page.url();
        const liste = {
            format: 'artlight.maquettes/1',
            maquettes: [{
                id: 'm1',
                titre: 'Maison (essai)',
                url: new URL(MAQUETTE_URL, BASE).href,
                pose: POSE_ID,
                poseValidee: true,
                lienMaquette: 'http://localhost:3008/affaires/a/maquette/m1',
                ecarts: new URL(ECARTS_URL, BASE).href,
                droits: { caler: true, relire: true }
            }]
        };
        await page.route(`${BASE}hote-essai.html`, route => route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><html><body style="margin:0">
<iframe id="v" src="${viewer}" style="border:0;width:100vw;height:100vh"></iframe>
<script>
window.addEventListener('message', (e) => {
  if (e.source !== document.getElementById('v').contentWindow) return;
  if (e.data && e.data.type === 'artlight:pret') e.source.postMessage({ type: 'artlight:config', maquettes: ${JSON.stringify(liste)}, ouvrirMaquette: 'm1' }, '*');
});
window.envoyer = d => document.getElementById('v').contentWindow.postMessage(d, '*');
</script></body></html>`
        }));
        await page.goto(`${BASE}hote-essai.html`, { waitUntil: 'load' });
        const frame = page.frames().find(f => f !== page.mainFrame());
        await frame.waitForFunction(() => /Par écart/.test(document.querySelector('#toolShell')?.innerText ?? ''), null, { timeout: 120000 });
        await page.evaluate(() => window.envoyer({ type: 'artlight:maquette-couleurs', couleurs: 'ecart' }));
        await page.waitForTimeout(1200);
        const t = await frame.evaluate(() => document.querySelector('#toolShell')?.innerText ?? '');
        check('hôte : la page demande « Par écart », la liste des faces s\'affiche', /Hors tolérance \(2\)/i.test(t), oneLine(t).slice(-200));
        await page.screenshot({ path: join(OUT, 'ecarts-03-hote.png') });
        await page.evaluate(() => window.envoyer({ type: 'artlight:maquette-couleurs', couleurs: 'categorie' }));
        await page.waitForTimeout(900);
        const t2 = await frame.evaluate(() => document.querySelector('#toolShell')?.innerText ?? '');
        check('hôte : retour à l\'affichage par catégorie', !/Hors tolérance/i.test(t2), oneLine(t2).slice(0, 160));
        check('hôte (écarts) : aucune erreur de page', errors.length === 0, errors.join(' | '));
        await ctx.close();
    }
};

const QUOI = (process.env.RECETTE ?? 'socle,visee,carnet,zone,coupe,lotf,maquette,ecarts').split(',');
const veut = (...noms) => noms.some(n => QUOI.includes(n));
const browser = await chromium.launch({ args: ARGS });
try {
    if (veut('socle')) {
        await desktop(browser);
        await phone(browser, 390, 844, 'tel');
        await phone(browser, 844, 390, 'paysage');
        await english(browser);
    }
    if (veut('visee', 'dehors')) await viseeDehors(browser);
    if (veut('visee', 'aplomb')) await viseeAplomb(browser);
    if (veut('visee', 'sejour')) await viseeSejour(browser);
    if (veut('visee', 'telephone')) await viseeTelephone(browser);
    if (veut('visee', 'angles')) await viseeAngles(browser);
    if (veut('carnet')) await carnet(browser);
    if (veut('zone')) await zones(browser);
    if (veut('zone', 'boite')) await boite(browser);
    if (veut('coupe')) await coupe(browser);
    if (veut('lotf')) await lotF(browser);
    if (veut('maquette')) await maquette(browser);
    if (veut('ecarts')) await ecarts(browser);
} finally {
    await browser.close();
}
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length} sur ${results.length} vérifications passent.`);
process.exitCode = failed.length ? 1 : 0;
