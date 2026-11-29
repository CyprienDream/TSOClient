import { describe, it, expect } from 'vitest';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const JS_DIR   = path.resolve(THIS_DIR, '../TSOClient/TSOClient/Resources/JS');

// Build a fresh sandbox loaded with amf3-scanner.js. The parser is a
// programmable stub: each `analyze(...)` call sets `state.nextBodies` and the
// FakeParser returns it from parseEnvelope. The classifier methods are no-op
// stubs; we only care about which bridge messages the scanner emits.
function buildScannerSandbox() {
    const sends = [];
    const state = { nextBodies: [] };

    function FakeParser() {}
    FakeParser.prototype.parseEnvelope = function() { return state.nextBodies; };
    FakeParser.prototype.amf3Val      = function() { return null; };

    const sandbox = {
        window: {
            _TSOAMFParser: FakeParser,
            _tsoClassifier: {
                classifyFromTask: () => null,
                classifySpec:     () => 'explorer',
                subtypeNameFor:   () => null,
            },
            _tsoSend:     (type, payload) => sends.push({ type, payload }),
            _tsoDiagLog:  () => {},
        },
        console,
        TextEncoder, TextDecoder,
        ArrayBuffer, Uint8Array, Date, WeakSet, Promise,
        webkit: { messageHandlers: { logger: { postMessage: () => {} } } },
    };
    vm.createContext(sandbox);
    const src = fs.readFileSync(path.join(JS_DIR, 'amf3-scanner.js'), 'utf8');
    vm.runInContext(src, sandbox, { filename: 'amf3-scanner.js' });

    return {
        sandbox,
        sends,
        analyze(bodies) {
            state.nextBodies = bodies;
            sandbox.window._tsoScanner.analyzeAMFBuffer(new ArrayBuffer(8), 'fetch');
        },
        specialistsCount() {
            return sends.filter((s) => s.type === 'SPECIALISTS').length;
        },
    };
}

// ── VO builders ─────────────────────────────────────────────────────────────
const FQN = (cls) => 'defaultGame.Communication.VO.' + cls;

function zoneVO({ owner, visitor, adventureName = null, mapWidth = 89, mapHeight = 196, zoneID = null }) {
    return {
        __class: FQN('dZoneVO'),
        mapWidth,
        mapHeight,
        zoneOwnerPlayerID:   owner,
        zoneVisitorPlayerID: visitor,
        adventureName,
        zoneID,
    };
}

function specVO({ uid1 = 1, uid2 = 2, name = 'Hans' }) {
    return {
        __class: FQN('dSpecialistVO'),
        uniqueID: { uniqueID1: uid1, uniqueID2: uid2 },
        name_string: name,
        specialistType: 1,
        garrisonBuildingGridPos: -1,
        task: null,
        skills: { __class: 'flex.messaging.io.ArrayCollection', source: [] },
    };
}

// Stand-in dBuildingVO carrying a buildingGrid — only used to defeat the
// "no game-world data" early-skip on incremental updates that have no dZoneVO.
function buildingVO({ grid = 100, buffs = null, uid1 = 0, uid2 = 0, skin = 'Warehouse' } = {}) {
    const out = {
        __class: FQN('dBuildingVO'),
        buildingGrid: grid,
        skin,
    };
    if (uid1 || uid2) {
        out.uniqueID = { __class: FQN('dUniqueID'), uniqueID1: uid1, uniqueID2: uid2 };
    }
    if (buffs) {
        out.buffs = {
            __class: 'flex.messaging.io.ArrayCollection',
            source: buffs,
        };
    }
    return out;
}

function envelope(...nodes) {
    return [{ value: nodes }];
}

