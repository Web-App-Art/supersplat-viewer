import { Vec3 } from 'playcanvas';

import { getToolContext } from './context';
import { encoderLien, lireCarnetTexte, sommetsDe, titreDe, valeurPrincipale } from './releves-model';
import type { Releve, Triple } from './releves-model';
import { planchesDesCoupes } from './releves-router';
import { natureCle, valeurTexte, vueCourante } from './releves-ui';
import { area, len, num, vol } from './unit-setting';
import { formatCoordsInline } from '../coordinates';
import { DxfWriter } from '../dxf';
import { getLocale } from '../localization';
import { captureView } from '../section-folder';
import { relevesReportPdf } from '../section-pdf';
import type { PdfSettings } from '../section-pdf';
import { decimalSeparator, downloadBlob, downloadCsv, exportBaseName, exportNumber } from '../tool-panel';
import type { Global } from '../types';

// ARTLIGHT (outils v2, lot C) : les sorties du carnet. Tableau (CSV),
// dessin (DXF), fichier de relevés (.releves.json, qu'on réimporte), lien à
// copier, rapport PDF. Elles reprennent les relevés affichés (œil ouvert) ;
// coordonnées dans le repère affiché, comme partout ailleurs. Voir
// docs/outils-v2.md, §4.

const say = (key: string, params?: Record<string, string | number>) => getToolContext().say(key, params);

const nature = (r: Releve) => say(`releves.nature.${natureCle(r)}`);

// Repère affiché d'un point du moteur.
const affiche = (global: Global, t: Triple): Triple => global.coords.toDisplay(new Vec3(t[0], t[1], t[2]));

// Une phrase de détail : ce que la valeur ne dit pas.
const detail = (global: Global, r: Releve): string => {
    const out: string[] = [];
    switch (r.type) {
        case 'mesure':
            if (r.mode === 'chaine') out.push(say('releves.detail.segments', { n: r.points.length - 1 }));
            if (r.grossier) out.push(say('releves.detail.coarse'));
            break;
        case 'zone': {
            const k = r.resultats;
            if (r.lecture === 'surface' && k.perimetre !== undefined) out.push(say('releves.detail.perimeter', { v: len(k.perimetre) }));
            if (r.lecture === 'planeite') {
                if (k.creux !== undefined) out.push(say('releves.detail.hollow', { v: len(k.creux) }));
                if (k.bosse !== undefined) out.push(say('releves.detail.bump', { v: len(k.bosse) }));
                if (k.aire !== undefined) out.push(say('releves.detail.area', { v: area(k.aire) }));
            }
            if (r.lecture === 'cubature') {
                if (k.couverture !== undefined) out.push(say('releves.detail.coverage', { v: num(k.couverture * 100, 0) }));
                if (k.hauteurMax !== undefined) out.push(say('releves.detail.max-height', { v: len(k.hauteurMax) }));
                if (k.dessous) out.push(say('releves.detail.below', { v: vol(k.dessous) }));
            }
            if (r.ouvertures.length) out.push(say('releves.detail.holes', { n: r.ouvertures.length }));
            break;
        }
        case 'coupe':
            if (r.resultats.largeur !== undefined) out.push(say('releves.detail.width', { v: len(r.resultats.largeur) }));
            break;
        default: {
            const { frameName, axisNames } = global.coords;
            out.push(formatCoordsInline(affiche(global, r.position), frameName, axisNames));
        }
    }
    return out.join(' · ');
};

// Ligne du tableau du rapport et du carnet : réf., nom, nature, valeur, détail.
const ligne = (global: Global, r: Releve): string[] => [r.ref, r.nom, nature(r), valeurTexte(r) || '—', detail(global, r)];

// ── CSV ──

const UNITES: Record<string, string> = { longueur: 'm', ecart: 'm', angle: '°', surface: 'm²', volume: 'm³' };

