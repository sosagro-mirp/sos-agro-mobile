# CLAUDE.md — App Móvil: SosAgro 4.C Field App

> Este archivo es la fuente de verdad para Claude Code en el repositorio `mobile/`.
> Léelo completo antes de ejecutar cualquier acción. Ver también el `CLAUDE.md` raíz del ecosistema.

@AGENTS.md

## Inicialización de sesión

1. Leer este archivo completo.
2. Si la sesión se abrió directamente en este repositorio y no en la raíz del
   ecosistema, leer también `../CLAUDE.md` y avisar al usuario de que el flujo de
   specs se gestiona desde allí.
3. Ejecutar `git status` y confirmar la rama actual.

---

## Flujo de trabajo

Los modos de trabajo, specs, diseño, agentes, pruebas manuales, reglas de git y
acciones prohibidas generales viven en el `CLAUDE.md` de la raíz del ecosistema
(`../CLAUDE.md`) y aplican también aquí. Los specs están en `../spec/`.

---

## Reglas generales

- Toda la comunicación con el usuario debe ser en español.
- Antes de editar cualquier archivo, leer su contenido completo.
- No adivines rutas, imports ni nombres de variables: confírmalos leyendo el código.
- Si tienes dudas bloqueantes, usa `AskUserQuestion` antes de proceder.
- Nunca interrumpas una tarea a mitad para pedir confirmación, salvo riesgo alto.
- Prefiere cambios quirúrgicos sobre refactors amplios no solicitados.
- **Leer `AGENTS.md` antes de usar cualquier API de Expo.** Las versiones de Expo cambian con frecuencia.

---

## Contexto del proyecto

App móvil para encuestadores y técnicos que aplican instrumentos de caracterización a agricultores en zonas rurales. Es el componente más completo de la herramienta de campo porque ofrece capacidades que la web no tiene:

- **Offline-first:** los datos se guardan localmente en SQLite y se sincronizan al backend automáticamente cuando hay conexión. El encuestador puede completar toda una jornada sin internet.
- **Captura multimodal:** además de texto y selección de opciones, soporta captura de **imágenes** (cámara), **audio/voz** y **GPS** directamente desde los instrumentos.
- **Borradores y reanudación:** una encuesta interrumpida puede reanudarse desde la última pregunta respondida.

Es la herramienta principal para trabajo en campo. La aplicación web es complementaria y aplica solo en contextos con conexión estable y sin necesidad de captura multimodal.

**Repositorio activo:** `01-SOSAgro/mobile/`

**Ecosistema:**
```
01-SOSAgro/
├── backend/    # API REST — NestJS (fuente de instrumentos, productores, cobertura, auth)
├── frontend/   # Admin + Encuestador web — Next.js
└── mobile/     # Esta app — React Native + Expo (offline-first)
```

> **Estructura de git:** Este directorio (`mobile/`) es un repositorio git **independiente y autónomo**. La raíz `01-SOSAgro/` es un repositorio aparte, solo de documentación, que ignora esta carpeta. No hay monorepo ni submódulos.

---

## Stack tecnológico

- **Framework:** React Native 0.81 + Expo ~54
- **Routing:** expo-router ~6 (file-based, similar a Next.js App Router)
- **Estado global:** Zustand ^5
- **Base de datos local:** expo-sqlite ~16 + Drizzle ORM ^0.45 (type-safe + migraciones)
- **Auth:** `expo-secure-store` (token cifrado en el dispositivo)
- **Red:** `@react-native-community/netinfo` + `httpClient.ts` custom (retry + backoff exponencial)
- **Background sync:** `expo-background-task` + `expo-task-manager`
- **Error tracking:** `@sentry/react-native`
- **Iconos:** `lucide-react-native`
- **Tests:** Jest + jest-expo + MSW (mocks de red)
- **E2E:** Maestro (YAML)
- **Build / OTA:** EAS (Expo Application Services)

### Comandos

