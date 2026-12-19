// ARTLIGHT (outils v2, lot A) : l'écriture des nombres des outils, en un
// seul endroit. Module PUR (ni DOM, ni moteur) : il est essayé tel quel par
// les bancs de tests/units.test.mjs.
//
// Règles (docs/outils-v2.md, §2.5, décision D6) :
// - une longueur s'écrit en mètres au centimètre par défaut (« 2,60 m ») ;
//   le réglage propose aussi les centimètres (« 260 cm ») et les millimètres
//   (« 2 600 mm »). Jamais de bascule automatique d'unité selon la valeur :
//   « 0,04 m » reste en mètres, c'est le réglage qui choisit ;
// - une valeur de CONTRÔLE (écart de planéité, flèche, tolérance) s'écrit
//   toujours en millimètres au dixième, quelle que soit l'unité choisie ;
// - une surface en m² à 2 décimales, un volume en m³ à 2 décimales (3 sous
//   1 m³), une pente en % à 1 décimale, un angle en degrés à 1 décimale ;
// - séparateurs de la langue partout (virgule décimale et espace fine
//   insécable des milliers en français), y compris sur la vue 3D.

type LengthUnit = 'm' | 'cm' | 'mm';

const LENGTH_UNITS: readonly LengthUnit[] = ['m', 'cm', 'mm'];

const DEFAULT_LENGTH_UNIT: LengthUnit = 'm';

const isLengthUnit = (value: unknown): value is LengthUnit => {
    return typeof value === 'string' && (LENGTH_UNITS as readonly string[]).includes(value);
};

// Un formateur par (langue, décimales) : Intl.NumberFormat coûte à créer et
// les étiquettes de la vue sont refaites à chaque image.
const formatters = new Map<string, Intl.NumberFormat>();

const formatter = (locale: string, decimals: number): Intl.NumberFormat => {
    const key = `${locale}|${decimals}`;
    let f = formatters.get(key);
    if (!f) {
        try {
            f = new Intl.NumberFormat(locale, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
        } catch {
            f = new Intl.NumberFormat('en', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
        }
        formatters.set(key, f);
    }
    return f;
};

// « -0,00 » n'a pas de sens à l'écran : une valeur qui s'arrondit à zéro
// s'écrit sans signe.
const formatNumber = (value: number, decimals: number, locale: string): string => {
    if (!Number.isFinite(value)) return '–';
    const factor = 10 ** decimals;
    const rounded = Math.round(value * factor) / factor;
    return formatter(locale, decimals).format(Object.is(rounded, -0) || rounded === 0 ? 0 : rounded);
};

// Espace insécable entre le nombre et son unité : « 2,60 m » ne se coupe
// jamais en fin de ligne.
const NBSP = '\u00a0';

const LENGTH_SPEC: Record<LengthUnit, { factor: number, decimals: number }> = {
    m: { factor: 1, decimals: 2 },
    cm: { factor: 100, decimals: 0 },
    mm: { factor: 1000, decimals: 0 }
};

// Longueur en mètres → texte dans l'unité choisie.
const formatLength = (meters: number, unit: LengthUnit, locale: string): string => {
    const spec = LENGTH_SPEC[unit] ?? LENGTH_SPEC.m;
    return `${formatNumber(meters * spec.factor, spec.decimals, locale)}${NBSP}${unit}`;
};

// Valeur de contrôle (écart, flèche, tolérance) : toujours en mm au dixième.
const formatControl = (meters: number, locale: string): string => {
    return `${formatNumber(meters * 1000, 1, locale)}${NBSP}mm`;
};

const formatArea = (squareMeters: number, locale: string): string => {
    return `${formatNumber(squareMeters, 2, locale)}${NBSP}m²`;
};

const formatVolume = (cubicMeters: number, locale: string): string => {
    const decimals = Math.abs(cubicMeters) < 1 ? 3 : 2;
    return `${formatNumber(cubicMeters, decimals, locale)}${NBSP}m³`;
};

// Pente : rapport (dénivelé / distance à plat) → « 1,5 % ».
const formatSlope = (ratio: number, locale: string): string => {
    return `${formatNumber(ratio * 100, 1, locale)}${NBSP}%`;
};

const formatAngle = (degrees: number, locale: string): string => {
    return `${formatNumber(degrees, 1, locale)}°`;
};

const formatPercent = (fraction: number, locale: string): string => {
    return `${formatNumber(fraction * 100, 0, locale)}${NBSP}%`;
};

const formatCount = (value: number, locale: string): string => formatNumber(value, 0, locale);

// Décomposition d'un segment pour le panneau de la mesure : on parle de
// distance « à plat » et de « dénivelé », pas de ΔX, ΔY, ΔZ.
type SegmentParts = {
    length: number;         // m, distance réelle
    horizontal: number;     // m, distance à plat
    rise: number;           // m, dénivelé signé (positif si le 2e point est plus haut)
    slope: number | null;   // rapport dénivelé / à plat ; null si vertical
    angle: number;          // degrés au-dessus de l'horizontale, signé
};

// a et b en coordonnées où `up` est la verticale (vecteur unitaire).
const segmentParts = (
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    up: readonly [number, number, number] = [0, 1, 0]
): SegmentParts => {
    const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const length = Math.hypot(d[0], d[1], d[2]);
    const rise = d[0] * up[0] + d[1] * up[1] + d[2] * up[2];
    const horizontal = Math.sqrt(Math.max(0, length * length - rise * rise));
    const slope = horizontal > 1e-9 ? rise / horizontal : null;
    const angle = Math.atan2(rise, horizontal) * 180 / Math.PI;
    return { length, horizontal, rise, slope, angle };
};

export {
    LENGTH_UNITS,
    DEFAULT_LENGTH_UNIT,
    isLengthUnit,
    formatNumber,
    formatLength,
    formatControl,
    formatArea,
    formatVolume,
    formatSlope,
    formatAngle,
    formatPercent,
    formatCount,
    segmentParts
};

export type { LengthUnit, SegmentParts };
