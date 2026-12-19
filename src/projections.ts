// ARTLIGHT : définitions proj4 des systèmes gérés par le visualisateur (Lambert-93,
// zones CC, UTM WGS84), sorties de coordinates.ts pour être lues sans PlayCanvas
// ni le DOM (pose d'une maquette BIM sur la visite, bancs sous Node).

const LAMBERT93 = 2154;

const LAMBERT93_DEF = '+proj=lcc +lat_0=46.5 +lon_0=3 +lat_1=49 +lat_2=44 +x_0=700000 +y_0=6600000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs';

// Zones Lambert CC : EPSG 3942 (CC42) à 3950 (CC50), latitude centrale 42° à 50° N.
const CC_FIRST_ZONE = 42;

const CC_LAST_ZONE = 50;

const CC_EPSG_BASE = 3900;

const ccZone = (epsg: number): number | null => {
    const zone = epsg - CC_EPSG_BASE;
    return zone >= CC_FIRST_ZONE && zone <= CC_LAST_ZONE ? zone : null;
};

// Définition EPSG des zones CC : parallèles standard à ±0,75° de la latitude
// centrale, X = 1 700 000 m, Y = (zone − 41) × 1 000 000 + 200 000 m.
const ccDefinition = (zone: number): string => {
    return `+proj=lcc +lat_0=${zone} +lon_0=3 +lat_1=${zone - 0.75} +lat_2=${zone + 0.75} +x_0=1700000 +y_0=${(zone - 41) * 1000000 + 200000} +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs`;
};

// Zone CC d'une latitude : partie entière, bornée à CC42–CC50. Les zones se
// recouvrent (parallèles standard à ±0,75°) ; la partie entière colle à
// l'usage des géomètres sur nos chantiers (Callian, 43,62° N, en CC43 et non
// CC44 comme le donnerait l'arrondi). `displayEpsg` tranche au besoin.
const ccZoneAt = (lat: number): number => {
    return Math.min(CC_LAST_ZONE, Math.max(CC_FIRST_ZONE, Math.floor(lat)));
};

const LONGLAT_DEF = '+proj=longlat +datum=WGS84 +no_defs';

// Zone UTM WGS84 d'un code EPSG (326zz nord, 327zz sud), null sinon.
const utmZone = (epsg: number): { zone: number, south: boolean } | null => {
    const zone = epsg % 100;
    if (zone < 1 || zone > 60) return null;
    if (epsg - zone === 32600) return { zone, south: false };
    if (epsg - zone === 32700) return { zone, south: true };
    return null;
};

// Définition proj4 des systèmes gérés, null pour les autres.
const projDefinition = (epsg: number): string | null => {
    if (epsg === LAMBERT93) return LAMBERT93_DEF;
    const cc = ccZone(epsg);
    if (cc !== null) return ccDefinition(cc);
    const utm = utmZone(epsg);
    return utm ? `+proj=utm +zone=${utm.zone}${utm.south ? ' +south' : ''} +datum=WGS84 +units=m +no_defs` : null;
};

// Nom court du système : « UTM 32N », « Lambert-93 », « CC43 », sinon « EPSG:xxxx ».
const epsgName = (epsg: number): string => {
    if (epsg === LAMBERT93) return 'Lambert-93';
    const cc = ccZone(epsg);
    if (cc !== null) return `CC${cc}`;
    const utm = utmZone(epsg);
    return utm ? `UTM ${utm.zone}${utm.south ? 'S' : 'N'}` : `EPSG:${epsg}`;
};

export {
    CC_EPSG_BASE,
    LAMBERT93,
    LAMBERT93_DEF,
    LONGLAT_DEF,
    ccDefinition,
    ccZone,
    ccZoneAt,
    epsgName,
    projDefinition,
    utmZone
};
