# TSOClient — Claude context

## What this project is

Native macOS wrapper around The Settlers Online (TSO), built as an automation platform. The game runs inside a `WKWebView`. The current client is a **Unity WebGL** build; the backend still speaks AMF3/Flex over `fetch`, which is why the AMF3 scanner keeps working. Swift owns native chrome, data models, dispatch coordination, and panel UI; JavaScript owns in-page interception, AMF3 parsing/encoding, and texture patching.

**Unity-client implications** (do not relearn):
- The game canvas is a single WebGL2 context; there is no JS-accessible game state (`window.s_oIsland` / `s_oMain` / `s_oGame` **do not exist**). Camera position lives in the wasm heap.
- Building textures are fetched individually via `fetch()` from Ubisoft's CDN (`ubistatic-a.akamaihd.net/frontend/GFX_HASHED/building_lib/<sha1>.png`) — this is how the collectible texture patcher works. `<img>` elements are not used for game art.
- `gameevents.registerHook` exposes only coarse lifecycle triggers (`triggerLevelUp`, `triggerTutorialEnd`, `triggerFriendInvite`, `triggerClientLoaded`); not useful for game-state reading.
- **In-game UI does not refresh on injected dispatch.** Unity is locally authoritative: the in-game click handler updates wasm state *before* the network call, so our injection skips that step. Structurally unfixable from JS (see "Unity UI refresh dead end" below). Our panel flips optimistically via `markDispatched`; the Unity UI catches up on the next zone reload.
- Unity's wasm heap + GPU texture cache is the dominant RAM cost (~900 MB base, 2+ GB after zone-hopping). Not ours to shrink.

**Shipped automation:**
- **Collectible Highlighter** — texture substitution renders all 55 collectible types pink in-world.
- **Specialist Dispatch** — manual + per-kind bulk + per-row optimistic UI flip. AMF3 RPC reaches GameServer end-to-end.
- **Specialist Auto-Loop** — Explorer loop + per-subtype Geologist loops (Stone Cold / Diligent / Titanic). Per-uid wake-up timers driven by predicted duration; persisted across launches.
- **Buff Manager** — buff inventory + buildings panel grouped by `BuildingGroup`. Per-row dropdown is **scoped** to the building's group/skinBase (Barracks → `RecruitingBuff*`, Gold Mine → Gold Fever + workyard-generic, etc.). Separate **Zone buffs** dropdown at the top for `MultiplierBuffZone*` / `ProductivityBuffZone*` / etc. (dispatch wire not wired — opcode TBD). Works on friend visits: home map is persisted; friend map is in-memory, seeded to Fish Platter (`ProductivityBuffLvl1`) so a visit doesn't burn premium stacks. **Auto-loop is strictly home-only** — friend/adventure contexts neither sweep nor re-fire.
- **Player buff auto-detection** — PFB (×0.8 task time) detected from `dZoneVO.zoneBuffs` and folded into every duration estimate.
- **Idle sleep inhibitor** — keeps the app awake while auto-loops run (`ProcessInfo.beginActivity`).

**What a collectible is:** a resource item (herbs, banner, food cart, etc.) that spawns at a random map tile on the player's island and is picked up by clicking. *Not* a building, and *not* the per-building "ready to collect" stockpile. Mirrors what the **Pinky** Chrome extension and the Windows AIR client (`fedorovvl/tso_client`) do.

## Important reference files

- `amf-vo-keys.md` — captured key reference for `dPlayerVO` / `dZoneVO`.
- `building-skins.md` — canonical raw `skin` strings used by `building-categories.json`.
- `cdn-xml-catalog.md` — catalog of 25 startup-fetched `GFX_HASHED/*.xml` files.
- `amf-boot-audit.md` — records that **no server-side definitions endpoint exists**. Buff durations live in the Unity `.data` bundle.
- `buff-catalog.md` — community buff catalog (~65 buffs: raw → display → duration → effect → scope) plus **Observed buffID ↔ raw name** table.

## Where to find things