const exporterCsv = (global: Global, releves: Releve[]) => {
    const { frameName, axisNames } = global.coords;
    const decimal = decimalSeparator();
    const rows: string[][] = [[
        say('releves.csv.ref'), say('releves.csv.name'), say('releves.csv.nature'),
        say('releves.csv.value'), say('releves.csv.unit'), say('releves.csv.detail'),
        ...axisNames.map(axis => say('releves.csv.axis', { axis, frame: frameName })),
        say('releves.csv.vertices')
    ]];
    for (const r of releves) {
        const v = valeurPrincipale(r);
        const pts = sommetsDe(r).map(p => affiche(global, p));
        const c: Triple = [0, 0, 0];
        for (const p of pts) for (let i = 0; i < 3; i++) c[i] += p[i] / pts.length;
        rows.push([
            r.ref, r.nom, nature(r),
            v ? exportNumber(v.valeur, v.grandeur === 'angle' ? 2 : v.grandeur === 'volume' || v.grandeur === 'surface' ? 3 : 4, decimal) : '',
            v ? UNITES[v.grandeur] : '',
            r.type === 'point' ? '' : detail(global, r),
            ...c.map(x => exportNumber(x, 3, decimal)),
            String(pts.length)
        ]);
    }
    downloadCsv(rows, `${exportBaseName(say('releves.file'))}.csv`);
};

// ── DXF : un calque par nature, en 3D, dans le repère affiché ──

const CALQUES: { cle: string; color: number }[] = [
    { cle: 'mesures', color: 3 },
    { cle: 'zones', color: 5 },
    { cle: 'coupes', color: 1 },
    { cle: 'points', color: 30 },
    { cle: 'textes', color: 7 }
];

const exporterDxf = (global: Global, releves: Releve[]) => {
    const nom = (cle: string) => `RELEVES_${say(`releves.dxf.layer-${cle}`).toUpperCase()}`;
    const layers = CALQUES.map(l => ({ name: nom(l.cle), color: l.color }));
    const decimal = decimalSeparator();
    const tout = releves.flatMap(r => sommetsDe(r).map(p => affiche(global, p)));
    const ext = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, z: 0 };
    for (const p of tout) {
        ext.x0 = Math.min(ext.x0, p[0]);
        ext.y0 = Math.min(ext.y0, p[1]);
        ext.x1 = Math.max(ext.x1, p[0]);
        ext.y1 = Math.max(ext.y1, p[1]);
    }
    if (!tout.length) Object.assign(ext, { x0: 0, y0: 0, x1: 1, y1: 1 });
    const taille = Math.max(ext.x1 - ext.x0, ext.y1 - ext.y0, 1);
    const h = Math.min(0.5, Math.max(0.05, taille / 150));
    const w = new DxfWriter(layers, { textHeight: h, decimals: 3, decimal });
    const T = nom('textes');
    for (const r of releves) {
        const pts = sommetsDe(r).map(p => affiche(global, p));
        switch (r.type) {
            case 'mesure':
                if (pts.length === 2) w.line3d(nom('mesures'), pts[0], pts[1]);
                else w.polyline3d(nom('mesures'), pts, false);
                break;
            case 'zone':
                w.polyline3d(nom('zones'), pts, true);
                for (const trou of r.ouvertures) w.polyline3d(nom('zones'), trou.map(p => affiche(global, p)), true);
                break;
            case 'coupe':
                w.polyline3d(nom('coupes'), pts, r.mode === 'horizontale');
                break;
            default:
                w.point(nom('points'), pts[0][0], pts[0][1], pts[0][2]);
        }
        // Étiquette au centre : référence et valeur.
        const c: Triple = [0, 0, 0];
        for (const p of pts) for (let i = 0; i < 3; i++) c[i] += p[i] / pts.length;
        const v = valeurTexte(r);
        w.text(T, [c[0] + h * 0.5, c[1] + h * 0.5], h, v ? `${titreDe(r)} : ${v}` : titreDe(r), {}, c[2]);
    }
    downloadBlob(w.toBlob(ext), `${exportBaseName(say('releves.file'))}.dxf`);
};

