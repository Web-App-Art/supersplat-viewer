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
// Voir docs/outils-v2.md, §2.8.

import { createRequire } from 'node:module';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = process.env.RECETTE_URL ?? 'http://localhost:4001/';
const SCENE = 'essai/maison';
const OUT = process.argv[2] ?? 'recette-captures';
mkdirSync(OUT, { recursive: true });

const settings = JSON.parse(readFileSync(new URL(`../public/${SCENE}/settings.json`, import.meta.url), 'utf8'));
const cam = settings.cameras[0].initial;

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

const open = async (browser, { width, height, touch, lang = 'fr' }) => {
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
    const url = `${BASE}?content=./${SCENE}/scene.ply&settings=./${SCENE}/settings.json&webgl&nointro&lang=${lang}`;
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
        if (touch) await page.touchscreen.tap(5, 5);
        else {
            await page.mouse.move(20, 20);
            await page.mouse.move(24, 24);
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
    const dock = await page.evaluate(() => [...document.querySelectorAll('#toolDock .dockTool:not(.dockAction)')].map(b => b.id));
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

const browser = await chromium.launch({ args: ARGS });
try {
    await desktop(browser);
    await phone(browser, 390, 844, 'tel');
    await phone(browser, 844, 390, 'paysage');
    await english(browser);
} finally {
    await browser.close();
}
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length} sur ${results.length} vérifications passent.`);
process.exitCode = failed.length ? 1 : 0;