| Concept | Path |
|---|---|
| App entry + composition root | `TSOClient/App/` (`TSOClientApp.swift`, `AppEnvironment.swift`, `ContentView.swift`) |
| WKWebView + JS injection | `TSOClient/WebView/` |
| Swift↔JS bridge (protocols, dispatcher, per-type handlers, wire commands, ports) | `TSOClient/Bridge/` |
| Specialists (store, panel, coordinator, strategies, learner, registry) | `TSOClient/Features/Specialists/` |
| Buffs (store, buildings store, panel, coordinator, classifier, registry, learner) | `TSOClient/Features/Buffs/` |
| Collectibles store | `TSOClient/Features/Collectibles/` |
| Cross-cutting utilities (logger, KV store, resource loader, naming, sleep inhibitor, bulk dispatcher, formatters) | `TSOClient/Utilities/` |
| Injected JS | `TSOClient/Resources/JS/` |
| Data resources (hashes, categories, durations, naming) | `TSOClient/Resources/Data/` |
| CI pipeline | `.github/workflows/ci.yml` |

Xcode project uses a `PBXFileSystemSynchronizedRootGroup` — adding/renaming/moving `.swift` / `.js` / `.json` under `TSOClient/TSOClient/` needs **no pbxproj edits**.

## Architecture in one paragraph

`WebView` loads `thesettlersonline.com/en/play`. `JSInjection` installs the JS modules below at `atDocumentStart`. JS→Swift uses two `WKScriptMessageHandler` channels: `"logger"` (raw strings, prefixed `[JS]`) and `"tso"` (structured `{type, payload}`). `WebViewCoordinator` routes `"tso"` messages to `InboundDispatcher`, which looks up the handler for the `type` string and decodes the payload into its payload struct. `AppEnvironment` is the composition root: it builds every store, the `WKWebViewJSExecutor`, the `BridgeSender`, the dispatch coordinators, and registers every handler. Swift→JS goes through `BridgeSender.send(_ command: WireCommand)`: `DefaultWireCommandJSSerializer` encodes the payload to JSON, wraps it in an IIFE that calls `window.TSOBridge.receive(...)`, and the `JSExecutor` evaluates it. Coordinators depend on narrow **ports** (`SpecialistDispatchPort`, `BuffDispatchPort`, `TradeDispatchPort`) rather than `BridgeSender` directly, so tests can swap a `CapturingDispatcher`.

## JS module roster

Injection order is dependency-ordered; all at `atDocumentStart`.

| Module | Globals | Role |
|---|---|---|
| `bridge.js` | `TSOBridge`, `_tsoSend`, `_tsoTs`, `_tsoDiag`, `_tsoDiagLog` | Swift↔JS plumbing + gated diagnostic logger |
| `amf3-parser.js` | `_TSOAMFParser` | AMF0/AMF3 deserializer |
| `amf3-classifier.js` | `_tsoClassifier` | Specialist subtype tables + `classifySpec` + `learnFromOutbound` |
| `amf3-scanner.js` | `_tsoScanner` | Tree walker; emits COLLECTIBLES / SPECIALISTS / BUILDINGS / BUFFS / PLAYER_BUFFS / GAME_STATE / ZONE_CONTEXT |
| `amf3-net.js` | wraps `fetch` + `XHR` | Hands inbound buffers to the scanner, outbound to the classifier; caches `_tsoAuthCtx`, tracks `_tsoLastSeq` |
| `amf3-encoder.js` | `_TSORPC` + `DISPATCH_SPECIALIST` / `DISPATCH_BUFF` handlers | Trait-DSL AMF3 serializer; builds `RemotingMessage` envelopes |
| `collectible-patcher.js` | wraps `fetch`+`XHR` *again* | Returns synthetic 32×32 pink PNG for known collectible texture hashes |

## Bridge protocol