```bash
# Desarrollo
pnpm start              # Servidor Expo (escanear QR con Expo Go)
pnpm android            # Emulador Android
pnpm ios                # Simulador iOS

# Tests
pnpm test               # Jest unit tests
pnpm test --watch       # Watch mode

# Typecheck / Lint
pnpm typecheck           # tsc --noEmit
pnpm lint                # expo lint (ESLint)

# Migraciones SQLite (Drizzle)
pnpm drizzle-kit generate   # Generar migración a partir de cambios en schema.ts

# Build EAS (requiere CLI de EAS instalado y autenticación)
eas build --profile development --platform android   # APK de desarrollo (dev client)
eas build --profile preview --platform android       # APK para pruebas internas
eas build --profile production --platform android    # AAB para Google Play
```

> **Nota:** El background sync **no funciona en Expo Go**. Requiere un EAS dev build (`development` profile) para probar tareas en background.

> **Nota (spec 52, 2026-07-29):** el disparo de sincronización al reconectar
> (`NetworkMonitor`, basado en `@react-native-community/netinfo`) también
> puede diferir entre Expo Go y un build nativo, aunque en teoría no depende
> de `expo-background-task`. Se confirmó que Expo Go no emite la secuencia de
> eventos de `NetInfo` con la misma fidelidad que un APK real: un caso que no
> sincronizaba solo en Expo Go sí lo hizo correctamente (~3.7s) en APK
> `preview`. Para cualquier caso de prueba que dependa de transiciones de
> conectividad (no solo de si hay red o no), reproducir en APK real antes de
> asumir que es un bug — Expo Go no es una base confiable para ese tipo de
> diagnóstico. Detalle completo en
> `spec/52_sincronizacion_automatica_al_reconectar.md` y
> `docs/testing/25-test-spec52.md`.

---

## Variables de entorno

- Archivo de referencia: `.env.example`
- Archivo real (nunca commitear): `.env`

| Variable | Descripción |
|----------|-------------|
| `EXPO_PUBLIC_API_BASE_URL` | URL base del backend |
| `EXPO_PUBLIC_SENTRY_DSN` | DSN de Sentry (opcional; vacío deshabilita) |

**Valores por entorno:**

| Entorno | `EXPO_PUBLIC_API_BASE_URL` |
|---------|---------------------------|
| Local (física / iOS sim) | `http://localhost:3000` |
| Emulador Android | `http://10.0.2.2:3000` (bridge al host) |
| Preview / Producción | `https://sosagroapi.up.railway.app` |

Los perfiles en `eas.json` inyectan automáticamente el valor correcto al hacer build.

---

## Backend y/o APIs

- **Base URL local:** `http://localhost:3000`
- **Base URL producción:** `https://sosagroapi.up.railway.app`
- **Autenticación:** JWT Bearer — token guardado en `expo-secure-store` (cifrado)
- **Cliente HTTP:** `src/api/httpClient.ts` — timeout 15s por request; reintenta internamente solo
  errores 5xx (máx 3 reintentos, backoff exponencial). Los errores de red (sin conexión, timeout)
  se propagan de inmediato como `NetworkError` — el reintento de esos casos ocurre una capa arriba,
  en `SyncQueueService` (ver "Reintentos" más abajo).

Módulos de API (`src/api/`):

| Archivo | Endpoints que consume |
|---------|----------------------|
| `auth.ts` | `POST /api/auth/login`, `GET /api/auth/me` |
| `instruments.ts` | `GET /api/instruments/:id/render`, `GET /api/instruments/by-code/:code` |
| `surveys.ts` | `POST /api/surveys` (sin `campaignSessionId` ni `stepOrder`), `PATCH /api/surveys/:id/sync`, `GET /api/surveys/:id/extraction`, `GET /api/surveys/mine` |
| `responses.ts` | `POST /api/responses/batch` |
| `farmers.ts` | `GET /api/farmers`, `GET /api/farmers/search?q=`, `POST /api/surveys/:id/extract-farmer` |
| `coverage.ts` | `GET /api/coverage/farmers/snapshot` (foto de cobertura de todos los productores, spec 103) |
| `consents.ts` | `POST /api/consents` con exactamente un ancla: `farmerId` o `surveyId` (spec 103) |
| `endpoints.ts` | Definiciones centralizadas de todas las rutas |