// ── Fichier de relevés ──

const exporterFichier = (global: Global, releves: Releve[]) => {
    const store = getToolContext().releves;
    const carnet = store.toFile(releves, vueCourante(global));
    const blob = new Blob([JSON.stringify(carnet, null, 1)], { type: 'application/json' });
    downloadBlob(blob, `${exportBaseName(say('releves.file'))}.releves.json`);
};

// Importe un fichier choisi : rend un message pour le visiteur.
const importerFichier = async (file: File): Promise<string> => {
    const ctx = getToolContext();
    if (file.size > 8_000_000) return say('releves.import.too-big');
    const lecture = lireCarnetTexte(await file.text(), 'visiteur');
    if ('raison' in lecture) return say(`releves.import.${lecture.raison}`);
    let n = 0;
    ctx.track('carnet', say('history.releves-imported'), () => 0, () => {}, () => {
        n = ctx.releves.importFile(lecture.carnet);
    });
    return n ? say('releves.import.done', { n }) : say('releves.import.empty');
};

// ── Lien ──

const copierTexte = async (text: string): Promise<boolean> => {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        return false;
    }
};

// Lien vers la scène, relevés et vue compris. Rend le message à montrer.
const copierLien = async (global: Global, releves: Releve[]): Promise<string> => {
    const store = getToolContext().releves;
    if (!releves.length) return say('releves.link.empty');
    const code = await encoderLien(store.toFile(releves, vueCourante(global)));
    if (!code) return say('releves.link.too-long');
    const url = new URL(location.href);
    const reste = url.hash.replace(/^#/, '').split('&').filter(part => part && !part.startsWith('releves=')).join('&');
    url.hash = `${reste ? `${reste}&` : ''}releves=${code}`;
    return (await copierTexte(url.href)) ? say('releves.link.copied', { n: releves.length }) : say('releves.link.copy-failed');
};

// ── Rapport PDF ──

const rapportPdf = async (global: Global, releves: Releve[], settings: PdfSettings): Promise<string[]> => {
    const ids = new Set(releves.filter(r => r.type === 'coupe').map(r => r.id));
    const { planches, ids: faites } = await planchesDesCoupes(ids, settings.linesOnly);
    const vue = await captureView(global).catch((): Blob | null => null);
    const date = new Date();
    const locale = getLocale();
    const result = await relevesReportPdf({
        title: say('releves.pdf.title'),
        tableTitle: say('releves.pdf.table'),
        tableMore: say('releves.pdf.table-more'),
        columns: [say('releves.csv.ref'), say('releves.csv.name'), say('releves.csv.nature'), say('releves.csv.value'), say('releves.csv.detail')],
        rows: releves.map(r => ligne(global, r)),
        info: [
            [say('releves.pdf.date'), date.toLocaleDateString(locale, { dateStyle: 'long' })],
            [say('releves.pdf.frame'), global.coords.frameName],
            [say('releves.pdf.count'), String(releves.length)],
            [say('releves.pdf.sections'), String(planches.length)]
        ],
        note: say('releves.pdf.note'),
        view: vue,
        sheets: planches
    }, { ...settings, frameName: global.coords.frameName, cover: false, date, locale });
    downloadBlob(result.blob, `${exportBaseName(say('releves.file'))}.pdf`);
    const warnings = result.fallbacks.map(f => say('releves.pdf.fallback', { name: f.title, scale: f.scale }));
    const manquantes = [...ids].filter(id => !faites.has(id)).map(id => releves.find(r => r.id === id)?.ref).filter(Boolean);
    if (manquantes.length) warnings.push(say('releves.pdf.missing-sections', { refs: manquantes.join(', ') }));
    return warnings;
};

export { ligne, detail, exporterCsv, exporterDxf, exporterFichier, importerFichier, copierLien, rapportPdf };