**JS → Swift (`"tso"`):**
- `COLLECTIBLES`  — `{mapWidth, mapHeight, items:[{gridIndex,x,y,assetName}]}`
- `GAME_STATE`    — `{state:"LOADED"|"ZONE_CHANGED"|"ZONE_LEFT", zoneId?}`
- `SPECIALISTS`   — `{items:[{uid,uid1,uid2,specialistType,subTypeId,subTypeName?,name,isIdle,skills,collectedTime?,bonusTime?,taskEndTime?,taskActionType?,taskSubTaskID?}], playerLevel?}`
- `BUILDINGS`     — `{items:[{gridIndex,skin,uid1,uid2,activeBuff?,activeBuffApplianceMode?,paused?}]}`. Emitted on full zone-loads AND on incremental ticks introducing a new/changed `dBuildingVO` (home only): the scanner keeps a running per-uid snapshot, merges deltas, evicts stale uids at the same grid (mine depletion → rebuild), and re-emits the full merged list. `activeBuffApplianceMode` comes from `dBuffApplianceVO.applianceMode` (duration-tier enum: 0 = self on own building; others unconfirmed). The learner keys on `(buffName, applianceMode)`.
- `BUFFS`         — `{items:[{uid1,uid2,buffName,resourceName,amount,insertedAt}]}`
- `PLAYER_BUFFS`  — `{pfbActive: bool}` (auto-detected from `dZoneVO.zoneBuffs`; PFB `buffID=663` confirmed)
- `ZONE_CONTEXT`  — `{context: "home"|"friend"|"adventure", zoneId?}` (see "Zone-context gate" below)

**Swift → JS (`BridgeSender.send`):**
- `DISPATCH_SPECIALIST` — `{uid1, uid2, actionType, taskCode, targetGrid}`
- `DISPATCH_BUFF`       — `{buffUid1, buffUid2, targetGrid}`

## AMF3 wire format (specialist dispatch)

**Trait member order is load-bearing on the wire.** `amf3-encoder.js` enforces it via the `trait(cls, members)` DSL. DO NOT reorder.

**AMF0 envelope:** version `00 03`, 0 headers, 1 body, target=`"null"` (string literal, not a service method), response=`"/N"` mirroring `_tsoLastSeq`, body=AMF0 `0x11` → Array containing one `RemotingMessage`.

- **`flex.messaging.messages.RemotingMessage`** (13 members): `source="com.bluebyte.game.servlet.EventHandler"`, `operation="ExecuteServerCall"`, `parameters=null`, `remoteUsername=null`, `remotePassword=null`, `correlationId=null`, `body=[dServerCall]`, `clientId=null`, `destination="SMC"`, `headers={__class:"", DSEndpoint:"SMC-Endpoint", DSId:<uuid>}`, `messageId=<uuid>`, `timestamp=0`, `timeToLive=0`.
- **`dServerCall`** (6): `type, zoneID, data, dsoAuthUser, dsoAuthToken, dsoAuthRandomClientID`. For specialist dispatch, `type=95`. Auth fields + `zoneID` + `DSId` are sniffed by `cacheAuthCtx` in `amf3-net.js` and stored on `_tsoAuthCtx`.
- **`dServerAction`** (4): `type, grid, endGrid, data`. `grid=0` for Geologist/Explorer; garrison grid for Generals. `endGrid=0` always (non-General).
- **`dStartSpecialistTaskVO`** (3): `uniqueID (dUniqueID {uniqueID1, uniqueID2}), subTaskID, paramString=null`.

**`credentials: 'omit'` is required** — server uses wildcard `Access-Control-Allow-Origin: *`, which forbids credentialed requests. Body-level `dsoAuthToken` is the sole auth.

### Task codes

| Specialist | `dServerAction.type` | `subTaskID` | Tasks |
|---|---|---|---|
| Geologist | 0 | 0–8 | Stone / Copper / Marble / Iron / Gold / Coal / Granite / Titanium / Salpeter |
| Explorer  | 1 | 0–6 | Treasure: Short / Medium / Long / VeryLong / Erudite / Colada / Longest |
| Explorer  | 2 | 0–3 | Adventure: Short / Medium / Long / VeryLong |
| General   | 12 | 0 | Send to Star Menu (`grid` = garrison grid index) |

Skill gates: Explorer skillID 39 (`TravellingErudite`) unlocks `1,4`; 40 (`BeanACollada`) unlocks `1,5`. Other Explorer skills: 23 Pilgrimage, 24 MountainBoots, 28 ExtendedWeekend, 35 Sabbatical, 36 Pathfinder, 41 FearlessHiker. Geologist level gates per `GeologistTask.minLevel` (Stone=0, Copper=9, Marble=19, Iron=20, Gold=23, Coal=24, Granite=60, Titanium=61, Salpeter=62).

## Specialist VO inventory