> **Spec 104 (etapa C, 2026-12-14):** se retiraron `campaigns.ts`, `campaignSessions.ts` y las
> rutas de campañas, sesiones de campaña, `check-duplicate`, `overwrite`, `skip-step` y
> `extract-crops`. El backend responde 400 si llega `campaignSessionId` a `POST /surveys` o
> `sessionId` a `POST /consents`; la app nunca los envía.

**Manejo de errores:**
- 5xx → reintentable dentro de `httpClient` (backoff exponencial, máx 3 intentos por request).
- Timeout / sin conexión (`NetworkError`) → no se reintenta dentro de `httpClient`; se propaga a
  `SyncQueueService`, que reintenta en la siguiente corrida de sync (backoff exponencial hasta
  `MAX_CONSECUTIVE_NETWORK_FAILURES = 5` fallos consecutivos).
- 401 con token (`AuthRequiredError`, spec 86) → sesión por renovar: el ítem vuelve a `pending`, sin
  sumar intentos; se corta el grupo de ese dueño. Nunca `failed_validation`.
- 429 → error pasajero (spec 86): el ítem vuelve a `pending` y se corta la corrida.
- Demás 4xx (403, 422…) → no reintentables; `syncQueue` los marca como `failed_validation`

---

## Arquitectura y patrones internos

```
mobile/
├── app/                          # Rutas Expo Router (file-based)
│   ├── _layout.tsx               # Root: auth check + inicialización DB
│   ├── login.tsx
│   ├── (tabs)/                   # Tab navigator (entrada: Productores, spec 103)
│   │   ├── productores/index.tsx # Lista offline de productores (búsqueda y filtros) — spec 103
│   │   ├── drafts/index.tsx      # Encuestas guardadas sin enviar
│   │   ├── sync/index.tsx        # Estado de cola de sincronización
│   │   ├── completed/index.tsx   # Encuestas realizadas (spec 92)
│   │   ├── plots/index.tsx       # Lotes (oculta, href: null)
│   │   └── requests/index.tsx    # Solicitudes de cambio
│   ├── productores/              # Flujo por productor (spec 103): [farmerId].tsx (ficha) y nuevo.tsx (alta offline)
│   └── instrument/[id]/          # start → question/[index] → review → completed
│
└── src/
    ├── api/                      # Clientes HTTP por dominio (ver tabla arriba)
    │
    ├── components/               # Componentes React Native reutilizables
    │   ├── consents/             # ConsentForm (alta de productor y ficha)
    │   ├── common/               # PrimaryButton, SecondaryButton, Screen (safe-area wrapper),
    │   │                          # ThemeToggle (spec 63)
    │   ├── drafts/               # DraftListItem
    │   ├── inputs/               # Todos los inputs de encuesta (ver tabla de tipos)
    │   ├── instrument/           # QuestionRenderer, QuestionScreen, ProgressBar, QuestionContainer
    │   ├── network/              # OfflineBanner
    │   ├── requests/             # ChangeRequestBanner, ChangeRequestForm
    │   └── sync/                 # SyncStatusBadge
    │
    ├── theme/                    # resolveTheme.ts (funciones puras), colors.ts
    │   │                          # (lightColors/darkColors), ThemeProvider.tsx + useTheme()
    │   │                          # — spec 63. Persistencia en storage/themeStorage.ts
    │   └── fonts.ts               # JetBrains Mono
    │
    ├── lib/                      # Utilidades puras
    │   ├── buildResponsesPayload.ts  # Serializa respuestas para el batch API
    │   ├── flattenSections.ts        # Aplana sections → array lineal de preguntas
    │   ├── isQuestionVisible.ts      # Evalúa condiciones de visibilidad
    │   ├── isAnswerComplete.ts       # Valida que una respuesta está completa
    │   ├── surveyAnchor.ts           # Ancla productor/finca/cultivo y regreso a la ficha (spec 103)
    │   ├── legacyCampaignDraft.ts    # Reanudar borradores de campaña heredados (spec 104, DH8-4)
    │   └── logger.ts                 # Logging estructurado con timestamp
    │
    ├── storage/                  # Persistencia local (SQLite via Drizzle)
    │   ├── db/
    │   │   ├── schema.ts         # Tablas: surveys, responses, syncQueue, instrumentCache, coverage…
    │   │   │                      # (campaign_cache, pending_sessions y session_crops quedan sin uso, spec 104 DH8-10)
    │   │   ├── db.ts             # Inicialización Drizzle + runner de migraciones
    │   │   └── migrations/       # Archivos SQL + index.ts
    │   ├── surveyDraftStore.ts   # CRUD encuestas en SQLite (draft → completed → synced)
    │   ├── syncQueue.ts          # Cola FIFO: enqueue, dequeue, retry management
    │   ├── instrumentCache.ts    # Cache de definiciones de instrumentos
    │   ├── coverageCache.ts      # Foto de cobertura de productores (spec 103)
    │   ├── pendingSessions.ts    # Solo lectura de sesiones de campaña heredadas (spec 104)
    │   ├── secureStorage.ts      # Token cifrado (expo-secure-store)
    │   └── themeStorage.ts       # Preferencia de tema (expo-secure-store) — spec 63
    │
    ├── store/                    # Zustand stores (estado en memoria)
    │   ├── useAuthStore.ts           # Auth: token, user, login, logout, session restoration
    │   ├── useCachedCampaignsStore.ts # «Actualizar»: foto de cobertura, instrumentos, productores
    │   │                              # (el nombre se conserva; ya no guarda campañas, spec 104)
    │   ├── useInstrumentSurveyStore.ts # Encuesta activa: contexto del productor, respuestas, debounced saves (250ms)
    │   └── useSyncStatusStore.ts      # Estado sync: online/offline, pendientes en cola
    │
    └── sync/                     # Motor de sincronización
        ├── SyncQueueService.ts   # Procesador FIFO con backoff exponencial
        ├── legacyCampaignIngest.ts # Datos heredados de campañas en la cola (spec 104, etapa C)
        ├── NetworkMonitor.ts     # Escucha reconexión → dispara sync inmediato
        └── BackgroundSync.ts     # Tarea programada cada 15 min (expo-background-task)
```

