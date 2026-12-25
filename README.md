# Clip

Presse-papier partagé en ligne, accessible par un code à 4 chiffres sur [clip.youndy.io](https://clip.youndy.io). Chaque code ouvre ou crée une conversation persistante qui s’actualise en direct entre tous les appareils.

## Fonctionnalités

- **Entrée par code** : un code à 4 chiffres ouvre la conversation existante ou en crée une nouvelle. Le code reste visible en permanence dans l’URL et dans la page.
- **Conversation en direct** : les messages arrivent instantanément via SSE, sans rechargement. Les messages de l’appareil en cours sont à droite et en foncé, ceux des autres appareils à gauche et en clair.
- **Texte, captures et fichiers** : copier-coller du texte, coller une capture d’écran (`Ctrl + V` ou bouton « Coller une capture »), joindre un fichier par le sélecteur ou par glisser-déposer.
- **Copie et téléchargement** : bouton « Copier » sur les textes, « Copier l’image » et « Télécharger » sur les images, « Télécharger » sur les fichiers.
- **Durée de vie** : 10 min, 1 h, 12 h, 24 h (par défaut) ou « Sans ». La conversation et ses fichiers sont effacés à l’échéance.
- **Règle des pièces jointes** : dès qu’une pièce jointe est en attente ou présente dans la conversation, l’option « Sans » disparaît et la durée maximale est plafonnée à 12 h (le serveur applique aussi la règle).
- **Nouveau code** : génère un code aléatoire à 4 chiffres et ouvre sa conversation.
- **Responsive** : interface dédiée ordinateur, tablette et téléphone, sans compte ni installation.
- **Durcissement de base** : en-têtes de sécurité, CSP, noms de fichiers assainis, téléchargements en pièce jointe, suppression des fichiers à l’expiration.

## Limites techniques

- Taille maximale par fichier : **50 Mo** (`MAX_FILE_MB`).
- Stockage maximal par conversation : **500 Mo** (`MAX_ROOM_MB`).
- Longueur maximale d’un message texte : **20 000 caractères**.
- Pas plus de 500 messages affichés n’est pas imposé ; la limite pratique vient du stockage de 500 Mo pour les fichiers.
- La durée de vie court à partir du dernier réglage de durée, pas à partir du dernier message. Choisir à nouveau une durée la relance.
- Pas de suppression manuelle d’un message ni de compte utilisateur ; seul le code protège l’accès.

## Pile technique

- Node.js 22 (modules natifs uniquement, aucune dépendance npm).
- `node:http`, `node:sqlite`, SSE pour le temps réel.
- Front HTML/CSS/JavaScript sans framework, polices Google Fonts.
- Image Docker `node:22-alpine`, données dans `/app/data` (SQLite + fichiers).

## Développement

```bash
npm test        # tests automatiques (node --test)
npm start       # démarre sur le port 3000 avec DATA_DIR=/app/data par défaut
DATA_DIR=./data PORT=3000 node server.js
```

Variables d’environnement : `PORT` (3000), `DATA_DIR` (`/app/data`), `MAX_FILE_MB` (50), `MAX_ROOM_MB` (500).

## API

- `GET /api/health` — état du service.
- `GET /api/rooms/:code` — ouvre ou crée la conversation, renvoie l’instantané.
- `PATCH /api/rooms/:code` — `{ "ttlSeconds": 600 | 3600 | 43200 | 86400 | null }`.
- `POST /api/rooms/:code/messages` — `{ "deviceId": "...", "text": "..." }`.
- `POST /api/rooms/:code/attachments?deviceId=...&text=...` — corps binaire, en-têtes `Content-Type` et `X-File-Name` (encodé).
- `GET /api/rooms/:code/attachments/:id` — fichier (image en ligne, le reste en téléchargement ; `?download=1` force le téléchargement).
- `GET /api/rooms/:code/events` — flux SSE (`snapshot`, `expired`).

## Déploiement

Déployé par Coolify depuis `Youndy-io/clip` (branche `main`, Dockerfile, port 3000), avec un volume persistant monté sur `/app/data` et le domaine `https://clip.youndy.io`. Le certificat HTTPS est géré par Coolify/Traefik.

— Naya
