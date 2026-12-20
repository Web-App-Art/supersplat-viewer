# La maquette BIM sur la visite : ce que fait le visualisateur

> Écrit le 19/12/2026. Pendant, côté visualisateur des visites, de la spec
> `specs/bim-sur-releve.md` du dépôt `artlight`, **qui fait foi** quand les deux diffèrent
> (décisions D1 à D7 de Maxime du 19/12/2026, formats, données, écrans du CRM et de l'espace
> client, déploiement). Suite de `docs/outils-v2.md`, dont cette page reprend les règles : modules
> purs testés sous Node, recette pilotée sur la scène fabriquée, une PR par lot vers `dev`, rien
> déployé sans demande, aucun tiret cadratin.

## 1. Le rôle du visualisateur

Décision D1 : sur un projet qui a une maquette BIM et une visite, les deux visualisateurs
proposent les deux, mais **c'est celui-ci qui dessine la superposition**. La visionneuse BIM
(`@repo/visualisateur-bim`, dépôt `artlight`) ne redessine jamais les splats : elle renvoie ici.

Le visualisateur :

- reçoit ses maquettes d'une page hôte ou d'une adresse d'API (§3) ; il ne lit jamais un IFC ;
- **calcule** la pose d'une maquette géoréférencée (§4), ou aide une personne de l'équipe à la
  donner par trois points ; il ne l'**écrit** nulle part : il la rend à la page hôte du CRM ;
- n'affiche jamais, hors du CRM, une maquette dont la pose n'est pas validée (c'est le serveur
  qui ne la donne pas) ;
- parle à la visionneuse BIM dans **le repère du projet IFC** et par **GlobalId** : c'est la
  seule monnaie d'échange entre les deux.

## 2. Le fichier de superposition

Format `artlight.superposition/1` : un `.glb` léger écrit par `artlight` à la préparation d'une
maquette (description complète au §3.1 de la spec). Ce qu'il faut en savoir ici :

- un maillage et une primitive `LINES` (arêtes vives) par catégorie ; `POSITION` en mètres,
  convention glTF (Y en haut), relative à `extras.origine` ; attribut par sommet `_ELEMENT`,
  index dans `extras.elements` (`id` = GlobalId, `tag`, `classe`, `nom`, `niveau`, `categorie`,
  `origine` : `mesure`, `deduit` ou `suppose`, facultative) ;
- `extras.origine` et `extras.boite` sont dans le repère du projet IFC (Z en haut). Passage :
  `X = ox + x`, `Y = oy − z`, `Z = oz + y` ;
- `extras.georef` : la conversion de carte de l'IFC (`crs`, `datumVertical`, `est`, `nord`,
  `hauteur`, `abscisseX`, `ordonneeX`, `echelle`), ou `null`.

`src/maquette/superposition.ts` est la **copie** du lecteur de
`packages/visualisateur-bim/src/superposition.ts` (même règle que `releves-model.ts` et
`@repo/scenes/releves`) : à tenir en phase, même fichier d'essai et même banc des deux côtés.

## 3. Recevoir les maquettes

Une forme, `artlight.maquettes/1` : `{ maquettes: [{ id, titre, url, pose, poseValidee,
lienMaquette, ecarts, droits: { caler, relire } }] }`. `pose` : 12 nombres, lignes d'une matrice
3 × 4, **repère du projet IFC vers repère source de la visite** (celui du fichier de scan, Z en
haut, avant `sourceFromWorld`).

- **Dans un cadre** : la page hôte la joint à `artlight:config` (`src/tools/hote.ts`). Messages
  neufs, vérifiés à l'origine comme les autres :
  - vers la page : `artlight:maquette-pose` (pose proposée ou recalée, avec son contrôle),
    `artlight:maquette-element` (GlobalId, point et normale en repère IFC),
    `artlight:maquette-capture` (JPEG), `artlight:maquette-url` (adresse expirée) ;
  - vers la visite : `artlight:maquette-aller`, `artlight:maquette-capturer`,
    `artlight:maquette-url` (la réponse).