### Patrón de estado (capas)

```
SQLite (Drizzle)          ← fuente de verdad persistente (sobrevive kills de app)
    ↓ hidrata
Zustand stores            ← vista en memoria para UI reactiva
    ↓ leen
Componentes React Native  ← UI
```

### Patrón de sincronización

```
Usuario completa encuesta
    → surveyDraftStore: status = completed
    → syncQueue.enqueue(surveyId)
    → Si hay red: SyncQueueService.processAll() inmediatamente
    → Si no hay red: queda en cola
        → NetworkMonitor detecta reconexión → processAll()
        → BackgroundSync cada 15 min → processAll()
```

Reintentos: backoff exponencial, máx 5 intentos. Errores 4xx → `failed_validation` (no se reintenta).

---

## Flujos de uso de la aplicación

### 1. Autenticación (spec 86)
`login.tsx` → `POST /api/auth/login` → token **por usuario** en `expo-secure-store`
(`sosagro_token_<userId>` + puntero `sosagro_active_user_id`) + credencial sin conexión (PBKDF2 con
`@noble/hashes`, `offlineCredentialStorage`) → `useAuthStore` hidratado → tabs.

- **Tablets compartidas:** el login muestra "¿Quién va a encuestar?" con los usuarios que ya ingresaron
  en esa tablet; sin red se verifica la contraseña contra la credencial local (vigencia 30 días,
  bloqueo escalonado tras 5 fallos, 10 fallos exigen conexión).
