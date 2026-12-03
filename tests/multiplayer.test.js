// Regression tests for the host-authoritative match loop in js/multiplayer.js.
//
// These drive the host `Session` directly (no WebRTC). We stub the Trystero
// send-actions and the local roster, then run the match under fake timers so we
// can observe the exact sequence of phase snapshots the host broadcasts.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  Session,
  COUNTDOWN_MS,
  QUESTION_MS,
  GRACE_MS,
  REVEAL_MS,
  HOST_WAIT_MS,
} from '../js/multiplayer.js';

// Build a host Session wired up enough to run the match loop offline.
function makeHost(onState) {
  const session = new Session('TEST', true, { name: 'Host', callbacks: { onState } });
  session.selfId = 'host';
  session.roster = new Map([
    ['host', { name: 'Host', isHost: true }],
    ['guest', { name: 'Guest', isHost: false }],
  ]);
  // Trystero send-actions are normally wired in _connect(); stub them out.
  session._sendGo = () => {};
  session._sendSt = () => {};
  return session;
}

describe('multiplayer host match loop', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('reveals (and scores) every question even when a late answer lands during the reveal', () => {
    const states = [];
    const session = makeHost((snap) => states.push({ ...snap }));

    const COUNT = 3;
    session._beginMatch([2], COUNT, 12345);

    // Run the 3-2-1 countdown out to the first question.
    vi.advanceTimersByTime(COUNTDOWN_MS);

    // Q0: the host answers correctly. This opens the grace window.
    const q0 = session.questions[0];
    session._handleInput('host', { qIndex: 0, value: q0.answer, reactionMs: 5 });

    // Grace window elapses -> Q0 resolves and we enter the reveal phase.
    vi.advanceTimersByTime(GRACE_MS);

    // A late (but still correct) answer from the guest arrives DURING the reveal
    // window — the original symptom. The host must ignore it, not re-resolve.
    session._handleInput('guest', { qIndex: 0, value: q0.answer, reactionMs: 50 });

    // Play out the remainder of the match (reveals + unanswered question timeouts).
    vi.advanceTimersByTime((REVEAL_MS + QUESTION_MS) * COUNT);

    // Every question index must reach a 'reveal' phase exactly once. With the bug,
    // a second advance timer is scheduled and Q1 is skipped (painted, then instantly
    // replaced by Q2) — so index 1 never reveals.
    const revealedIndexes = states
      .filter((s) => s.phase === 'reveal')
      .map((s) => s.qIndex);

    for (let i = 0; i < COUNT; i++) {
      expect(revealedIndexes.filter((x) => x === i)).toHaveLength(1);
    }

    // And every question index must have been presented to players.
    const questionIndexes = new Set(
      states.filter((s) => s.phase === 'question').map((s) => s.qIndex)
    );
    for (let i = 0; i < COUNT; i++) {
      expect(questionIndexes.has(i)).toBe(true);
    }

    // The point for Q0 is awarded once, not twice (the duplicate resolve also
    // double-counted the score before the fix).
    const ended = states.filter((s) => s.phase === 'reveal' || s.phase === 'ended').pop();
    const total = ended.players.reduce((sum, p) => sum + p.score, 0);
    expect(total).toBe(1);
  });
});

describe('buildQuestions grid mode', () => {
  it('draws BOTH factors from the selection in grid mode (the "hard ones" sub-grid)', async () => {
    const { buildQuestions } = await import('../js/multiplayer.js');
    const sel = [6, 7, 8];
    for (const op of ['mul', 'add', 'sub']) {
      const qs = buildQuestions(sel, 200, 42, op, { grid: true });
      expect(qs).toHaveLength(200);
      for (const q of qs) {
        if (op === 'sub') {
          expect(sel).toContain(q.b);
          expect(sel).toContain(q.answer); // the difference
        } else {
          expect(sel).toContain(q.a);
          expect(sel).toContain(q.b);
        }
      }
    }
  });

  it('keeps whole-table behaviour by default (other factor spans 0..12)', async () => {
    const { buildQuestions } = await import('../js/multiplayer.js');
    const qs = buildQuestions([7], 300, 7, 'mul');
    const others = new Set(qs.map((q) => (q.a === 7 ? q.b : q.a)));
    expect(others.size).toBeGreaterThan(3);
    expect([...others].some((n) => n < 6)).toBe(true);
  });

  it('honours the requested question count and is deterministic per seed', async () => {
    const { buildQuestions } = await import('../js/multiplayer.js');
    const a = buildQuestions([3, 9], 20, 99, 'mul', { grid: true });
    const b = buildQuestions([3, 9], 20, 99, 'mul', { grid: true });
    expect(a).toHaveLength(20);
    expect(a).toEqual(b);
  });
});