- **En pleine page** : `maquettesApi=<adresse>`, lue avec la session, en lecture seule (modèle
  de `relevesApi=`).
- **En local** (`localhost` seulement) : `?maquette=<url.glb>` et `?maquettePose=<12 nombres>`.
- Venant de la visionneuse BIM : `maquette=<id>`, `vueIfc=<position et cible>`,
  `element=<GlobalId>` ouvrent l'outil sur cette maquette, à cette vue, élément surligné.

## 4. La pose

`src/maquette/pose.ts`, pur :

- **par le géoréférencement** : conversion de carte de l'IFC (l'échelle ne s'applique pas aux
  hauteurs, comme dans le moteur), `proj4` vers le système de la visite (`CoordinateSystem`),
  hauteur NGF vers ellipsoïdale par RAF20 si `heightRef` est `ellipsoid`, moins
  `coordinates.offset`. Une grille de points passe par la chaîne, puis une similitude plane
  (rotation autour de la verticale, échelle, translation) et un décalage en hauteur sont ajustés
  aux moindres carrés. Le contrôle rend rotation, échelle, ondulation et résidu ; au-delà de
  5 mm de résidu, pas de pose ;
- **par trois points** : similitude sans échelle, verticale imposée ; le troisième point
  contrôle ;
- **affinage sur les murs** : distances des faces de la maquette aux centres de splats proches
  (`near-centers.ts`), rotation autour de la verticale et translation, 30 % des points les plus
  loin écartés, gardé seulement s'il améliore la médiane. Pas essayé : à mesurer avant de le
  garder.

Bancs : La Londe-les-Maures (Lambert-93 vers UTM 32 N : −4,239°, 0,999470, 48,42 m), Paris
(UTM 31 N : −0,018°, 0,999740, 43,80 m), Bordeaux (UTM 30 N : +4,305°, 1,000576, 46,03 m),
valeurs calculées avec `georef.calage_visite` du moteur ; et CC43 vers UTM 32 N (cas réel de La
Londe).

## 5. L'outil « Maquette »

Septième outil de la barre, présent seulement quand la visite a reçu une maquette ; permis avec
`outils=essentiels`. Panneau au gabarit des outils v2.

- Interrupteur, choix de la maquette, **Arêtes** (défaut), **Fantôme** (opacité réglable),
  **Pleine**, **rideau** vertical.
- Couleur : par catégorie, uniforme, par origine (si le fichier la porte), par écart (lot B).
- Niveaux et catégories à cocher.
- Toucher un élément : surlignage et fiche (nom, type, niveau, origine ; jamais le GlobalId en
  texte), « Ouvrir dans la maquette » (`lienMaquette` + `#releve=` en repère IFC), et dans le
  CRM « Ajouter une remarque » (message `artlight:maquette-element`).
- Les autres outils visent toujours le relevé ; l'accrochage propose en plus les sommets et les
  arêtes de la maquette affichée ; la Coupe trace la section de la maquette et l'exporte sur un
  calque `MAQUETTE`.
- Le passage en nuage de points garde l'état de l'outil dans l'adresse.
- La maquette n'est chargée qu'à l'ouverture de l'outil. Sur téléphone, au-delà d'un seuil de
  triangles (à mesurer), arêtes seules.

Rendu : `src/maquette/couche.ts`, sur la technique de `mesh-debug-overlay.ts` (passes après les
gaussiennes, tampon de profondeur neuf : la maquette se cache elle-même, elle n'est pas triée
avec les splats). L'affichage de mise au point des collisions ne change pas.

Pointage : lancer de rayon sur le maillage, module pur, structure accélératrice bâtie au
chargement.

## 6. Les écarts (lot B)

Fichier `artlight.ecarts/1` (§4.1 de la spec), donné par `ecarts` de la maquette : une ligne par
face (élément, plan en repère IFC, médiane signée, p95, parts à 2, 4, 8 cm, part vue, état).
Couleur « Par écart », curseur de tolérance (1, 2, 3, 5 cm ; 2 par défaut) qui déplace le seuil
sans rien recalculer, fiche de la face, liste des faces en alerte. Le secours « Calculer sur ce
poste » (CRM seulement) rejoue la règle du moteur sur le NUAGE de la visite dans un Worker,
jamais sur les splats.