- **Sesión local ≠ sesión con el servidor** (`useAuthStore.serverState`): un token vencido nunca cierra
  la sesión local; solo pasa a `reauth_required` (aviso "Renovar" con red) y apaga
  `useSyncStatusStore.isOnline` vía `authBlocked` para que las pantallas tomen el camino sin conexión.
  El 401 se clasifica en vencido/rechazado con la hora del servidor (`lib/authFailure.ts`).
- **Dueño por registro:** `owner_user_id` en `sync_queue`, `surveys` y `change_requests` (m0013). La
  sync agrupa por dueño y envía cada ítem con el token de su dueño (`opts.authToken`).
- **Salir:** ya no hay botón en el header; `app/account.tsx` ofrece "Cambiar de encuestador" (conserva
  todo) y "Cerrar sesión y olvidar esta tablet" (advertencia fuerte si hay pendientes; nunca borra SQLite).

Al relanzar la app, `_layout.tsx` restaura la sesión (`restoreSession()` lee la sesión activa de
SecureStore; `GET /api/auth/me` es solo un refresco en segundo plano).

### 2. Descarga («Actualizar» en Productores)
`useCachedCampaignsStore.refresh()` descarga a memoria y reemplaza la caché solo al final:
1. Foto de cobertura (`GET /api/coverage/farmers/snapshot`).
2. Instrumentos de las columnas de la foto (unión de `memberIds`) más S_REG/S1/S2.
3. Documento de consentimiento vigente y todos los productores (búsqueda sin conexión).

Todo guardado en `coverage_snapshot`, `farmer_coverage_cache`, `instrumentCache` y `farmerCache`
(SQLite). Spec 104: ya no hay descarga de campañas.

### 3. Identificación del productor
Desde la pestaña **Productores**: buscar en la lista offline o registrar uno nuevo
(`productores/nuevo.tsx` → consentimiento → S_REG). Ver el flujo 6.

### 4. Flujo de encuesta (offline-first)

1. Desde la ficha, «Aplicar» abre `instrument/[id]/start.tsx` con el contexto
   (`farmerId`/`farmId`/`farmCropId`); `beginSurvey()` crea el borrador local.
2. `QuestionScreen` aplana preguntas con `flattenSections`; `QuestionRenderer` elige el input.
3. Cada respuesta se guarda debounced (250ms) en SQLite via `useInstrumentSurveyStore`.
4. Al finalizar: `surveyDraftStore.markCompleted()` + `syncQueue.enqueue()`.
5. Si hay red → sync inmediato. Si no → queda en cola. Al terminar se vuelve a la ficha.

### 5. Borradores y reanudación

`drafts/` lista las encuestas con `status = draft`; al seleccionar una, la pantalla de pregunta
reanuda desde la última respondida (`resumeIndex`). Un borrador de campaña heredado
(`campaignSessionId` en SQLite, anterior al spec 104) se reanuda anclado al productor de su sesión
(`lib/legacyCampaignDraft.ts`); sin productor, como un borrador sin contexto (un S_REG, en modo
registro).

**Datos heredados de campañas en la cola (spec 104, etapa C):** `sync/legacyCampaignIngest.ts`.
Las encuestas con `campaignSessionId` se envían sin sesión ni paso, ancladas al productor del
borrador o, si falta, al de su sesión (leído de `pending_sessions` y de las encuestas hermanas);
sin productor conocido se envían igual, sin productor. Una constancia anclada a una sesión se
envía anclada al productor de la sesión (si es provisional, espera sin contar intento); sin
productor queda en `failed_validation` con un mensaje explícito. Un `skip-step` heredado queda en
`failed_validation` con un mensaje explícito (no lleva respuestas). Nada de esto corta la corrida.

---

### 6. Flujo por productor (spec 103, H6)

