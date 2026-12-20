import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { TextCRDT, type TextOp } from '../src/crdt.js';

describe('TextCRDT', () => {
  it('inserts and deletes text', () => {
    const doc = new TextCRDT('a');
    doc.insert(0, 'hello world');
    doc.delete(5, 6);
    doc.insert(5, '!');
    expect(doc.toString()).toBe('hello!');
    expect(doc.length).toBe(6);
  });

  it('merges two people typing at the same spot without losing either edit', () => {
    // The example from Notion's CRDT post: "Build things" edited by two people at once.
    const base = TextCRDT.fromText('base', 'Build things');
    const emma = TextCRDT.decode('emma', base.encode());
    const charlie = TextCRDT.decode('charlie', base.encode());

    const e = emma.insert(6, 'cool ') as TextOp;
    const c = charlie.insert(12, ' quickly') as TextOp;

    emma.apply(c);
    charlie.apply(e);
    expect(emma.toString()).toBe('Build cool things quickly');
    expect(charlie.toString()).toBe(emma.toString());
  });

  it('orders concurrent inserts at the same position the same way everywhere', () => {
    const a = new TextCRDT('a');
    const b = new TextCRDT('b');
    const opA = a.insert(0, 'AAA') as TextOp;
    const opB = b.insert(0, 'BBB') as TextOp;
    a.apply(opB);
    b.apply(opA);
    expect(a.toString()).toBe(b.toString());
    expect(a.toString().length).toBe(6);
  });

  it('applies ops that arrive before the ops they depend on', () => {
    const src = new TextCRDT('src');
    const op1 = src.insert(0, 'abc') as TextOp;
    const op2 = src.insert(3, 'def') as TextOp;
    const op3 = src.delete(1, 3) as TextOp;

    const dst = new TextCRDT('dst');
    dst.apply(op3);
    dst.apply(op2);
    expect(dst.pendingCount).toBe(2);
    dst.apply(op1);
    expect(dst.pendingCount).toBe(0);
    expect(dst.toString()).toBe(src.toString());
  });

  it('ignores duplicate ops', () => {
    const src = new TextCRDT('src');
    const op = src.insert(0, 'once') as TextOp;
    const dst = new TextCRDT('dst');
    dst.apply(op);
    dst.apply(op);
    expect(dst.toString()).toBe('once');
  });

  it('round-trips through the compact stored form', () => {
    const doc = new TextCRDT('a');
    doc.insert(0, 'hello brave new world');
    doc.delete(6, 6);
    const copy = TextCRDT.decode('b', doc.encode());
    expect(copy.toString()).toBe('hello new world');
    // One typed run plus the deleted run and the tail make 3 runs, not 21 characters.
    expect(doc.encode().length).toBe(3);
    // The copy keeps working: new edits get fresh ids.
    copy.insert(0, '>> ');
    expect(copy.toString()).toBe('>> hello new world');
  });

  it('keeps the caret in place when someone edits earlier in the text', () => {
    const me = TextCRDT.fromText('me', 'world');
    const other = TextCRDT.decode('other', me.encode());
    const anchor = me.anchorAt(5); // caret at the end
    me.apply(other.insert(0, 'hello ') as TextOp);
    expect(me.indexOfAnchor(anchor)).toBe(11);
  });

  it('computes minimal ops from a text change', () => {
    const doc = TextCRDT.fromText('a', 'The quick fox');
    const ops = doc.diffTo('The quick brown fox');
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ t: 'ins', text: 'brown ' });
    expect(doc.toString()).toBe('The quick brown fox');
  });

  it('converges for any mix of concurrent edits delivered in any order', () => {
    const edit = fc.record({
      replica: fc.integer({ min: 0, max: 2 }),
      kind: fc.constantFrom('ins', 'ins', 'del'),
      pos: fc.nat(),
      len: fc.integer({ min: 1, max: 4 }),
      text: fc.string({ minLength: 1, maxLength: 4 }),
      sync: fc.boolean(),
    });

    fc.assert(
      fc.property(fc.array(edit, { minLength: 1, maxLength: 60 }), fc.integer(), (edits, seed) => {
        const replicas = ['r0', 'r1', 'r2'].map((s) => new TextCRDT(s));
        const log: TextOp[] = [];
        const delivered = replicas.map(() => new Set<number>());

        for (const e of edits) {
          const doc = replicas[e.replica] as TextCRDT;
          const op =
            e.kind === 'ins'
              ? doc.insert(e.pos % (doc.length + 1), e.text)
              : doc.length > 0
                ? doc.delete(e.pos % doc.length, e.len)
                : null;
          if (op) {
            log.push(op);
            delivered[e.replica]?.add(log.length - 1);
          }
          // Sometimes a replica catches up on part of what others did, mid-way.
          if (e.sync) {
            for (let i = 0; i < log.length; i++) {
              if ((i * 31 + seed) % 3 === 0 && !delivered[e.replica]?.has(i)) {
                doc.apply(log[i] as TextOp);
                delivered[e.replica]?.add(i);
              }
            }
          }
        }

        // Deliver everything left in a shuffled order, with duplicates.
        for (let r = 0; r < replicas.length; r++) {
          const order = log.map((_, i) => i).sort((x, y) => ((x * 7919 + seed + r) % 97) - ((y * 7919 + seed + r) % 97));
          for (const i of [...order, ...order.slice(0, 3)]) (replicas[r] as TextCRDT).apply(log[i] as TextOp);
        }

        const texts = replicas.map((d) => d.toString());
        expect(texts[1]).toBe(texts[0]);
        expect(texts[2]).toBe(texts[0]);
        expect(replicas.every((d) => d.pendingCount === 0)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });
});