`dSpecialistVO` raw fields: `playerID, specialistType, name_string, currentHitPoints, faceType, xp, diceBonus, retreatThreshold, task, garrisonBuildingGridPos, xpProduced, battlesWon, unitsDefeated, buildingsDestroyed, skills, eventSkills, uniqueID, insertedAt, armyVO`.

| Field | Semantics |
|---|---|
| `specialistType` | Numeric subtype. Basic: 0=General, 1=Explorer, 2=Geologist. Premium variants have higher IDs (tables in `amf3-classifier.js`). |
| `task` | Active task VO when busy, `null` when idle. `dSpecialistTask_FindDepositVO` → Geologist; `dSpecialistTask_FindTreasureVO` / `dSpecialistTask_FindEventZoneVO` → Explorer. |
| `garrisonBuildingGridPos` | ≥0 for Generals (garrison grid); −1 for Explorers/Geologists. **Authoritative General indicator.** |
| `armyVO` | Present on ALL specialists — do NOT use for classification. |
| `uniqueID.uniqueID1/2` | Dispatch identifiers. |
| `insertedAt` | Unix timestamp of specialist creation (stable ID across sessions). |
| `collectedTime` | Elapsed time since task start in **base-time-equivalent ms** — ticks at `bonus/100 × wall clock`. Real elapsed sec = `ct/1000 × 100/bonus`. Counts UP. **No end-time field on the wire** — total duration comes from the registry. |

`isIdle: task === null`. Classification priority: (1) `garrisonBuildingGridPos ≥ 0` → General; (2) `_tsoSpecTypeHints[uid]` (learned from outbound `type=95` + prior task-VO observations); (3) task-VO class name → Geologist/Explorer; (4) numeric subtype tables; (5) `specialistType ∈ {0,3}` → General; (6) `name_string` keyword match; (7) default: Explorer. Hints are persisted on `_tsoSpecTypeHints` so idle specialists classify correctly on next zone-load.

## Duration estimation

`ExplorerDurationRegistry.estimate(task:subTypeId:skills:pfbActive:)` replicates fedorovvl's `user_exp_time_matrix.js`:
```
t = baseDurations[task]
for each skill with level>0 where scope matches task: t *= (1 - reduction[level-1]/100)
t *= 100 / timeBonus[subTypeId]
if pfbActive: t *= 0.8
```
Tables live in `explorer-durations.json`. PFB (`buffID=663` for 15-day variant) auto-detected by scanner from `dZoneVO.zoneBuffs` and lands in `SpecialistsStore.pfbActive`; panel toggle is a manual override that the next inbound payload reasserts.

`geologist-durations.json` covers base durations for every subTaskID. Time-bonus pinned subtypes (as of 2026-08-14): Diligent (59, -83% → 600 on marble/iron/coal/gold/granite/titanium/saltpeter), Chummy (62, -50% → 200 on stone/copper/marble/iron; +50% → 66 on others), Titanic (98, no bonus → 100). Lovely (40) remains `null` — strategy falls back to the learner. Skill effects for both scopes: `TendentiousGeologist` (10) → minerals; `OreCollector` (17) → ores.

`SpecialistDurationLearner` tracks every busy→idle transition: observed real-time duration is written to `learnedDurations[subTypeId:actionType:subTaskId]`, persisted, and a divergence log line fires when the registry disagrees by >5% (surfaces missing skill mappings / wrong `timeBonus`).

## Auto-loop architecture

`SpecialistDispatchCoordinator` owns the state machine; work is pluggable via `AutoLoopStrategy`:
- **`ExplorerAutoLoopStrategy`** — claims idle explorers running `autoExplorerLoopTask`. Arms a per-uid wake-up `Task` at `estimator.estimate + autoReDispatchBuffer (8s default)` after every dispatch and re-dispatches the same uid.
- **`GeologistAutoLoopStrategy`** — one per supported subtype (`GeologistAutoLoopSubtype.supported`). Same per-uid wake shape as explorer; falls back to `SpecialistDurationLearner.learnedDurations` when the registry has no bonus (Lovely). If both are missing, falls back to zone-reload re-fires.

Strategies register by id (`auto-loop-explorer`, `auto-loop-geologist-<subTypeId>`); `runAutoExplorerLoop()` / `runAutoGeologistLoop()` are facades. Adding a new auto-loop kind = new conformer + register call. Toggle state is persisted via `KeyValueStore`.