Pestaña **Productores** (entrada por defecto, `DEFAULT_ENTRY_ROUTE`); «Campañas» se retiró en el spec 104.
- **Foto de cobertura:** `refresh()` («Actualizar») descarga `GET /api/coverage/farmers/snapshot`, los instrumentos de la unión de `memberIds` de las columnas (más S_REG/S1/S2) y reemplaza todo al final; un instrumento de cobertura que falla se omite. Tras un sync que sacó entradas de la cola se refresca sola (`refreshCoverageSnapshot`). Guardada en SQLite: `coverage_snapshot` y `farmer_coverage_cache` (m0015) vía `storage/coverageCache.ts`.
- **Superposición local (DM5):** `lib/coverageOverlay.ts` suma lo aplicado en el dispositivo sobre la foto («aplicado en este dispositivo»), sin doble conteo; `lib/applyTargets.ts` decide «Aplicar» / «Aplicar de nuevo» / sin acción (DM8: productor sin finca o provisional no tiene acción en finca ni cultivo).
- **Encuesta anclada:** `start.tsx` recibe `farmerId`/`farmId`/`farmCropId` por parámetros (`lib/surveyAnchor.ts`); al terminar o salir vuelve a la ficha (`lib/productorNavigation.ts`).
- **Alta de productor nuevo:** `productores/nuevo.tsx` → consentimiento (se guarda ya, anclado al S_REG, sin encolar) → S_REG → `lib/registrationCompletion.ts` (id `local_farmer_*`, colisión de documento) → ficha. Al cerrar se encola la constancia. Un S_REG sin productor reanudado desde Borradores se cierra igual. `useInstrumentSurveyStore.registro` marca este modo y `initializeSurvey` lo limpia.
- **Consentimiento:** `lib/consentAnchor.ts` y `lib/saveAnchoredConsent.ts`; `SyncQueueService.processConsentEntry` envía `farmerId` o `surveyId` (traducido a `backendSurveyId`) y **difiere sin contar intento** mientras la encuesta ancla no exista en el backend o el productor sea provisional.
- **Sync:** `materializeSurvey` envía `farmId`/`farmCropId` (un cultivo sin finca no se envía); `applyResolvedExtraction` remapea el productor provisional en la foto y en las constancias.
- Sale por OTA (sin módulos nativos). Pruebas: `src/__tests__/e2e-103-*.test.ts` y `docs/testing/test-103-encuestador-movil-productor.md`.

## Tipos de pregunta y componentes

| `question.type` | Componente | Valor almacenado |
|-----------------|-----------|-----------------|
| `open_text` | `OpenTextInput` | `textValue` |
| `numeric` | `NumericInput` | `numericValue` |
| `yes_no` | `SingleChoiceList` | `optionId` + `booleanValue` |
| `single_choice` | `SingleChoiceList` | `optionId` |
| `likert` | `LikertScale` | `optionId` |
| `multiple_choice` | `MultipleChoiceList` | `optionIds[]` |
| `compliance` | `ComplianceInput` | `optionId` (Sí / No / N/A) |

---

## Convenciones de código

- Lenguaje: **TypeScript estricto** (`strict: true`).
- Archivos de módulo: `camelCase.ts` / `camelCase.tsx`.
- Componentes: `PascalCase.tsx`.
- Stores: `useCamelCase.ts` (prefijo `use`).
- No usar `any`; si es inevitable, documentar con `// TODO: type this`.
- Estilos: `StyleSheet.create()` o estilos inline — sin styled-components.
- Tipos globales del dominio: `src/types/`.
- Leer `AGENTS.md` antes de tocar cualquier API de Expo.

---

## Testing

- **Framework:** Jest + jest-expo
- **Ubicación:** `src/__tests__/`
- **Convención:** `*.test.ts`
- **E2E:** Maestro — `e2e/pollster-flow.yaml`
- **Mocks:** MSW + mocks manuales en `src/__tests__/__mocks__/`

Tests existentes:
- `buildResponsesPayload.test.ts`
- `db.test.ts`
- `httpClient.test.ts`
- `surveyDraftStore.test.ts`
- `SyncQueueService.test.ts`

El test E2E de Maestro (`e2e/pollster-flow.yaml`) recorría login → campaña → pre-encuesta → responder → kill de app → retomar borrador → modo avión → sync al reconectar. **Está obsoleto desde el spec 104 (etapa C):** ya no existen la pestaña «Campañas» ni la pre-encuesta; queda pendiente reescribirlo sobre la ficha del productor.