## 7. Recette

`node scripts/scene-essai.mjs` écrit aussi la maison fabriquée au format de superposition
(`public/essai/maison/maquette.glb`, et une copie décalée de 30 cm et tournée de 2°). Partie
`maquette` de `scripts/recette-outils.mjs` : les trois affichages et le rideau, la fiche d'un
mur, le recalage par trois points de la copie décalée, la pose rendue à une page hôte d'essai,
`outils=essentiels`, l'aller vers la maquette. Partie `ecarts` (lot B) : « Par écart » sur la
maison au mur est décalé de 5 cm (`public/essai/maison/ecarts.json`). L'essai sur la vraie visite et la vraie maquette
de JNM se fait sur le Mac de Maxime (§8 de la spec) : l'IFC du client n'en sort pas.

## 8. Livraison

Une PR par lot vers `dev`, avec la PR du même lot dans `artlight`. Le visualisateur se déploie
AVANT le site, le CRM et l'espace client ; un visualisateur plus ancien ignore `maquettes` et
`maquettesApi=`, l'outil n'apparaît simplement pas. L'origine du visualisateur doit pouvoir lire
le bucket des maquettes (CORS, geste de Maxime décrit dans la spec).

## 9. Lot A : fait, écarts

Fait le 19/12/2026 (TKT-468), branche `claude/project-thread-j898jc`. Modules sous
`src/maquette/` : `superposition.ts` (lecture du fichier), `pose.ts`, `modele.ts` (assemblage
en repère du moteur), `pointage.ts` (rayon, sommet et arête proches), `coupe.ts` (section par un
plan, passage dans le repère du profil), `couche.ts` (rendu), `sources.ts`, `accroche.ts`
(registre lu par la visée et la Coupe), `classes.ts`, `outil.ts`. Bancs :
`tests/superposition.test.mjs`, `pose.test.mjs`, `pointage.test.mjs`,
`maquette-sources.test.mjs` (81 tests du fork passent) ; recette `RECETTE=maquette` de
`scripts/recette-outils.mjs`, 16 sur 16.

Mesuré sur la maison d'essai : la Mesure entre les deux angles de la façade lit 8,50 m avec la
maquette (accrochée à ses arêtes), 8,44 m sans (splats) ; une pose décalée de 30 cm et tournée
de 2° revient, par trois points, à 3 mm et 0,016° de la pose juste (écart du troisième point
0,4 cm).

Écarts à ce qui est écrit plus haut :

- **Pose par le géoréférencement : l'échelle s'applique aussi aux hauteurs**, comme
  IfcMapConversion le veut ; « l'échelle ne s'applique pas aux hauteurs » (§4) est faux. Sans
  effet mesurable sur une maison (0,5 mm sur 10 m à 0,99995).
- **Affinage sur les murs** : écrit et testé (`affinerSurMurs`), PAS proposé dans l'outil. Il
  sera branché après l'essai sur la visite de JNM, s'il améliore la médiane sur un vrai relevé.
- **Coupe** : calque `COUPE_MAQUETTE` (anglais `SECTION_MODEL`), aux noms des autres calques de
  la Coupe, et non `MAQUETTE`. La section est dessinée sur le profil par-dessus les points, en
  magenta, et refaite quand la maquette change (affichée, masquée, niveau ou catégorie,
  événement `maquette:dessin`). Elle suit les catégories et niveaux masqués, pas le rideau.
- **Rayons de pointage en pixels CSS** : `camera.screenToWorld` de PlayCanvas attend des pixels
  CSS (`clientWidth`), pas ceux du canevas. `rayPlaneHit` de `tool-pointer-handler.ts` et
  `translate-gizmo.ts` multiplient par `canvas.width / rect.width` : sans effet à
  `deviceScaleFactor` 1, à vérifier sur un écran Retina (défaut possible, antérieur au lot,
  non corrigé ici).