// The lobby is host-as-hub: guests render the host's roster, not their own
// direct mesh links, so a failed guest<->guest WebRTC link can't hide a player.
describe('multiplayer lobby roster (host as hub)', () => {
  it('host broadcasts its roster whenever it changes', () => {
    const sent = [];
    const host = new Session('TEST', true, { name: 'Host' });
    host.selfId = 'host';
    host.roster.set('host', { name: 'Host', isHost: true });
    host._sendHi = () => {};
    host._sendRo = (data) => sent.push(data);

    host._peerJoined('g1');
    host._recvHi({ name: 'Ann', host: false }, 'g1');

    expect(sent.at(-1)).toEqual([
      { id: 'host', name: 'Host', isHost: true },
      { id: 'g1', name: 'Ann', isHost: false },
    ]);
  });

  function makeGuest() {
    const rosters = [];
    const guest = new Session('TEST', false, { name: 'Ann', callbacks: { onRoster: (l) => rosters.push(l) } });
    guest.selfId = 'g1';
    guest.roster.set('g1', { name: 'Ann', isHost: false });
    return { guest, rosters };
  }
  const HOST_ROSTER = [
    { id: 'host', name: 'Host', isHost: true },
    { id: 'g1', name: 'Ann', isHost: false },
    { id: 'g2', name: 'Bo', isHost: false }, // a guest Ann has NO direct link to
  ];

  it('guest shows the host roster, including guests it has no direct link to', () => {
    const { guest, rosters } = makeGuest();
    guest._recvRo(HOST_ROSTER, 'host');

    expect(guest.hostId).toBe('host');
    expect(rosters.at(-1).map((p) => p.name)).toEqual(['Host', 'Ann', 'Bo']);
    expect(rosters.at(-1).find((p) => p.id === 'g1').isSelf).toBe(true);
    expect(guest.players()).toEqual(rosters.at(-1));
  });

  it('guest ignores a roster from a peer that is not the host', () => {
    const { guest, rosters } = makeGuest();
    guest._recvRo(HOST_ROSTER, 'g2');                 // g2 is not marked host in it
    expect(rosters).toHaveLength(0);
    guest.hostId = 'host';
    guest._recvRo([{ id: 'g2', name: 'Bo', isHost: true }], 'g2'); // impostor host
    expect(rosters).toHaveLength(0);
  });

  it('guest not yet linked to the host lists only itself', () => {
    const { guest } = makeGuest();
    guest.roster.set('g2', { name: 'Bo', isHost: false }); // direct guest link only
    expect(guest.players()).toEqual([{ id: 'g1', name: 'Ann', isHost: false, isSelf: true }]);
  });
});

// A guest that never links to the host must fail loudly instead of sitting in an
// empty lobby. Drives _connect() against a stubbed Trystero room.
describe('multiplayer guest join: host unreachable', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.doUnmock('https://esm.sh/trystero@0.21.4/nostr'); });

  async function joinAsGuest() {
    const handlers = {};
    vi.doMock('https://esm.sh/trystero@0.21.4/nostr', () => ({
      selfId: 'g1',
      joinRoom: () => ({
        makeAction: (name) => [() => {}, (fn) => { handlers[name] = fn; }],
        onPeerJoin: () => {}, onPeerLeave: () => {}, leave: () => {},
      }),
    }));
    const errors = [];
    const found = [];
    const session = new Session('ABCD', false, {
      name: 'Ann',
      callbacks: { onError: (m) => errors.push(m), onHostFound: () => found.push(true) },
    });
    await session._connect();
    return { session, handlers, errors, found };
  }

  it('fails with an error naming the room when the host never connects', async () => {
    const { errors } = await joinAsGuest();
    vi.advanceTimersByTime(HOST_WAIT_MS - 1);
    expect(errors).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/host of room ABCD/);
  });

  it('does not fail once the host says hi', async () => {
    const { handlers, errors, found } = await joinAsGuest();
    handlers.hi({ name: 'Host', host: true }, 'host');
    vi.advanceTimersByTime(HOST_WAIT_MS * 2);
    expect(errors).toHaveLength(0);
    expect(found).toHaveLength(1);
  });

  it('does not fail mid-match if a host start/snapshot arrives before its hi', async () => {
    const { handlers, errors, found } = await joinAsGuest();
    handlers.go({ selection: [2], count: 3, seed: 1, op: 'mul', grid: false, host: 'host' }, 'host');
    vi.advanceTimersByTime(HOST_WAIT_MS * 2);
    expect(errors).toHaveLength(0);
    expect(found).toHaveLength(1);
  });

  it('a snapshot from a non-host peer does not count as reaching the host', async () => {
    const { handlers, errors } = await joinAsGuest();
    handlers.st({ phase: 'countdown', qIndex: -1, players: [], host: 'host' }, 'g2');
    vi.advanceTimersByTime(HOST_WAIT_MS);
    expect(errors).toHaveLength(1);
  });

  it('a link to another guest alone does not count as reaching the host', async () => {
    const { handlers, errors } = await joinAsGuest();
    handlers.hi({ name: 'Bo', host: false }, 'g2');
    vi.advanceTimersByTime(HOST_WAIT_MS);
    expect(errors).toHaveLength(1);
  });

  it('does not fail after the guest leaves', async () => {
    const { session, errors } = await joinAsGuest();
    session.leave();
    vi.advanceTimersByTime(HOST_WAIT_MS);
    expect(errors).toHaveLength(0);
  });
});