No borrar ni modificar tests existentes sin instrucción explícita. Las pruebas de
un spec se escriben al redactarlo, en rojo (`e2e-NNN-slug.test.ts`).

### Canal OTA (expo-updates)

Desde el spec 80 (2026-08-29), `expo-updates` está instalado y el canal OTA es efectivo: la mayoría
de los cambios puramente JS **ya no exigen build EAS** ni vuelta física por las tablets — se publican
con `eas update`. Ver `mobile/docs/ota-updates.md` para el procedimiento completo (qué va por OTA,
comando de publicación, verificación, rollback) y la regla de oro: **nunca tocar `version` en
`app.config.ts` salvo que se vaya a compilar e instalar un build nativo nuevo**.

**Pendiente del spec 80:** la Fase 4 (sourcemaps de Sentry para bundles OTA) ya tiene
`SENTRY_AUTH_TOKEN` registrado como secreto de EAS y `SENTRY_DISABLE_AUTO_UPLOAD: false` en
`eas.json`; falta verificarlo con un build y una publicación OTA reales (Fase 6).

### Pendientes de build EAS

`mobile/docs/pendientes-de-build.md` lleva la lista de cambios que **sí** exigen build nativo (no
alcanza con OTA — dependencias nativas, permisos, plugins de config, cambio de `version`; ver
`mobile/docs/ota-updates.md` para el criterio completo) y que todavía no se han verificado en un
build real. El plan de EAS tiene cupo limitado por mes, así que no se genera un build por cada
cambio de ese tipo.

- Al cerrar cualquier cambio de código en `mobile/` que exija build nativo, **agregar una fila a esa
  tabla** antes de continuar.
- **Cuando la tabla acumule 3 o más filas pendientes, o alguna sea bloqueante para una fecha
  comprometida** (ej. una ventana de instalación en tablets), señalarlo al usuario y **proponer**
  generar un build EAS `preview` que cubra todos los pendientes a la vez. Nunca generarlo sin esa
  propuesta y su confirmación explícita — la regla de "nunca ejecutar `eas build` sin autorización
  del usuario en esa misma instancia" sigue vigente sin excepción, sin importar cuántas filas se
  hayan acumulado.
- Al confirmarse un build, vaciar de la tabla las filas que cubre y registrar el `versionCode`
  resultante en el archivo `docs/testing/test-NNN` de cada spec afectado.

### Verificación previa a un build EAS

> Añadido tras el spec 80 (2026-08-29): un build `preview` falló en la fase `Run gradlew` por un
> problema de resolución de `@sentry/cli` bajo pnpm (`A problem occurred starting process
> '.../node_modules/@sentry/cli/bin/sentry-cli'`) — un error que **sí era detectable localmente**
> sin gastar cuota, y que ya se había topado una vez antes (2026-07-23, commit `b73119f`) sin
> diagnosticarse a fondo. El cupo de EAS es limitado y compartido entre Android e iOS: cada build
> fallido evitable es cupo real perdido.

**Antes de proponer o lanzar cualquier `eas build`**, correr esta secuencia y no proceder hasta que
todo pase:

1. `pnpm typecheck && pnpm lint && pnpm test` — en verde, sin excepciones nuevas.
2. `npx expo-doctor` — 18/18 (o el total vigente) sin issues.
3. `npx eas-cli build:inspect -p android -s pre-build -o <tmp-dir> -e <profile> --force` — corre
   `expo prebuild` y resuelve credenciales **sin subir nada a la cola de EAS** (no consume cupo).
   Detecta errores de configuración (`app.config.ts`, plugins, credenciales) antes de la fase nativa.