- **En local, une pose donnée n'est jamais « validée »** (`poseValidee: false`) : la validation
  est un geste du CRM.
- **Fiche avant les réglages** dans le panneau : c'est ce qu'on vient de toucher. Nombres
  écrits dans la langue de la page (`formatNumber`).
- **Remarque venue d'un élément demandé par la page** (`artlight:maquette-aller`) : `point` et
  `normale` sont nuls (aucun impact) ; la page place la remarque au centre de l'élément.
- **Passage en nuage de points** : `content-mode.ts` gagne `ajouterEtatAdresse` ; l'outil y
  garde `maquette=<id>` (et en local `maquette=<url>` et la pose calée). `vueIfc` et `element`
  ne suivent pas (la caméra suit déjà `view`). Non joué par la recette (la scène d'essai n'a
  pas de nuage) : à voir sur JNM.
- **Recette** : `scene-essai.mjs` ne fabrique pas de copie décalée ; la pose décalée est donnée
  dans la liste de la page hôte d'essai (ou par `maquettePose=` en local).
- **Visée** : l'accroche de la maquette ne vaut que si elle tombe dans le rayon de visée
  (`within`) ; pendant un calage, elle est coupée (le relevé seul répond).

## 10. Lot B : fait, écarts

Fait le 20/12/2026 (TKT-469), même branche. Le fichier `artlight.ecarts/1` est écrit par le
CRM, qui CONVERTIT le `ecarts_nuage.json` du moteur (le moteur n'est pas modifié). Module
`src/maquette/ecarts.ts` : COPIE de `@repo/visualisateur-bim/ecarts` du dépôt `artlight`
(lecture, état affiché, couleurs, synthèse), sans les textes, à tenir en phase. Banc
`tests/ecarts.test.mjs` (fixture `tests/donnees/ecarts-maison.json`, écrite par le
convertisseur du CRM à partir d'un rapport de moteur FABRIQUÉ pour la maison : mur est décalé
de 5 cm, une face en avant et l'autre en retrait). 87 tests du fork passent ; recette
`RECETTE=ecarts` de `scripts/recette-outils.mjs` 10 sur 10, `RECETTE=maquette` 17 sur 17.

Ce que fait l'outil : « Par écart » apparaît dans Couleur dès que les écarts sont lus (quatre
choix, deux par ligne) ; il passe d'Arêtes à Fantôme (une maquette lourde reste en arêtes),
montre la part des surfaces dans la tolérance, la tolérance (1, 2, 3, 5 cm), la légende, et
la liste des faces hors tolérance (30 au plus), chacune ouvrant la fiche de son élément. La
fiche porte, par face, la phrase (« La maquette est 5 cm en avant du relevé »), le p95, la
part à moins de 2 cm et la part vue.

Écarts à ce qui est écrit plus haut :

- **Pas de plan par face** : le moteur n'exporte pas le plan de chaque face, `plan` est nul
  en v1. La couleur se pose donc PAR ÉLÉMENT, celle de sa face la plus éloignée ; la fiche dit
  les faces une à une.
- **Un élément absent du fichier est gris foncé** (« Pas contrôlé ») en mode « Par écart ».
- **En local**, `maquetteEcarts=<url.json>` donne le fichier (jamais en production, comme
  `maquette=`). Dans un cadre, l'adresse vient du champ `ecarts` de la liste des maquettes.
- **La page hôte choisit la couleur** par `artlight:maquette-couleurs`
  (`{ couleurs: 'ecart' | 'categorie' | 'uniforme' | 'origine' }`) : la page « Sur le relevé »
  du CRM passe la visite en « Par écart » dans son mode Écarts et revient à « Par catégorie »
  en le quittant.
- **Secours « Calculer sur ce poste »** : PAS fait. Il attend qu'un vrai relevé montre un
  besoin ; les écarts viennent du moteur seul.
- **Centimètres** : sans « ,0 » pour un nombre rond (« 5 cm », « 1,2 cm »), millimètres sous
  1 cm.