Buff auto-loop (`BuffDispatchCoordinator`): on every BUILDINGS payload, `runAutoBuffSweep` buffs any unbuffed, unpaused building whose category has a selection. Per-building wake timers re-fire at `learnedDuration + autoReBuffBuffer`. **Home-only** — `zoneContext != "home"` short-circuits both the sweep and `fireReBuff`, and off-home transitions cancel armed wakes so a visit can't fire against a friend's buildings.

## Buff categorization & scope

`buff-categories.json` drives every "what shows where" decision via four sections: `buildingBuffs`, `zoneBuffs`, `excluded` (prefixes/exact), plus `scopeByPrefix` (`includeGroups`/`excludeGroups`) and `scopeByName` (per-name `skinBases` whitelist). Classifier resolution (`BuffCategoryClassifier.appliesTo`): (1) reject non-building-buffs; (2) **per-name override wins** (longest match); (3) else longest `scopeByPrefix` match; (4) no rule → allow (new buff families don't vanish silently). Prefix overlap (`ProductivityBuffZone*` matching both building and zone prefix tables) resolves to zone.

Shipped scope rules live in `buff-categories.json` and are backed by `buff-catalog.md`. Known rough edges: new `ProductivityBuff*` variants in inventory (`Lvl20/21/24/27/28/102/104/105/107`, `EW1/2`, `Jewelcrafter2`, `ToyFactoryBuff3`) pass through as generic workyard — add `scopeByName` entries as wiki data comes in.

## Buff duration learning

`BuffDurationLearner` observes BUILDINGS payloads to learn per-buff durations (no definitions endpoint — `amf-boot-audit.md`). Keyed on `(buffName, applianceMode)` so e.g. a self-applied buff's duration doesn't average with a friend-applied one. Lookup chain: exact `(name, mode)` → any-mode bucket (`name|*`) → max across observed modes. Legacy v1 keys (name-only) migrate into the any-mode bucket on first load. `logSnapshot()` fires after every new learn.

## Collectibles & highlighting

Highlighting = **texture substitution**: `collectible-patcher.js` intercepts `fetch()` + `XHR` for collectible building PNG textures (SHA-1 match against 55 hashes in `collectible-hashes.json`, from `perceptron8/pinky.ext`) and returns a synthetic 32×32 pink PNG. Unity uploads it as a GL texture. No overlay canvas needed.

Collectibles in AMF are `dBuildingVO` whose `buildingName_string` (or `skin`) starts with `"Collectible"`. Position: `buildingGrid` flat index → `gridX = gi % mapWidth`, `gridY = floor(gi / mapWidth)`. Map dims from `dZoneVO.mapWidth × mapHeight` (observed 89×196). Pickup = `DestructBuildingResultVO.gridIndex`; pickup responses have `allBuildings.length === 0` and the scanner handles the destruct early. Settings endpoint (`r03-ls.thesettlersonline.com/settingsdefine…`) is filtered. GameServer realm `r03-gs003.thesettlersonline.com/GameServer/amf` is sniffed live and tracked on `_tsoRealmUrl`.

## Key invariants

- `WebView.updateNSView` guards `webView.url == nil` — don't remove or the game reloads on every SwiftUI state change.
- JS injection order: **bridge → amf3-parser → amf3-classifier → amf3-scanner → amf3-net → amf3-encoder → collectible-patcher**. The patcher wraps `window.fetch` *after* amf3-net; reversing breaks AMF3 parsing on non-collectible URLs.
- AMF3 VO trait member order is load-bearing on the wire. `amf3-encoder.js` enforces it via `trait(cls, members)` — DO NOT reorder.
- **Zone-context gate** (`amf3-scanner.js`): every payload is classified `home | friend | adventure` from `dZoneVO.{zoneOwner, zoneVisitor}PlayerID + adventureName`. Context is sticky across incremental payloads. Emission by context:
  - **home**: full extraction.
  - **friend**: `BUILDINGS`, `BUFFS`, `PLAYER_BUFFS` emitted so the buff panel targets friend buildings with our inventory; `COLLECTIBLES` and `SPECIALISTS` suppressed. `BUFFS` walk filters `ctx.playerVOs` to the visitor's `dPlayerVO` (`userID == zoneVisitorPlayerID`) so a friend's inventory doesn't poison ours.
  - **adventure**: pipeline frozen entirely.
  Every transition emits `ZONE_CONTEXT`; `ZoneContextHandler` wipes `SpecialistsStore` + `CollectiblesStore` off-home, and `BuffDispatchCoordinator.setZoneContext` swaps its selection map (home ↔ in-memory friend-map seeded to Fish Platter) and cancels pending re-buff wakes. The specialist wipe pauses auto-loop wake timers implicitly (`fireReDispatch` re-reads `store.items` and bails on absent uid).
- **Buff dispatch zoneID sourcing** (`amf3-encoder.js dispatchBuff`): opcode 61 prefers `_tsoCurrentZoneID` (last inbound `dZoneVO.zoneID`) over `_tsoAuthCtx.zoneID`, which lags on visit-friend transitions.
- **Public trade `slotType`** is the ask category: `slotType=0` with `costsBuff` populated (building/buff ask), `slotType=2` with `costsRes` (resource ask). Mismatched slotType fails silently (`errorCode=0` ack, trade never lands). Private trades: `slotType=4`. Current panel only builds resource-for-resource, so `TradeCoordinator.sendPublic` hardcodes `slotType=2`. A buff-ask flow would need to populate `costsBuff` as `dBuffVO { uniqueId1, uniqueId2, buffName_string, resourceName_string, amount, recurringChance, randomSeed, sourceZoneId, mapLevel, insertedAt }` (order load-bearing) with `slotType=0`.
- **Public trade `slotPos`** auto-increments within its `slotType` category. `slotPos=0` is free; higher is paid (server tallies total active-trades — no coin field on wire). `amf3-scanner.js` ingests every `type=1062` payload into `_tsoOwnPublicTradeSlots`; `dispatchTrade` auto-picks the lowest unused index. Duplicate `(slotType, slotPos)` is silently dropped.
- **Public trade cancel** is opcode **1056** with `dServerCall.data = dIntegerVO { value: <dTradeObjectVO.id> }`. Response echoes as `dGameTickCommandVO { mode: 1060, data: dTradeCompleteUpdateVO { tradeOffers: [dTradeCompleteVO { tradeID, returnedItem, tradeDeleted: true }] } }`. `PublicTradesStore` mirrors 1062 snapshots indexed by `id`; `TradeCoordinator.cancel(tradeId:)` optimistically drops the row.
- `WKUserContentController.add(_:name:)` retains the handler — `WebViewCoordinator` is `NSObject`, no wrapper needed.
- `@Observable` (Swift 5.9 macro, not `ObservableObject`). `@State` at the owner site; the class reference propagates.
- `BridgeSender` does NOT hold a `WKWebView`. It depends on `JSExecutor`; the actual `WKWebView` is late-bound inside `WebView.makeNSView` (so the sender exists before the view does).
- Coordinators depend on ports (`*DispatchPort`), the learner exposes a lookup (`SpecialistDurationLookup`), the handler sees a runner (`SpecialistsAutoLoopRunner`), the row's countdown reads through `DurationEstimator`. These seams let a test swap a fake without spinning up the environment.
- Resource registries (`NamingRegistry`, `BuildingCategoryRegistry`, `BuffCategoryClassifier`, `ExplorerDurationRegistry`) load via `ResourceLoader`; missing JSON logs and falls back to empty — production uses `.default`.

## Unity UI refresh dead end

There is **no JS-side way** to make Unity repaint the specialist icon / countdown bar after an injected dispatch. Unity is locally authoritative and updates wasm UI state *before* firing the network call. Reconnaissance (module `unity-probe.js`, deleted 2026-07-12) confirmed: clicking the in-game dispatch button produces zero `SendMessage` calls; module exports are stripped (no `_Specialist*` / `_Refresh*` symbols); manual in-game dispatch emits a single `type=95 actionType=0` byte-identical to ours — no follow-up refresh opcode. Mitigation is optimistic UI in our own panel (`markDispatched`); the Unity UI catches up on the next zone reload.

## False leads — do not revisit

| Approach | Why ruled out |
|---|---|
| Iso-diamond `(gx-gy, gx+gy)` coord transform | AMF coords are already screen-aligned. |
| Overlay canvas + camera tracking | Unity has no JS-accessible camera globals; superseded by texture substitution. |
| `jsOverlay` / `jsURLRewriter` / `tso-asset://` scheme | Unity doesn't use `<img>` for building sprites. |
| XHR-only texture interception | Unity loads via `fetch()`. |
| GL-atlas sprites | Wrong — individual per-building CDN fetches. |
| `sendServerAction(opcode, ...)` as top-level AMF3 args | Envelope is Array containing `RemotingMessage` wrapping `dServerCall`. Target = `"null"`. |
| `dStartSpecialistTaskVO` fields `specialistUID` / `task` / `depositGridPos` / `duration` | Actual: `uniqueID, subTaskID, paramString`. |
| `dSpecialistVO` fields `name` / `level` / `skillLevel` / `currentTask` / `taskEndTime` | Actual: `name_string, specialistType (num), task (VO|null), uniqueID`. No `level`. |
| `armyVO` presence → General | On ALL specialists; use `garrisonBuildingGridPos ≥ 0`. |
| `specialistType` 1=Geologist, 2=Explorer, 3=General | Live: 1=Explorer, 2=Geologist, 0/3=General, higher = premium. |
| `isIdle: task !== null` | `task` is null for idle; correct is `=== null`. |
| `credentials: 'include'` in fetch | Server uses wildcard `Allow-Origin: *`; must be `'omit'`. |
| Hardcoded response counter `/1` | Server may reject replays; mirror `_tsoLastSeq`. |
| Unity repaint via `SendMessage` / wasm `ccall` / server refresh opcode | See "Unity UI refresh dead end". |
| `collectedTime` as remaining-time clock | It's elapsed ms since task start, scaled by `bonus/100`. Remaining needs registry base-duration. |
| Geologist subTaskID 7 label "Alloy Ore" | In-game label is **Titanium**. |

## Local workflow

- **Build via CLI** (structured errors without opening Xcode):
  ```
  DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
  xcodebuild -project TSOClient/TSOClient.xcodeproj -scheme TSOClient \
             -destination 'platform=macOS' build 2>&1 | grep -E "error:|warning:" | head -40
  ```
- **Swift single-file typecheck:** `swiftc -typecheck -sdk $(xcrun --show-sdk-path) -target arm64-apple-macos14.0 <file>.swift`
- **JS debugging:** `webkit.messageHandlers.logger.postMessage(...)` streams to `[JS]` lines; `window._tsoDiag = true` from Safari Web Inspector enables gated `_tsoDiagLog` traces. Never remove the `"logger"` handler registration.
- **File log:** `FileLogger` mirrors every line to `~/Library/Containers/sleepyTown.TSOClient/Data/Library/Logs/TSOClient/latest.log` (truncated per launch). Under `xcodebuild test` (detected via `XCTestConfigurationFilePath`), output routes to `tests.log` so tests don't clobber a live `latest.log`.
- **Buff-seeding workflow** — pin `buffID ↔ raw name`:
  1. Apply buff via our panel (log: `[BuffAll] grid=X buff=<rawName>` pins the dispatched name).
  2. Reload zone (visit friend + return) — scanner only emits full BUILDINGS on zone-load.
  3. Grep `latest.log` for `[Buff:applied] grid=X` — same grid, now with `buffID=N` + `applianceMode=M`.
  4. Record in `buff-catalog.md` under "Observed buffID ↔ raw name".
  Diagnostics: `[Buff:mode-first-seen]` (once per `(buffID, mode)` per session), `[Buff:cleared]` (buff dropped), `[BuffInventory]` (full raw-name roster, once per session). Delta tracker is home-only.

## Testing & CI

### Swift suite (Swift Testing, not XCTest)

Test target `TSOClientTests`. Suites by topic (extend before creating a new file):
- `BridgeTests` — `InboundDispatcher`, `WireCommandJSSerializer`
- `CoordinatorTests` — `SpecialistDispatchCoordinator`, `BuffDispatchCoordinator` (selection, bulk, auto-loop)
- `StoreTests` — every `@Observable` store (apply / index / clear / version)
- `HandlerTests` — `InboundMessageHandler` side effects (auto-loop kick, ZONE_LEFT wipe, PFB sink)
- `AvailabilityTests` — `SpecialistKindPolicy` + `TaskCode.isAvailable`
- `TradeTests`, `RegistryTests`, `SpecialistLearnerTests`, `DifferTests`, `UtilityTests`

Mocks (`Mocks.swift`): `MockLogger`, `MockKeyValueStore`, `MockResourceLoader`, `MockJSONFileStore`, `FakeDurationEstimator`, `FakeAutoLoopRunner`, `CapturingDispatcher` (conforms to all three dispatch ports). Extend these — don't invent parallel fakes.

Run:
```
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
xcodebuild -project TSOClient/TSOClient.xcodeproj -scheme TSOClient \
           -destination 'platform=macOS' test
```

### JS suite (Vitest)

`js-tests/` imports production JS unmodified via a `vm` sandbox with stubbed `window` / `webkit.messageHandlers.logger` / `fetch`. Suites: `parser.test.js`, `encoder.test.js`, `classifier.test.js`, `scanner.test.js`, `net.test.js`. Run: `npm test`. Do NOT add `module.exports` shims to JS modules — the sandbox loader is the contract; add stubs to it instead.

### When adding code, write a test for…

| Change | Test |
|---|---|
| New `@Observable` store | `StoreTests` (apply / index / clear). `ZoneLifecycle` conformer → add to `HandlerTests.GameStateHandlerTests.zoneLeftClearsAllRegisteredStores`. |
| New `InboundMessageHandler` | `HandlerTests` for side effects (auto-loop kick, coordinator wake). |
| New `WireCommand` | `BridgeTests.RenderJSExpressionTests` — pin `type:`, keys, any `CodingKeys` rename. |
| New AMF3 VO / changed trait member order | `js-tests/encoder.test.js` — pin `Object.keys(parsed)` after encode→parseEnvelope. |
| New AMF3 primitive | `js-tests/parser.test.js` roundtrip. |
| New classifier rule / numeric subtype | `js-tests/classifier.test.js`. |
| New skill / level gate | `AvailabilityTests` — gate predicate + `TaskCode.isAvailable(for:playerLevel:)`. |
| New `SpecialistKindPolicy` conformer | `AvailabilityTests` — `defaultTaskCode`, `taskLabel`, `isAvailable` for every code. |
| New `ResourceLoader` consumer | `RegistryTests` — happy + missing-file + malformed-JSON. |
| New `JSONFileStoring` consumer | `StoreTests` / `TradeTests` with `MockJSONFileStore` — load-from-persisted + first-time-write. |
| New `AutoLoopStrategy` | `CoordinatorTests` — candidates filter, `reDispatchDelay`, settings persistence. |
| New dispatch port | Extend `CapturingDispatcher`; assert captured `WireCommand` shape. |
| New pure utility / formatter | `UtilityTests`. |
| Changed `SpecialistsDiffer` invariants | `DifferTests` — same-shape + reshape branches. |

### Anti-patterns

- Don't spin up `AppEnvironment` in a test — fake the narrow seam.
- Don't mock `BridgeSender` — use `CapturingDispatcher` and assert on the captured `WireCommand`.
- Don't gate tests on wall time — `BulkDispatcher(interCallDelayNs: 0)` + `FakeDurationEstimator`.
- Don't write UI tests — no UI target, Unity wasm is opaque.

### CI

`.github/workflows/ci.yml` runs on every `pull_request`: `Build & Test` on `macos-26` (ad-hoc signed, `xcodebuild build` + `test`) and `JS Tests` on `ubuntu-latest` (`npm install` + `npm test`). Branch protection on `main` requires both green.

## What does NOT exist yet

- **In-game UI refresh on injected dispatch** — structural Unity limitation.
- **Geologist bonus for Lovely (40)** — `timeBonus` null; strategy falls back to learner.
- **General dispatch auto-populated `garrisonBuildingGridPos`** — value is on `dSpecialistVO` but not threaded into `SpecialistItem`.
- **Zone-buff dispatch** — classifier identifies them; Apply button disabled (server opcode / VO shape unknown). Capture: `window._tsoDiag = true` in Web Inspector, apply a zone buff in-game, grep `latest.log` for the outbound body.
- **Buff scope pinning for new `ProductivityBuff*` variants** — see "Buff categorization".
- **Adventure features, trading, building/production automation.**
- **UI tests.**