describe('amf3-scanner home-zone gate', () => {
    it('emits SPECIALISTS on a home zone-load (owner == visitor, no adventure)', () => {
        const s = buildScannerSandbox();
        s.analyze(envelope(zoneVO({ owner: 1, visitor: 1 }), specVO({})));
        expect(s.specialistsCount()).toBe(1);
    });

    it('suppresses SPECIALISTS on a friend zone-load (owner != visitor)', () => {
        const s = buildScannerSandbox();
        s.analyze(envelope(zoneVO({ owner: 2, visitor: 1 }), specVO({})));
        expect(s.specialistsCount()).toBe(0);
    });

    it('suppresses SPECIALISTS on an adventure zone (adventureName set)', () => {
        const s = buildScannerSandbox();
        s.analyze(envelope(
            zoneVO({ owner: 1, visitor: 1, adventureName: 'TheBlackKnights' }),
            specVO({})
        ));
        expect(s.specialistsCount()).toBe(0);
    });

    it('keeps suppressing while away — incremental updates without dZoneVO inherit sticky off-home state', () => {
        const s = buildScannerSandbox();
        // First: enter friend's island. Gate flips to off-home.
        s.analyze(envelope(zoneVO({ owner: 2, visitor: 1 }), specVO({})));
        // Then: an incremental update (no dZoneVO) — building included only
        // to defeat the "no game-world data" early-skip, so the gate runs.
        s.analyze(envelope(buildingVO(), specVO({ uid1: 3, uid2: 4 })));
        expect(s.specialistsCount()).toBe(0);
    });

    it('keeps allowing while home — incremental updates without dZoneVO inherit sticky on-home state', () => {
        const s = buildScannerSandbox();
        s.analyze(envelope(zoneVO({ owner: 1, visitor: 1 }), specVO({})));
        s.analyze(envelope(buildingVO(), specVO({ uid1: 3, uid2: 4 })));
        expect(s.specialistsCount()).toBe(2);
    });

    it('reopens the gate when the player returns home from a friend', () => {
        const s = buildScannerSandbox();
        s.analyze(envelope(zoneVO({ owner: 1, visitor: 1 }), specVO({})));  // home
        s.analyze(envelope(zoneVO({ owner: 2, visitor: 1 }), specVO({})));  // visit friend
        s.analyze(envelope(zoneVO({ owner: 1, visitor: 1 }), specVO({})));  // return home
        // Three calls, only the friend-visit one was suppressed.
        expect(s.specialistsCount()).toBe(2);
    });

    it('type=1062 emits PUBLIC_TRADES with per-item id/slotType/slotPos/offer', () => {
        const s = buildScannerSandbox();
        const trade = (id, slotType, slotPos, offer, remainingTime, lotsRemaining) => ({
            __class: FQN('TradeWindow.dTradeObjectVO'),
            id, slotType, slotPos, type: 0, offer, remainingTime, lotsRemaining,
        });
        const resp = {
            body: {
                __class: FQN('dServerResponse'),
                type: 1062,
                data: {
                    __class: FQN('dServerActionResult'),
                    errorCode: 0,
                    data: {
                        __class: FQN('dGameTickCommandVO'),
                        mode: 1062,
                        data: {
                            __class: 'flex.messaging.io.ArrayCollection',
                            source: [
                                trade(42761633, 2, 0, 'Wood,1|EMEventResource,5|1', 3_600_000, 1),
                                trade(42760477, 0, 0, 'EMEventResource,650|BuildBuilding,Friary,1|1', 5_997_000, 1),
                            ],
                        },
                    },
                },
            },
        };
        s.analyze([{ value: [resp] }]);
        const emit = s.sends.find((e) => e.type === 'PUBLIC_TRADES');
        expect(emit, 'PUBLIC_TRADES not emitted').toBeTruthy();
        expect(emit.payload.items).toEqual([
            { id: 42761633, slotType: 2, slotPos: 0, type: 0,
              offer: 'Wood,1|EMEventResource,5|1', remainingTime: 3_600_000, lotsRemaining: 1 },
            { id: 42760477, slotType: 0, slotPos: 0, type: 0,
              offer: 'EMEventResource,650|BuildBuilding,Friary,1|1', remainingTime: 5_997_000, lotsRemaining: 1 },
        ]);
    });

    it('type=1062 populates _tsoOwnPublicTradeSlots with occupied {slotType: {slotPos}} map', () => {
        // Encoder auto-picks the next unused slotPos from this global. The
        // 1062 handler ingests the own-trade-window snapshot; without this
        // map, every dispatch would target slot 0 and duplicate trades get
        // silently dropped by the server despite an errorCode=0 ack.
        const s = buildScannerSandbox();
        const trade = (slotType, slotPos) => ({
            __class: FQN('TradeWindow.dTradeObjectVO'),
            slotType, slotPos,
        });
        const resp = {
            body: {
                __class: FQN('dServerResponse'),
                type: 1062,
                data: {
                    __class: FQN('dServerActionResult'),
                    errorCode: 0,
                    data: {
                        __class: FQN('dGameTickCommandVO'),
                        mode: 1062,
                        data: {
                            __class: 'flex.messaging.io.ArrayCollection',
                            source: [trade(0, 0), trade(2, 0), trade(2, 1), trade(2, 2)],
                        },
                    },
                },
            },
        };
        s.analyze([{ value: [resp] }]);
        expect(s.sandbox.window._tsoOwnPublicTradeSlots).toEqual({
            0: { 0: true },
            2: { 0: true, 1: true, 2: true },
        });
    });

    it('does not gate on auth-ctx zoneID — friend response is blocked even when _tsoAuthCtx still reads home', () => {
        // Precise regression: the game's "visit friend" outbound carries the
        // home zoneID, so _tsoAuthCtx.zoneID still reads home when the
        // friend-zone inbound lands. The pre-fix gate cached the home zoneID
        // on the first home observation and then trusted auth-ctx, which let
        // the friend payload through and corrupted the panel + auto-loop.
        const s = buildScannerSandbox();
        // Auth-ctx is set BEFORE the first home call — that's what the
        // pre-fix gate would have cached as `_homeZoneID`, then re-used for
        // subsequent payloads via `currentAuthZoneID() === _homeZoneID`.
        s.sandbox.window._tsoAuthCtx = { zoneID: 1234 };
        s.analyze(envelope(zoneVO({ owner: 1, visitor: 1 }), specVO({})));   // home — pre-fix caches 1234
        // Auth-ctx stays at 1234 (visit-friend outbound never updated it),
        // so the pre-fix gate's `1234 === 1234` check passes and admits the
        // friend payload. The new gate reads owner!=visitor from dZoneVO
        // and rejects it.
        s.analyze(envelope(zoneVO({ owner: 2, visitor: 1 }), specVO({})));   // friend
        expect(s.specialistsCount()).toBe(1);
    });

    // ── Friend-zone buff panel activation ────────────────────────────────
    // The buff panel must keep working while visiting a friend so the user
    // can buff the friend's buildings. That means BUILDINGS still flow on
    // friend zones, and a ZONE_CONTEXT emit tells Swift to blank the
    // specialists panel (which would otherwise be a stale home snapshot
    // with dispatch buttons pointing at the wrong zoneID).

    function contextEmits(s) {
        return s.sends.filter((e) => e.type === 'ZONE_CONTEXT');
    }
    function buildingsEmits(s) {
        return s.sends.filter((e) => e.type === 'BUILDINGS');
    }

    it('emits ZONE_CONTEXT on the initial home zone-load', () => {
        const s = buildScannerSandbox();
        s.analyze(envelope(zoneVO({ owner: 1, visitor: 1, zoneID: 42 }), specVO({})));
        const ctx = contextEmits(s);
        expect(ctx).toHaveLength(1);
        expect(ctx[0].payload).toEqual({ context: 'home', zoneId: 42 });
    });

    it('emits ZONE_CONTEXT with context=friend on home→friend transition', () => {
        const s = buildScannerSandbox();
        s.analyze(envelope(zoneVO({ owner: 1, visitor: 1, zoneID: 42 }), specVO({})));
        s.analyze(envelope(zoneVO({ owner: 2, visitor: 1, zoneID: 88 }), specVO({})));
        const ctx = contextEmits(s);
        expect(ctx).toHaveLength(2);
        expect(ctx[1].payload).toEqual({ context: 'friend', zoneId: 88 });
    });

    it('emits ZONE_CONTEXT with context=adventure when adventureName is set', () => {
        const s = buildScannerSandbox();
        s.analyze(envelope(zoneVO({ owner: 1, visitor: 1, zoneID: 42 }), specVO({})));
        s.analyze(envelope(
            zoneVO({ owner: 1, visitor: 1, zoneID: 500, adventureName: 'TheBlackKnights' }),
            specVO({})
        ));
        const ctx = contextEmits(s);
        expect(ctx).toHaveLength(2);
        expect(ctx[1].payload.context).toBe('adventure');
    });

    it('does not re-emit ZONE_CONTEXT when the context is unchanged across payloads', () => {
        // Home zone-loads happen on every reload; the wipe signal should only
        // fire on actual transitions, not every heartbeat.
        const s = buildScannerSandbox();
        s.analyze(envelope(zoneVO({ owner: 1, visitor: 1 }), specVO({})));
        s.analyze(envelope(zoneVO({ owner: 1, visitor: 1 }), specVO({ uid1: 3, uid2: 4 })));
        s.analyze(envelope(zoneVO({ owner: 1, visitor: 1 }), specVO({ uid1: 5, uid2: 6 })));
        expect(contextEmits(s)).toHaveLength(1);
    });

    it('emits BUILDINGS on a friend zone-load — buff panel needs the friend\'s buildings', () => {
        // Before the 2026-07-13 fix, the blanket !onHome return blocked every
        // downstream emission. The buff panel would go blank on friend visits
        // even though our own buff inventory is dispatchable there.
        const s = buildScannerSandbox();
        s.analyze(envelope(
            zoneVO({ owner: 2, visitor: 1, mapWidth: 89, mapHeight: 196 }),
            buildingVO({ grid: 100 })
        ));
        const b = buildingsEmits(s);
        expect(b).toHaveLength(1);
        expect(b[0].payload.items[0].gridIndex).toBe(100);
    });

    it('surfaces activeBuff and activeBuffApplianceMode from dBuffApplianceVO', () => {
        // The learner keys on (buffName, applianceMode); both fields must
        // pass through to Swift. Mode comes from dBuffApplianceVO.applianceMode.
        const s = buildScannerSandbox();
        s.analyze(envelope(
            zoneVO({ owner: 1, visitor: 1 }),
            buildingVO({
                grid: 100,
                buffs: [{
                    __class: FQN('dBuffApplianceVO'),
                    buffName_string: 'ProductivityBuffLvl3',
                    buffID: 42,
                    applianceMode: 2,
                }],
            })
        ));
        const b = buildingsEmits(s);
        expect(b).toHaveLength(1);
        const item = b[0].payload.items[0];
        expect(item.activeBuff).toBe('ProductivityBuffLvl3');
        expect(item.activeBuffApplianceMode).toBe(2);
    });

    it('re-emits BUILDINGS when an incremental payload introduces a new building (home)', () => {
        // Mine rebuilds arrive mid-session as a dBuildingVO without any
        // dZoneVO. Before the merge path we dropped them on the floor; now
        // we upsert into the running snapshot and re-emit the full list so
        // runAutoBuffSweep can buff the newly built mine.
        const s = buildScannerSandbox();
        // Full home zone-load seeds the snapshot with two buildings.
        s.analyze(envelope(
            zoneVO({ owner: 1, visitor: 1 }),
            buildingVO({ grid: 100, uid1: 10, uid2: 0 }),
            buildingVO({ grid: 200, uid1: 20, uid2: 0 })
        ));
        const initial = buildingsEmits(s);
        expect(initial).toHaveLength(1);
        expect(initial[0].payload.items).toHaveLength(2);
        // Incremental tick: a new mine appears at grid 300 (no dZoneVO).
        s.analyze(envelope(buildingVO({ grid: 300, uid1: 30, uid2: 0 })));
        const after = buildingsEmits(s);
        expect(after).toHaveLength(2);
        const grids = after[1].payload.items.map((it) => it.gridIndex).sort((a, b) => a - b);
        expect(grids).toEqual([100, 200, 300]);
    });

    it('evicts a stale uid at the same grid on rebuild (mine depletion → rebuild)', () => {
        const s = buildScannerSandbox();
        s.analyze(envelope(
            zoneVO({ owner: 1, visitor: 1 }),
            buildingVO({ grid: 100, uid1: 10, uid2: 0 })
        ));
        // Rebuild at the same grid with a new uid.
        s.analyze(envelope(buildingVO({ grid: 100, uid1: 99, uid2: 0 })));
        const after = buildingsEmits(s);
        expect(after).toHaveLength(2);
        const items = after[1].payload.items;
        expect(items).toHaveLength(1);
        expect(items[0].uid1).toBe(99);
    });

    it('does not re-emit BUILDINGS when the incremental payload is a duplicate heartbeat', () => {
        const s = buildScannerSandbox();
        s.analyze(envelope(
            zoneVO({ owner: 1, visitor: 1 }),
            buildingVO({ grid: 100, uid1: 10, uid2: 0 })
        ));
        // Same building arrives in a tick with no zone VO — identical content.
        s.analyze(envelope(buildingVO({ grid: 100, uid1: 10, uid2: 0 })));
        expect(buildingsEmits(s)).toHaveLength(1);
    });

    it('ignores incremental dBuildingVO on a friend zone — home snapshot stays intact', () => {
        const s = buildScannerSandbox();
        s.analyze(envelope(
            zoneVO({ owner: 1, visitor: 1 }),
            buildingVO({ grid: 100, uid1: 10, uid2: 0 })
        ));
        // Flip to friend context, then feed an incremental tick while off-home.
        s.analyze(envelope(zoneVO({ owner: 2, visitor: 1 })));
        const beforeIncremental = buildingsEmits(s).length;
        s.analyze(envelope(buildingVO({ grid: 500, uid1: 77, uid2: 0 })));
        // No new merge emit should fire off-home.
        expect(buildingsEmits(s)).toHaveLength(beforeIncremental);
    });

    it('leaves activeBuffApplianceMode null when the appliance has no mode field', () => {
        const s = buildScannerSandbox();
        s.analyze(envelope(
            zoneVO({ owner: 1, visitor: 1 }),
            buildingVO({
                grid: 100,
                buffs: [{
                    __class: FQN('dBuffApplianceVO'),
                    buffName_string: 'ProductivityBuffLvl3',
                    buffID: 42,
                }],
            })
        ));
        const item = buildingsEmits(s)[0].payload.items[0];
        expect(item.activeBuff).toBe('ProductivityBuffLvl3');
        expect(item.activeBuffApplianceMode).toBeNull();
    });

    // ── Geologist task completion push (mode=160 dFoundDepositVO) ────────

    function foundDepositVO({ uid1, uid2, resource = 'IronOre', gridIdx = 100,
                              amount = 500, maxAmount = 500, extras = [] }) {
        return {
            __class: FQN('UpdateVO.dFoundDepositVO'),
            specialistID: {
                __class: FQN('dUniqueID'),
                uniqueID1: uid1, uniqueID2: uid2,
            },
            depositVO: {
                __class: FQN('dDepositVO'),
                gridIdx, name_string: resource, amount, maxAmount,
            },
            exploredDepositResult: 1,
            extraDeposits_vector: {
                __class: 'flex.messaging.io.ArrayCollection',
                source: extras.map((ex) => ({
                    __class: FQN('UpdateVO.dFoundDepositVO'),
                    specialistID: {
                        __class: FQN('dUniqueID'),
                        uniqueID1: uid1, uniqueID2: uid2,
                    },
                    depositVO: {
                        __class: FQN('dDepositVO'),
                        gridIdx: ex.gridIdx, name_string: ex.resource ?? resource,
                        amount: ex.amount ?? amount, maxAmount: ex.maxAmount ?? maxAmount,
                    },
                    extraDeposits_vector: {
                        __class: 'flex.messaging.io.ArrayCollection', source: [],
                    },
                    depositSearchedFor: null,
                })),
            },
            depositSearchedFor: resource,
        };
    }

    function type1004Envelope(...cmdData) {
        return [{
            value: [{
                body: {
                    __class: FQN('dServerResponse'),
                    type: 1004,
                    data: {
                        __class: FQN('dServerActionResult'),
                        errorCode: 0,
                        data: {
                            __class: 'flex.messaging.io.ArrayCollection',
                            source: cmdData.map((cd) => ({
                                __class: FQN('dGameTickCommandVO'),
                                mode: cd.mode,
                                data: cd.data,
                            })),
                        },
                    },
                },
            }],
        }];
    }

    it('emits SPECIALIST_TASK_COMPLETED for a single mode=160 dFoundDepositVO push', () => {
        const s = buildScannerSandbox();
        // Prime home context — the scanner's type=1004 branch runs regardless
        // of zone context (completion pushes aren't gated), but the pipeline
        // needs a first walk to establish sane state.
        s.analyze(envelope(zoneVO({ owner: 1, visitor: 1 })));
        s.analyze(type1004Envelope({
            mode: 160,
            data: foundDepositVO({ uid1: 27678, uid2: 0, gridIdx: 7356 }),
        }));
        const completed = s.sends.filter((e) => e.type === 'SPECIALIST_TASK_COMPLETED');
        expect(completed).toHaveLength(1);
        expect(completed[0].payload.items).toEqual([{
            uid: '27678:0', uid1: 27678, uid2: 0,
            kind: 'geologist', searchedFor: 'IronOre',
            deposits: [{ gridIndex: 7356, resource: 'IronOre', amount: 500, maxAmount: 500 }],
        }]);
    });

    it('flattens extraDeposits_vector into a single deposits[] array on one item', () => {
        const s = buildScannerSandbox();
        s.analyze(envelope(zoneVO({ owner: 1, visitor: 1 })));
        s.analyze(type1004Envelope({
            mode: 160,
            data: foundDepositVO({
                uid1: 27678, uid2: 0, gridIdx: 7356,
                extras: [{ gridIdx: 2078, amount: 550, maxAmount: 550 }],
            }),
        }));
        const item = s.sends.find((e) => e.type === 'SPECIALIST_TASK_COMPLETED').payload.items[0];
        expect(item.deposits).toHaveLength(2);
        expect(item.deposits[0].gridIndex).toBe(7356);
        expect(item.deposits[1].gridIndex).toBe(2078);
        expect(item.deposits[1].amount).toBe(550);
    });

    it('emits one item per dGameTickCommandVO when several geologists finish on the same tick', () => {
        const s = buildScannerSandbox();
        s.analyze(envelope(zoneVO({ owner: 1, visitor: 1 })));
        s.analyze(type1004Envelope(
            { mode: 160, data: foundDepositVO({ uid1: 27678, uid2: 0, gridIdx: 7356 }) },
            { mode: 160, data: foundDepositVO({ uid1: 56125, uid2: 0, gridIdx: 8151 }) },
        ));
        const completed = s.sends.filter((e) => e.type === 'SPECIALIST_TASK_COMPLETED');
        expect(completed).toHaveLength(1);
        expect(completed[0].payload.items.map((it) => it.uid)).toEqual(['27678:0', '56125:0']);
    });

    it('ignores dGameTickCommandVO items with modes other than 160', () => {
        const s = buildScannerSandbox();
        s.analyze(envelope(zoneVO({ owner: 1, visitor: 1 })));
        s.analyze(type1004Envelope(
            { mode: 95, data: { __class: FQN('dServerAction') } },   // dispatch ack
            { mode: 1062, data: null },                              // trade push
        ));
        expect(s.sends.filter((e) => e.type === 'SPECIALIST_TASK_COMPLETED')).toHaveLength(0);
    });

    it('captures dZoneVO.zoneID into window._tsoCurrentZoneID', () => {
        // dispatchBuff prefers this global over the auth-ctx zoneID so buffs
        // land in the currently-visible zone rather than a stale home zoneID.
        const s = buildScannerSandbox();
        s.analyze(envelope(zoneVO({ owner: 2, visitor: 1, zoneID: 8888 })));
        expect(s.sandbox.window._tsoCurrentZoneID).toBe(8888);
    });
});
