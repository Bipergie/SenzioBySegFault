# TEST-02 · Tests de bout en bout de la messagerie

La suite couvre la connexion à Senzio, l’échange de messages entre deux sessions navigateur et la reprise de la messagerie après une coupure réseau. La branche `chore/33-tests-e2e-playwright` part du commit `3a6016f` du `dev` officiel. [Ticket #33](https://github.com/Bipergie/SenzioBySegFault/issues/33)

## Périmètre et dispositif

Playwright pilote des contextes Chromium indépendants, avec leur propre session MSAL. Vite sert le point d’entrée habituel de Senzio et relaie les appels REST et Socket.IO au backend Fastify. Le backend utilise PostgreSQL et applique les migrations dans un schéma temporaire propre à chaque exécution. Il supprime ce schéma à l’arrêt de la fixture.

Playwright intercepte les requêtes vers Microsoft Entra ID. Le fournisseur simulé émet un code à usage unique et vérifie le défi PKCE lors de l’échange. Le frontend utilise son vrai client MSAL pour rediriger le navigateur, traiter le retour et conserver la session. Le backend vérifie la signature, l’audience et les claims du jeton d’accès de test avec une clé publique locale. Les essais utilisent des identités fictives et couvrent le parcours Senzio jusqu’à la frontière Entra. La connexion au tenant ISEN, le MFA et les politiques de ce tenant restent hors du périmètre automatisé. [Scénarios Playwright](../apps/frontend/test/e2e/messaging.test.mjs) · [Fournisseur Entra simulé](../apps/frontend/test/e2e/entra-provider.mjs) · [Fixture backend](../apps/backend/test/helpers/messenger-browser.ts)

## Connexion

Le navigateur ouvre l’accueil Senzio. Avant connexion, l’API refuse l’accès au profil avec un code HTTP `401`. Le clic sur « Se connecter avec Microsoft » lance le flux de redirection. Après le retour, le navigateur reçoit un `200` pour le profil attendu et affiche « Réseau disponible ». Au rechargement, il retrouve la messagerie à partir de la session conservée par MSAL.

**Résultat observé** · Le profil d’Alice correspond au compte de test et la session est restaurée au rechargement.

## Échange entre deux navigateurs

Alice et Bob se connectent dans deux contextes Chromium isolés. Alice ouvre une conversation privée depuis l’interface et Bob l’ouvre depuis la liste des conversations. Chacun envoie un message. Le test vérifie l’accusé d’envoi côté émetteur et la réception du même identifiant de message côté destinataire pendant que les deux fils restent ouverts.

**Résultat observé** · Les deux messages sont reçus dans la même conversation, un dans chaque sens.

## Coupure réseau et reconnexion

1. Après un premier échange en ligne, Playwright passe uniquement le contexte d’Alice en mode hors ligne. La fixture ferme aussi sa connexion Socket.IO déjà établie. Alice voit « Réseau indisponible » et Bob voit Alice « Hors ligne » tout en gardant sa propre connexion.
2. Bob envoie un message pendant la coupure. Il voit « Envoyé ». Alice ne le voit pas encore. Alice compose à son tour un message, qui apparaît « En attente » dans son fil et reste absent chez Bob.
3. Le réseau d’Alice est rétabli. Son fil rattrape le message de Bob et son message en attente est expédié. Bob envoie ensuite un nouveau message et Alice le reçoit. Après rechargement chez Alice, le test vérifie que chacun des quatre messages figure une seule fois dans chaque fil.

**Résultat observé** · Le rattrapage, la reprise des envois et la persistance sans doublon sont confirmés. La coupure porte sur la messagerie REST et Socket.IO. [Contrat de messagerie Socket.IO](API/senzio-socketio.md)

## Reproduire les tests

Depuis la racine du dépôt, avec Node.js 26 et Docker disponibles, installer les dépendances ainsi que Chromium.

```bash
npm --prefix apps/backend ci
npm --prefix apps/frontend ci
npm --prefix apps/frontend exec -- playwright install chromium
```

Sur un runner Ubuntu, ajouter `--with-deps` à la commande Playwright pour installer les bibliothèques système requises. Démarrer un PostgreSQL de test réservé à cet usage. Le rôle doit pouvoir créer des schémas.

```bash
docker run --detach --rm --name senzio-test-02-postgres \
  -e POSTGRES_USER=senzio -e POSTGRES_PASSWORD=senzio -e POSTGRES_DB=senzio_e2e \
  -p 127.0.0.1:55433:5432 postgres:17-alpine
docker exec senzio-test-02-postgres pg_isready -h 127.0.0.1 -U senzio -d senzio_e2e
```

Dès que PostgreSQL accepte les connexions, lancer les suites depuis le même terminal. Les tests démarrent Vite et le backend sur des ports locaux attribués automatiquement.

```bash
export TEST_DATABASE_URL=postgres://senzio:senzio@127.0.0.1:55433/senzio_e2e
npm --prefix apps/frontend run test:e2e
npm --prefix apps/frontend run test:browser
npm --prefix apps/frontend test
npm --prefix apps/frontend run build
npm --prefix apps/backend run typecheck
npm --prefix apps/backend test
docker stop senzio-test-02-postgres
unset TEST_DATABASE_URL
```

## Résultats locaux du 7 décembre 2026

Arch Linux x86-64, Node.js 26.13.1, Vite 8.4.0, Playwright 1.65.2, Chromium 159.0.8154.6 et PostgreSQL 17.12.

| Vérification | Résultat |
| --- | --- |
| `npm --prefix apps/frontend run test:e2e` | 3 scénarios réussis lors de chacune des 3 exécutions consécutives, aucun échec ni scénario ignoré. Le compteur Node.js inclut le test parent et affiche 4 réussites par exécution. |
| `npm --prefix apps/frontend run test:browser` | 8 réussites, aucun échec ni test ignoré, avec PostgreSQL actif. |
| `npm --prefix apps/frontend test` | 3 fichiers de tests réussis. |
| `npm --prefix apps/frontend run build` et `npm --prefix apps/backend run typecheck` | Compilation frontend et vérification TypeScript backend réussies. |
| `npm --prefix apps/backend test` | 145 tests réussis dans 18 fichiers, avec PostgreSQL actif. |
| `test:e2e` sans `TEST_DATABASE_URL` | Échec attendu, avec un message indiquant la variable à renseigner. |
| Nettoyage après les exécutions | 0 schéma `messenger_*` restant dans la base de test. |

Le proxy WebSocket de Vite a parfois journalisé `EPIPE` ou `ECONNRESET` lors de la fermeture des connexions, sans échec des assertions.

## Intégration continue

Le job GitHub Actions **Navigateur (Playwright + PostgreSQL)** se déclenche pour les changements frontend ou backend et sur `main`. Il installe Chromium, lance la suite navigateur existante avec PostgreSQL, puis exécute TEST-02. Le contrôle `CI OK` dépend du résultat de ce job. [Workflow CI](../.github/workflows/ci.yml)

Le premier passage sur GitHub Actions a échoué de façon intermittente lors de la lecture du corps de `GET /api/v1/me`. Chromium avait déjà quitté la page de retour de la redirection. Le scénario vérifie désormais le statut HTTP et l’adresse du compte dans l’écran « Mon profil », une fois la messagerie connectée. [Premier passage CI](https://github.com/Bipergie/SenzioBySegFault/actions/runs/47904791086/job/146926615175)