4. **Si hay Android SDK local** (`echo $ANDROID_HOME`, `ls ~/Library/Android/sdk` o equivalente),
   **`df -h /` muestra al menos ~6 GB libres**, y el cambio toca algo que solo falla en la fase de
   Gradle (dependencias nativas nuevas, plugins de config, tareas de Gradle de terceros como la de
   Sentry) — correr `npx eas-cli build:inspect -p android -s post-build -o <tmp-dir> -e <profile>
   --force`, que ejecuta el **build nativo completo** (Gradle + Android SDK) en la máquina local.
   Esto sí reproduce fielmente fallos de Gradle que `pre-build` no detecta, y tampoco consume cupo
   de EAS. Es más lento (varios minutos) y **pesado en disco**: la primera vez descarga la
   distribución de Gradle completa a `~/.gradle` (~4 GB) además de copiar el proyecto entero a
   `<tmp-dir>`. Verificar espacio libre **antes** de lanzarlo — se agotó el disco corriendo esto el
   2026-08-29 (quedaba menos margen del que parecía) y tumbó otras herramientas hasta liberar
   espacio. Borrar `<tmp-dir>` en cuanto termine la inspección, esté en verde o no.
5. Si algo de lo anterior revela un error, diagnosticar y corregir **antes** de proponer el build al
   usuario — no proponer "probemos en la nube a ver qué pasa" cuando el error es reproducible local.
6. Recién entonces, señalar al usuario lo que cubre el build propuesto (specs, filas de
   `pendientes-de-build.md`) y pedir su autorización explícita — sigue sin haber excepción a esa regla.

Este flujo no reemplaza el build real: `pre-build` no ejecuta Gradle, y ni siquiera `post-build` local
garantiza paridad 100% con el worker Linux de EAS (rutas, variante de OS, cachés). Pero cualquier
fallo de configuración, dependencias o de las primeras fases de Gradle debería aparecer aquí primero.

---

## Ejecución local y pruebas autónomas

> Lo que Claude necesita para levantar y probar este repositorio en modo remoto,
> celular o autónomo. En modo normal lo levanta el usuario.

| Proceso | Comando | Puerto o dispositivo | Cómo detenerlo |
|---------|---------|----------------------|----------------|
| Metro | `pnpm start` | `8081` | Detener la tarea o el PID registrado |
| Emulador Android | `emulator -avd <nombre>` (`emulator -list-avds` los muestra) | `emulator-5554` | `adb -s emulator-5554 emu kill` |
| App en el emulador | `pnpm android` | — | Detener la tarea de Metro |
| API de la que depende | Ver `../backend/CLAUDE.md` | `3000` | — |

- Probar primero en Expo Go, con las limitaciones descritas en "Comandos".
- **Modo remoto:** simulador en el equipo local, con Metro y la API por el túnel
  SSH. `expo start --tunnel` publica Metro en internet: pedir confirmación.
- Comandos útiles: `adb devices`, `adb exec-out screencap -p > captura.png`,
  `adb logcat`.

---

## Al implementar en este repositorio

- Analizar antes el impacto en:
  - El flujo offline (¿requiere datos pre-descargados?)
  - El schema SQLite (¿necesita migración Drizzle?)
  - La cola de sync (¿cambia el payload al backend?)
- Ante cualquier cambio en el schema SQLite, generar la migración con
  `pnpm drizzle-kit generate`.
- Para toda pantalla, seguir la skill `maquetar-ui` de la raíz, desde un diseño
  aprobado.

---

## Acciones prohibidas

> Claude nunca debe realizar las siguientes acciones sin confirmación explícita del usuario en esa misma sesión:

- Borrar archivos o carpetas.
- Ejecutar `eas build --profile production` sin confirmación explícita.
- Hacer push o merge a `main`, o push a `development`.
- Modificar `eas.json` sin avisar (afecta builds distribuidos).
- Instalar dependencias nuevas sin mencionarlo.
- Commitear archivos `.env*` reales.
- Modificar `schema.ts` sin generar la migración Drizzle correspondiente.

---

## Git

Las ramas y los commits siguen el `CLAUDE.md` de la raíz. Scopes habituales:
`sync`, `offline`, `inputs`, `auth`, `schema`.
